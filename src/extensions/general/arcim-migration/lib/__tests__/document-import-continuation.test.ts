import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { ExecutionBudgetExceeded } from '@/lib/http/execution-budget'

vi.mock('../import-documents', () => {
  class FortnoxDocumentScopesRequiredError extends Error {
    readonly code = 'PROVIDER_DOCUMENT_SCOPES_REQUIRED'
  }
  class ProviderConnectionRefusedError extends Error {
    constructor(
      readonly provider: string,
      readonly code: 'PROVIDER_AUTH_EXPIRED' | 'PROVIDER_RESOURCE_FORBIDDEN',
      readonly providerStatus: number,
    ) {
      super(`${provider} refused the connection (${providerStatus}): reconnect required`)
    }
  }
  class ProviderCallError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  }
  return { FortnoxDocumentScopesRequiredError, ProviderConnectionRefusedError, ProviderCallError, importProviderDocuments: vi.fn() }
})

const logError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: logError, child: (): unknown => logger }
  return { ...actual, createLogger: () => logger }
})

import { ProviderConnectionRefusedError, type ImportDocumentsResult } from '../import-documents'
import { ProviderCallError } from '@/lib/providers/with-provider-call'
import {
  DOCUMENT_IMPORT_LEASE_MS,
  runDocumentImportContinuation,
} from '../document-import-continuation'
import {
  DOCUMENT_IMPORT_SERVER_MAX_FAILURES,
  documentImportServerMayClaim,
  type DocumentImportRunSummary,
} from '../document-import-run'

const MINUTE = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

/** A reported run: 2 740 of 17 219, its tab silent for a day. */
function stoppedRun(now: number, overrides: Partial<DocumentImportRunSummary> = {}): DocumentImportRunSummary {
  return {
    provider: 'fortnox',
    startedAt: iso(now - 25 * 60 * MINUTE),
    updatedAt: iso(now - 24 * 60 * MINUTE),
    complete: false,
    total: 17219,
    scanned: 2740,
    linked: 762,
    skipped: 2,
    unmatched: 1976,
    failed: 0,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    unreachableSources: [],
    nextCursor: 'file-2740',
    needsReconnect: false,
    ...overrides,
  }
}

function slice(overrides: Partial<ImportDocumentsResult> = {}): ImportDocumentsResult {
  return {
    provider: 'fortnox',
    scanned: 5000,
    linked: 1200,
    skipped: 0,
    unmatched: 3800,
    failed: 0,
    empty: 0,
    locked: 0,
    lockedPeriods: [],
    dryRun: false,
    unmatchedSamples: [],
    failedSamples: [],
    total: 17219,
    partial: true,
    nextCursor: 'file-7740',
    unreachableSources: [],
    ...overrides,
  }
}

interface Setup {
  run: DocumentImportRunSummary
  role?: string | null
  consents?: { id: string; provider: string; created_at: string | null }[]
  ledger?: { imported_at: string | null; created_at: string } | null
  archived?: boolean
}

/**
 * One extension_data row behind a compare-and-set the way PostgREST runs it:
 * an update matches only while id and updated_at are the version read, and
 * every write moves updated_at (update_updated_at_column).
 */
function database(now: number, setup: Setup) {
  let version = 0
  const stamp = () => `2026-11-01T12:00:00.${String(++version).padStart(6, '0')}+00:00`
  const row = { id: 'row-1', company_id: 'company-1', user_id: 'user-1', value: setup.run as unknown, updated_at: stamp() }
  const writes: DocumentImportRunSummary[] = []
  let beforeListingAnswers: (() => void) | null = null

  const mock = createTableMockSupabase({
    extension_data: (chain) => {
      const update = chain.find((call) => call.method === 'update')
      if (!update) {
        const listed = { ...row }
        beforeListingAnswers?.()
        return { data: [listed] }
      }
      const filters = Object.fromEntries(
        chain.filter((call) => call.method === 'eq').map((call) => [call.args[0], call.args[1]]),
      )
      if (filters.id !== row.id || filters.updated_at !== row.updated_at) return { data: [] }
      row.value = (update.args[0] as { value: unknown }).value
      row.updated_at = stamp()
      writes.push(row.value as DocumentImportRunSummary)
      return { data: [{ updated_at: row.updated_at }] }
    },
    companies: { data: { archived_at: setup.archived ? iso(now - MINUTE) : null } },
    company_members: { data: setup.role === null ? null : { role: setup.role ?? 'owner' } },
    provider_consents: {
      data: setup.consents ?? [{ id: 'consent-1', provider: 'fortnox', created_at: iso(now - 26 * 60 * MINUTE) }],
    },
    sie_imports: {
      data: setup.ledger === undefined
        ? { imported_at: iso(now - 25.5 * 60 * MINUTE), created_at: iso(now - 25.6 * 60 * MINUTE) }
        : setup.ledger,
    },
  })

  return {
    supabase: mock.supabase as unknown as SupabaseClient,
    mock,
    row,
    writes,
    stored: () => row.value as DocumentImportRunSummary,
    /** Someone else (a worker, a tab) writes the row between our read and our write. */
    writeElsewhere: (value: Partial<DocumentImportRunSummary> = {}) => {
      row.value = { ...(row.value as DocumentImportRunSummary), ...value }
      row.updated_at = stamp()
    },
    onListing: (callback: () => void) => {
      beforeListingAnswers = callback
    },
  }
}

describe('runDocumentImportContinuation (crm#1581)', () => {
  let clock: number
  const now = () => clock

  beforeEach(() => {
    vi.clearAllMocks()
    clock = Date.now()
  })

  const run = (db: ReturnType<typeof database>, importDocuments: ReturnType<typeof vi.fn>, deadlineIn = 11.5 * MINUTE) =>
    runDocumentImportContinuation({
      supabase: db.supabase,
      deadline: clock + deadlineIn,
      hardDeadline: Date.now() + 13 * MINUTE,
      now,
      importDocuments: importDocuments as never,
      workerId: 'worker-1',
    })

  it('carries a silent run on from its cursor as the member who drove it, to the end', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn()
      .mockResolvedValueOnce(slice())
      .mockResolvedValueOnce(slice({ scanned: 9479, linked: 2400, unmatched: 7079, partial: false, nextCursor: null }))

    const outcome = await run(db, importDocuments)

    expect(importDocuments).toHaveBeenNthCalledWith(1, expect.objectContaining({
      companyId: 'company-1', userId: 'user-1', consentId: 'consent-1', cursor: 'file-2740',
      sweepDeadline: clock + 11.5 * MINUTE,
    }))
    expect(importDocuments).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: 'file-7740' }))
    // Claimed under a lease first, then every slice folded under it.
    expect(db.writes[0]).toMatchObject({ scanned: 2740, lease: { owner: 'worker-1', until: iso(clock + DOCUMENT_IMPORT_LEASE_MS) } })
    expect(db.writes[1]).toMatchObject({ scanned: 7740, driver: 'server', lease: { owner: 'worker-1' } })
    expect(db.stored()).toMatchObject({
      complete: true, scanned: 17219, linked: 4362, unmatched: 12855, nextCursor: null,
      driver: 'server', consentId: 'consent-1', startedAt: stoppedRun(clock).startedAt,
    })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(outcome).toMatchObject({ eligible: 1, claimed: 1, slices: 2, completed: 1 })
  })

  it('leaves a run alone while its tab still drives it', async () => {
    const db = database(clock, { run: stoppedRun(clock, { updatedAt: iso(clock - 2 * MINUTE) }) })
    const importDocuments = vi.fn()

    const outcome = await run(db, importDocuments)

    expect(importDocuments).not.toHaveBeenCalled()
    expect(db.writes).toHaveLength(0)
    expect(outcome.eligible).toBe(0)
  })

  it('keeps driving a run it drove itself, without waiting for a stall', async () => {
    const db = database(clock, { run: stoppedRun(clock, { driver: 'server', updatedAt: iso(clock - MINUTE) }) })
    const importDocuments = vi.fn().mockResolvedValue(slice({ partial: false, nextCursor: null }))

    await run(db, importDocuments)

    expect(importDocuments).toHaveBeenCalledTimes(1)
    expect(db.stored().complete).toBe(true)
  })

  it('lets another worker have a run it claimed first', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    db.onListing(() => db.writeElsewhere({ lease: { owner: 'worker-2', until: iso(clock + DOCUMENT_IMPORT_LEASE_MS) } }))
    const importDocuments = vi.fn()

    const outcome = await run(db, importDocuments)

    expect(importDocuments).not.toHaveBeenCalled()
    expect(db.writes).toHaveLength(0)
    expect(db.stored().lease?.owner).toBe('worker-2')
    expect(outcome).toMatchObject({ eligible: 1, claimed: 0 })
  })

  it('stops, and leaves the run to the tab, when the tab writes in between', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn().mockImplementation(async () => {
      // The laptop woke: its tab folded a slice of its own while ours ran.
      db.writeElsewhere({ driver: 'browser', scanned: 2900, nextCursor: 'file-2900', lease: undefined })
      return slice()
    })

    const outcome = await run(db, importDocuments)

    expect(importDocuments).toHaveBeenCalledTimes(1)
    expect(db.stored()).toMatchObject({ driver: 'browser', scanned: 2900, nextCursor: 'file-2900' })
    expect(outcome).toMatchObject({ claimed: 1, slices: 1, completed: 0 })
  })

  it('lets go when time runs out, so the next run takes the run on at once', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn().mockImplementation(async () => {
      clock += 9 * MINUTE
      return slice()
    })

    const outcome = await run(db, importDocuments)

    expect(importDocuments).toHaveBeenCalledTimes(1)
    expect(db.stored()).toMatchObject({ scanned: 7740, nextCursor: 'file-7740', driver: 'server', complete: false })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(outcome).toMatchObject({ claimed: 1, slices: 1, completed: 0, failed: 0 })
    // Released and driven by the server: the next cron run continues it.
    expect(documentImportServerMayClaim(db.stored(), clock + MINUTE)).toBe(true)
  })

  it('starts nothing with less than four minutes of sweep left', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn()

    await run(db, importDocuments, 3 * MINUTE)

    expect(importDocuments).not.toHaveBeenCalled()
    expect(db.writes).toHaveLength(0)
  })

  it('marks a run the provider refused as waiting for a reconnect, and lets go', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn().mockRejectedValue(new ProviderConnectionRefusedError('fortnox', 'PROVIDER_AUTH_EXPIRED', 401))

    const outcome = await run(db, importDocuments)

    expect(db.stored()).toMatchObject({ needsReconnect: true, nextCursor: 'file-2740', scanned: 2740 })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(outcome.reconnect).toBe(1)
    expect(documentImportServerMayClaim(db.stored(), clock + 60 * MINUTE)).toBe(false)
  })

  // What resolveConsent throws for a token that expired with no refresh token
  // to renew it, for every provider (a Visma connection, 2026-12-15): the run
  // waits for the member's reconnect instead of failing on every cron run.
  it('marks a run whose connection expired with no refresh token as waiting for a reconnect, once', async () => {
    const db = database(clock, {
      run: stoppedRun(clock, { provider: 'visma' }),
      consents: [{ id: 'consent-1', provider: 'visma', created_at: iso(clock - 26 * 60 * MINUTE) }],
    })
    const importDocuments = vi.fn().mockRejectedValue(
      new ProviderCallError('PROVIDER_AUTH_EXPIRED', 'visma', 'visma access token expired without a refresh token', {
        providerCode: 'refresh_token_missing',
      }),
    )

    const outcome = await run(db, importDocuments)

    expect(db.stored()).toMatchObject({ provider: 'visma', needsReconnect: true, nextCursor: 'file-2740', scanned: 2740 })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(db.stored()).not.toHaveProperty('serverFailures')
    expect(outcome).toMatchObject({ reconnect: 1, failed: 0 })
    expect(logError).not.toHaveBeenCalled()
    expect(documentImportServerMayClaim(db.stored(), clock + 24 * 60 * MINUTE)).toBe(false)
  })

  it('counts a failed attempt and waits before the next, five in a row stop the tries', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn().mockRejectedValue(new Error('Fortnox 503'))

    const outcome = await run(db, importDocuments)

    expect(db.stored()).toMatchObject({ serverFailures: 1, serverRetryAt: iso(clock + 5 * MINUTE), scanned: 2740 })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(outcome.failed).toBe(1)
    expect(documentImportServerMayClaim(db.stored(), clock + 4 * MINUTE)).toBe(false)
    expect(documentImportServerMayClaim(db.stored(), clock + 6 * MINUTE)).toBe(true)

    const lastTry = database(clock, { run: stoppedRun(clock, { serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES - 1 }) })
    await run(lastTry, importDocuments)
    expect(lastTry.stored().serverFailures).toBe(DOCUMENT_IMPORT_SERVER_MAX_FAILURES)
    expect(documentImportServerMayClaim(lastTry.stored(), clock + 24 * 60 * MINUTE)).toBe(false)
  })

  it('says to the import which try is the last in a row, and that a slice after it is none', async () => {
    const importDocuments = vi.fn().mockRejectedValue(new Error('Fortnox 503'))
    for (let failures = 0; failures < DOCUMENT_IMPORT_SERVER_MAX_FAILURES; failures++) {
      await run(database(clock, { run: stoppedRun(clock, { serverFailures: failures }) }), importDocuments)
    }
    expect(importDocuments.mock.calls.map(([opts]) => opts.lastTry)).toEqual([false, false, false, false, true])

    // Past the file it had to pass, the run is on its first try again.
    const moved = vi.fn().mockResolvedValueOnce(slice()).mockResolvedValueOnce(slice({ partial: false, nextCursor: null }))
    await run(database(clock, { run: stoppedRun(clock, { serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES - 1 }) }), moved)
    expect(moved.mock.calls.map(([opts]) => opts.lastTry)).toEqual([true, false])
  })

  it('takes a slice that stops short without moving as a failure, not a loop', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn().mockResolvedValue(slice({ nextCursor: 'file-2740' }))

    await run(db, importDocuments)

    expect(importDocuments).toHaveBeenCalledTimes(1)
    expect(db.stored()).toMatchObject({ serverFailures: 1, scanned: 2740 })
  })

  it('defers a slice cut at the hard stop without counting it, once an earlier slice of the attempt was stored', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn()
      .mockResolvedValueOnce(slice())
      .mockRejectedValueOnce(new ExecutionBudgetExceeded('underlag-continuation'))

    const outcome = await run(db, importDocuments)

    expect(db.stored()).toMatchObject({ scanned: 7740, nextCursor: 'file-7740' })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(db.stored()).not.toHaveProperty('serverFailures')
    expect(outcome).toMatchObject({ claimed: 1, slices: 1, failed: 0 })
  })

  it('counts an attempt cut at the hard stop with nothing stored: a slice that never ends is not retried for fourteen days', async () => {
    const db = database(clock, { run: stoppedRun(clock, { serverFailures: 3 }) })
    const importDocuments = vi.fn().mockRejectedValue(new ExecutionBudgetExceeded('underlag-continuation'))

    const outcome = await run(db, importDocuments)

    expect(db.stored()).toMatchObject({ serverFailures: 4, scanned: 2740, nextCursor: 'file-2740' })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(outcome).toMatchObject({ claimed: 1, failed: 1 })
  })

  describe('an attempt the platform ended mid-slice', () => {
    // What a killed worker leaves: its lease, lapsed, and nothing else. The
    // cursor is only written when a slice ends.
    const abandoned = (overrides: Partial<DocumentImportRunSummary> = {}) =>
      stoppedRun(clock, { driver: 'server', lease: { owner: 'worker-0', until: iso(clock - MINUTE) }, ...overrides })

    it('is counted by the next claim, and a stored slice starts the count over', async () => {
      const db = database(clock, { run: abandoned({ serverFailures: 1 }) })
      const importDocuments = vi.fn().mockResolvedValueOnce(slice()).mockResolvedValueOnce(slice({ partial: false, nextCursor: null }))

      const outcome = await run(db, importDocuments)

      // The claim carries the count; the first fold drops it.
      expect(db.writes[0]).toMatchObject({ serverFailures: 2, lease: { owner: 'worker-1' } })
      expect(db.writes[1]).not.toHaveProperty('serverFailures')
      expect(outcome).toMatchObject({ claimed: 1, interrupted: 1, completed: 1 })
    })

    it("does not count a tab's slice the platform ended as an attempt of the server's", async () => {
      const db = database(clock, {
        run: stoppedRun(clock, { lease: { owner: 'browser:tab-1', until: iso(clock - MINUTE) } }),
      })
      const importDocuments = vi.fn().mockResolvedValueOnce(slice({ partial: false, nextCursor: null }))

      const outcome = await run(db, importDocuments)

      expect(db.writes[0]).toMatchObject({ lease: { owner: 'worker-1' } })
      expect(db.writes[0]).not.toHaveProperty('serverFailures')
      expect(outcome).toMatchObject({ claimed: 1, interrupted: 0, completed: 1 })
    })

    it('keeps the count when this attempt stores nothing either', async () => {
      const db = database(clock, { run: abandoned() })
      const importDocuments = vi.fn().mockRejectedValue(new Error('Fortnox 503'))

      await run(db, importDocuments)

      // One for the attempt that was ended, one for this one.
      expect(db.stored()).toMatchObject({ serverFailures: 2 })
    })

    it('stops the run at the fifth in a row, says so once, and starts no slice', async () => {
      const db = database(clock, { run: abandoned({ serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES - 1 }) })
      const importDocuments = vi.fn()

      const outcome = await run(db, importDocuments)

      expect(importDocuments).not.toHaveBeenCalled()
      expect(db.stored()).toMatchObject({ serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES, scanned: 2740, nextCursor: 'file-2740' })
      expect(db.stored()).not.toHaveProperty('lease')
      expect(outcome).toMatchObject({ claimed: 0, interrupted: 1, released: 1 })
      // Stopped for the server, and the tab's again.
      expect(documentImportServerMayClaim(db.stored(), clock + 24 * 60 * MINUTE)).toBe(false)
      expect(logError).toHaveBeenCalledTimes(1)
      expect(logError).toHaveBeenCalledWith(
        'underlag run stopped on the server: its attempts kept being ended mid-slice',
        undefined,
        expect.objectContaining({ companyId: 'company-1', failures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES, cursor: 'file-2740' }),
      )
    })
  })

  it('reads the connection the run recorded when the company has several', async () => {
    const db = database(clock, {
      run: stoppedRun(clock, { consentId: 'consent-2' }),
      consents: [
        { id: 'consent-1', provider: 'fortnox', created_at: iso(clock - 30 * 60 * MINUTE) },
        { id: 'consent-2', provider: 'fortnox', created_at: iso(clock - 30 * 60 * MINUTE) },
      ],
    })
    const importDocuments = vi.fn().mockResolvedValue(slice({ partial: false, nextCursor: null }))

    await run(db, importDocuments)

    expect(importDocuments).toHaveBeenCalledWith(expect.objectContaining({ consentId: 'consent-2' }))
  })

  describe('lets go of a run for good, without touching the provider', () => {
    const cases: [string, (now: number) => Setup][] = [
      ['the member who drove it can no longer write', (now) => ({ run: stoppedRun(now), role: 'viewer' })],
      ['the member who drove it left the company', (now) => ({ run: stoppedRun(now), role: null })],
      ['the company is archived', (now) => ({ run: stoppedRun(now), archived: true })],
      ['several connections could be meant', (now) => ({
        run: stoppedRun(now),
        consents: [
          { id: 'consent-1', provider: 'fortnox', created_at: iso(now - 30 * 60 * MINUTE) },
          { id: 'consent-2', provider: 'fortnox', created_at: iso(now - 30 * 60 * MINUTE) },
        ],
      })],
      ['the connection was made after the run started', (now) => ({
        run: stoppedRun(now),
        consents: [{ id: 'consent-1', provider: 'fortnox', created_at: iso(now - 60 * MINUTE) }],
      })],
      ['a ledger import landed after the run started', (now) => ({
        run: stoppedRun(now),
        ledger: { imported_at: iso(now - 60 * MINUTE), created_at: iso(now - 61 * MINUTE) },
      })],
    ]

    it.each(cases)('when %s', async (_reason, setup) => {
      const db = database(clock, setup(clock))
      const importDocuments = vi.fn()

      const outcome = await run(db, importDocuments)

      expect(importDocuments).not.toHaveBeenCalled()
      expect(db.stored()).toMatchObject({ serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES, scanned: 2740 })
      expect(outcome).toMatchObject({ eligible: 1, claimed: 0, released: 1 })
      expect(documentImportServerMayClaim(db.stored(), clock + MINUTE)).toBe(false)
    })
  })

  it('re-checks the run during a long slice and lets go when another writer took it', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn().mockImplementation(async (opts) => {
      clock += 61_000
      db.writeElsewhere({ nextCursor: 'file-2900', lease: undefined })
      const proceed = await opts.shouldContinue()
      expect(proceed).toBe(false)
      return slice()
    })

    const outcome = await run(db, importDocuments)

    expect(outcome.slices).toBe(0)
    expect(db.stored().lease).toBeUndefined()
  })

  it('lets go of a missing Fortnox license instead of retrying it as transient', async () => {
    const db = database(clock, { run: stoppedRun(clock) })
    const importDocuments = vi.fn().mockRejectedValue(new ProviderCallError('PROVIDER_LICENSE_MISSING', 'fortnox', 'license missing'))

    const outcome = await run(db, importDocuments)

    // With the reason, so the page can say what comes before another try.
    expect(db.stored()).toMatchObject({ serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES, licenseMissing: true, scanned: 2740 })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(outcome).toMatchObject({ released: 1, failed: 0, reconnect: 0 })
    expect(documentImportServerMayClaim(db.stored(), clock + MINUTE)).toBe(false)
  })

  it('lists only unfinished runs touched in the last two weeks, oldest first', async () => {
    const db = database(clock, { run: stoppedRun(clock, { updatedAt: iso(clock - 2 * MINUTE) }) })

    await run(db, vi.fn())

    expect(db.mock.findCalls('extension_data', 'eq')).toEqual(expect.arrayContaining([
      ['extension_id', 'arcim-migration'],
      ['key', 'document_import_run'],
      ['value->>complete', 'false'],
    ]))
    // Runs waiting on a reconnect or given up on never take a place in the fifty.
    expect(db.mock.findCalls('extension_data', 'or')).toEqual([
      ['value->>needsReconnect.is.null,value->>needsReconnect.eq.false'],
      ['value->>serverFailures.is.null,value->>serverFailures.in.(0,1,2,3,4)'],
    ])
    expect(db.mock.findCall('extension_data', 'gte')).toEqual(['updated_at', iso(clock - 14 * 24 * 60 * MINUTE)])
    expect(db.mock.findCall('extension_data', 'order')).toEqual(['updated_at', { ascending: true }])
  })
})

describe('a run nobody started, after a register job finished', () => {
  let clock: number
  const now = () => clock

  beforeEach(() => {
    vi.clearAllMocks()
    clock = Date.now()
  })

  interface StartSetup {
    /** The kept summary, when there is one. */
    kept?: DocumentImportRunSummary
    role?: string | null
    ledger?: { imported_at: string | null; created_at: string } | null
    /** Another writer queues the row between the read and the insert. */
    insertLoses?: boolean
    /** The finished jobs the read returns, newest first; two settled jobs by default. */
    jobs?: Array<typeof JOB & { updated_at: string }>
  }

  const JOB = {
    company_id: 'company-1',
    user_id: 'user-job',
    consent_id: 'consent-1',
    provider: 'fortnox',
    created_at: '',
  }

  /**
   * A finished register job and the company's one extension_data row, which
   * a start inserts (ignoreDuplicates) or replaces by compare-and-set; the
   * continuation's own listing finds nothing.
   */
  function startDatabase(setup: StartSetup = {}) {
    let version = 0
    const stamp = () => `2026-11-01T12:00:00.${String(++version).padStart(6, '0')}+00:00`
    const job = { ...JOB, created_at: iso(clock - 40 * MINUTE), updated_at: iso(clock - 30 * MINUTE) }
    let row: { id: string; company_id: string; user_id: string; value: unknown; updated_at: string } | null =
      setup.kept ? { id: 'row-1', company_id: 'company-1', user_id: 'user-old', value: setup.kept, updated_at: stamp() } : null
    const writes: DocumentImportRunSummary[] = []

    const mock = createTableMockSupabase({
      migration_jobs: {
        data: setup.jobs ?? [job, { ...job, created_at: iso(clock - 90 * MINUTE), updated_at: iso(clock - 80 * MINUTE) }],
      },
      extension_data: (chain) => {
        const method = (name: string) => chain.find((call) => call.method === name)
        const update = method('update')
        const upsert = method('upsert')
        if (update) {
          const filters = Object.fromEntries(
            chain.filter((call) => call.method === 'eq').map((call) => [call.args[0], call.args[1]]),
          )
          if (!row || filters.id !== row.id || filters.updated_at !== row.updated_at) return { data: [] }
          const values = update.args[0] as { value: unknown; user_id?: string }
          row = { ...row, value: values.value, user_id: values.user_id ?? row.user_id, updated_at: stamp() }
          writes.push(row.value as DocumentImportRunSummary)
          return { data: [{ updated_at: row.updated_at }] }
        }
        if (upsert) {
          if (row || setup.insertLoses) return { data: [] }
          const values = upsert.args[0] as { company_id: string; user_id: string; value: unknown }
          row = { id: 'row-new', company_id: values.company_id, user_id: values.user_id, value: values.value, updated_at: stamp() }
          writes.push(row.value as DocumentImportRunSummary)
          return { data: [{ ...row }] }
        }
        // The kept-run read by company; the continuation's listing finds nothing.
        if (method('in')) return { data: row ? [{ ...row }] : [] }
        return { data: [] }
      },
      companies: { data: { archived_at: null } },
      company_members: { data: setup.role === null ? null : { role: setup.role ?? 'owner' } },
      provider_consents: { data: [{ id: 'consent-1', provider: 'fortnox', created_at: iso(clock - 26 * 60 * MINUTE) }] },
      sie_imports: {
        data: setup.ledger === undefined
          ? { imported_at: iso(clock - 25 * 60 * MINUTE), created_at: iso(clock - 25 * 60 * MINUTE) }
          : setup.ledger,
      },
    })
    return {
      supabase: mock.supabase as unknown as SupabaseClient,
      mock,
      writes,
      row: () => row,
      stored: () => row?.value as DocumentImportRunSummary,
    }
  }

  const start = (db: { supabase: SupabaseClient }, importDocuments: ReturnType<typeof vi.fn>) =>
    runDocumentImportContinuation({
      supabase: db.supabase,
      deadline: clock + 11.5 * MINUTE,
      hardDeadline: Date.now() + 13 * MINUTE,
      now,
      importDocuments: importDocuments as never,
      workerId: 'worker-1',
    })

  it('queues a run as the member who started the job, and drives it from the top to the end', async () => {
    const db = startDatabase()
    const importDocuments = vi.fn().mockResolvedValue(
      slice({ scanned: 40, linked: 38, unmatched: 2, total: 40, partial: false, nextCursor: null }),
    )

    const outcome = await start(db, importDocuments)

    // Queued: server-driven, nothing counted, no cursor, on the job's connection.
    expect(db.writes[0]).toMatchObject({
      driver: 'server', consentId: 'consent-1', complete: false, scanned: 0, nextCursor: null, provider: 'fortnox',
    })
    expect(db.mock.payloads('extension_data', 'upsert')[0]).toMatchObject({
      company_id: 'company-1', user_id: 'user-job', extension_id: 'arcim-migration', key: 'document_import_run',
    })
    expect(db.mock.findCall('extension_data', 'upsert')?.[1]).toEqual({
      onConflict: 'company_id,extension_id,key', ignoreDuplicates: true,
    })
    expect(importDocuments).toHaveBeenCalledTimes(1)
    expect(importDocuments).toHaveBeenCalledWith(expect.objectContaining({
      companyId: 'company-1', userId: 'user-job', consentId: 'consent-1', cursor: null,
    }))
    expect(db.stored()).toMatchObject({ complete: true, scanned: 40, linked: 38, driver: 'server', consentId: 'consent-1' })
    expect(db.stored()).not.toHaveProperty('lease')
    expect(outcome).toMatchObject({ started: 1, claimed: 1, slices: 1, completed: 1 })
  })

  it('reads finished jobs of the underlag providers only, inside the window and past the stall mark', async () => {
    const db = startDatabase({ kept: stoppedRun(clock, { complete: true, nextCursor: null, startedAt: iso(clock - 30 * MINUTE) }) })

    await start(db, vi.fn())

    expect(db.mock.findCalls('migration_jobs', 'eq')).toEqual([['phase', 'completed']])
    expect(db.mock.findCall('migration_jobs', 'in')).toEqual(['provider', ['fortnox', 'bokio', 'visma']])
    expect(db.mock.findCall('migration_jobs', 'gte')).toEqual(['updated_at', iso(clock - 14 * 24 * 60 * MINUTE)])
    expect(db.mock.findCall('migration_jobs', 'lte')).toBeUndefined()
    expect(db.mock.findCall('migration_jobs', 'order')).toEqual(['updated_at', { ascending: false }])
  })

  it('leaves a company to the tab while its latest job is fresh, even when an older job had no run', async () => {
    const db = startDatabase({
      jobs: [
        { ...JOB, consent_id: 'consent-new', created_at: iso(clock - 8 * MINUTE), updated_at: iso(clock - 3 * MINUTE) },
        { ...JOB, created_at: iso(clock - 2 * 24 * 60 * MINUTE), updated_at: iso(clock - 2 * 24 * 60 * MINUTE + 20 * MINUTE) },
      ],
    })
    const importDocuments = vi.fn()

    const outcome = await start(db, importDocuments)

    expect(importDocuments).not.toHaveBeenCalled()
    expect(db.writes).toHaveLength(0)
    expect(outcome.started).toBe(0)
  })

  it('starts nothing where a run was kept after the job began', async () => {
    const db = startDatabase({
      kept: stoppedRun(clock, { complete: true, nextCursor: null, startedAt: iso(clock - 30 * MINUTE) }),
    })
    const importDocuments = vi.fn()

    const outcome = await start(db, importDocuments)

    expect(importDocuments).not.toHaveBeenCalled()
    expect(db.writes).toHaveLength(0)
    expect(outcome.started).toBe(0)
  })

  it('leaves an unfinished run, or one waiting for a reconnect, to whoever has it', async () => {
    for (const kept of [
      stoppedRun(clock, { startedAt: iso(clock - 60 * 60 * MINUTE) }),
      stoppedRun(clock, { needsReconnect: true, startedAt: iso(clock - 60 * 60 * MINUTE) }),
    ]) {
      const db = startDatabase({ kept })
      const importDocuments = vi.fn()

      const outcome = await start(db, importDocuments)

      expect(outcome.started).toBe(0)
      expect(db.mock.payloads('extension_data', 'upsert')).toEqual([])
    }
  })

  it('starts again over a finished run older than the job, as the job\'s member', async () => {
    const db = startDatabase({
      kept: stoppedRun(clock, { complete: true, nextCursor: null, startedAt: iso(clock - 30 * 24 * 60 * MINUTE) }),
    })
    const importDocuments = vi.fn().mockResolvedValue(slice({ partial: false, nextCursor: null }))

    const outcome = await start(db, importDocuments)

    expect(db.writes[0]).toMatchObject({ driver: 'server', scanned: 0, nextCursor: null, complete: false })
    expect(db.mock.payloads('extension_data', 'update')[0]).toMatchObject({ user_id: 'user-job' })
    expect(db.row()?.user_id).toBe('user-job')
    expect(importDocuments).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-job', cursor: null }))
    expect(outcome).toMatchObject({ started: 1, completed: 1 })
  })

  it('starts again over an unfinished run a later ledger import made outdated, from the top', async () => {
    // A migration in rounds: the server ran the first round's files, the next
    // round's ledger landed and the server let the run go, then the next
    // round's register job finished on a new connection.
    const letGo = database(clock, {
      run: stoppedRun(clock, { driver: 'server', consentId: 'consent-old' }),
      consents: [{ id: 'consent-old', provider: 'fortnox', created_at: iso(clock - 26 * 60 * MINUTE) }],
      ledger: { imported_at: iso(clock - 60 * MINUTE), created_at: iso(clock - 61 * MINUTE) },
    })
    await start(letGo, vi.fn())
    expect(letGo.stored()).toMatchObject({ complete: false, scanned: 2740, serverFailures: DOCUMENT_IMPORT_SERVER_MAX_FAILURES })

    const db = startDatabase({
      kept: letGo.stored(),
      ledger: { imported_at: iso(clock - 60 * MINUTE), created_at: iso(clock - 61 * MINUTE) },
    })
    const importDocuments = vi.fn().mockResolvedValue(slice({ partial: false, nextCursor: null }))

    const outcome = await start(db, importDocuments)

    expect(db.writes[0]).toMatchObject({ driver: 'server', consentId: 'consent-1', scanned: 0, nextCursor: null })
    expect(db.writes[0]).not.toHaveProperty('serverFailures')
    expect(importDocuments).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-job', consentId: 'consent-1', cursor: null }))
    expect(outcome).toMatchObject({ started: 1, completed: 1 })
  })

  describe('writes nothing and starts nothing', () => {
    const cases: [string, StartSetup][] = [
      ['without a ledger import in place', { ledger: null }],
      ['when the job\'s member can no longer write', { role: 'viewer' }],
      ['when the job\'s member left the company', { role: null }],
    ]

    it.each(cases)('%s', async (_reason, setup) => {
      const db = startDatabase(setup)
      const importDocuments = vi.fn()

      const outcome = await start(db, importDocuments)

      expect(importDocuments).not.toHaveBeenCalled()
      expect(db.mock.payloads('extension_data', 'upsert')).toEqual([])
      expect(db.writes).toHaveLength(0)
      expect(outcome.started).toBe(0)
    })
  })

  it('lets a run another writer queued first go', async () => {
    const db = startDatabase({ insertLoses: true })
    const importDocuments = vi.fn()

    const outcome = await start(db, importDocuments)

    expect(importDocuments).not.toHaveBeenCalled()
    expect(outcome.started).toBe(0)
  })

  it('stores a start the provider refused as waiting for a reconnect', async () => {
    const db = startDatabase()
    const importDocuments = vi.fn().mockRejectedValue(new ProviderConnectionRefusedError('fortnox', 'PROVIDER_AUTH_EXPIRED', 401))

    const outcome = await start(db, importDocuments)

    expect(db.stored()).toMatchObject({ needsReconnect: true, complete: false, scanned: 0 })
    expect(outcome).toMatchObject({ started: 1, reconnect: 1 })
  })

  it('leaves a first slice that failed for the continuation to try again', async () => {
    const db = startDatabase()
    const importDocuments = vi.fn().mockRejectedValue(new Error('Fortnox 503'))

    const outcome = await start(db, importDocuments)

    expect(db.stored()).toMatchObject({ driver: 'server', scanned: 0, nextCursor: null, serverFailures: 1 })
    expect(outcome).toMatchObject({ started: 1, failed: 1 })
    expect(documentImportServerMayClaim(db.stored(), clock + 4 * MINUTE)).toBe(false)
    expect(documentImportServerMayClaim(db.stored(), clock + 6 * MINUTE)).toBe(true)
  })
})
