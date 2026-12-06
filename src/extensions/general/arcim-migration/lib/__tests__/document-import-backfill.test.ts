import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const logError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: logError, child: (): unknown => logger }
  return { ...actual, createLogger: () => logger }
})

import { backfillDocumentImportRuns } from '../document-import-backfill'
import {
  documentImportServerMayClaim,
  queuedDocumentImportRun,
  type DocumentImportRunSummary,
} from '../document-import-run'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const NOW = Date.parse('2026-12-06T12:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

interface Company {
  id: string
  provider: string
  /** When the company's latest register job finished. */
  finishedAgo: number
  jobUser?: string | null
  jobConsent?: string | null
  /** The run the company keeps, when there is one. */
  kept?: unknown
  role?: string | null
  archived?: boolean
  /** The job's connection is still accepted. */
  accepted?: boolean
  ledger?: boolean
  /** The connections read fails for this company. */
  consentsFail?: boolean
}

interface Row {
  id: string
  company_id: string
  user_id: string
  extension_id: string
  key: string
  value: unknown
  updated_at: string
}

const eqFilters = (chain: { method: string; args: unknown[] }[]) =>
  Object.fromEntries(chain.filter((call) => call.method === 'eq').map((call) => [call.args[0], call.args[1]]))

/**
 * Finished register jobs and the extension_data rows they lead to, one store
 * across passes: a kept-run read sees what an earlier pass inserted, and an
 * insert yields to a row already there (ignoreDuplicates).
 */
function database(companies: Company[], options: { extraJobs?: { company_id: string; provider: string; finishedAgo: number }[]; insertLoses?: boolean } = {}) {
  let version = 0
  const stamp = () => `2026-12-06T12:00:00.${String(++version).padStart(6, '0')}+00:00`
  const rows = new Map<string, Row>()
  for (const company of companies) {
    if (company.kept !== undefined) {
      rows.set(company.id, {
        id: `row-${company.id}`, company_id: company.id, user_id: 'user-old', extension_id: 'arcim-migration',
        key: 'document_import_run', value: company.kept, updated_at: stamp(),
      })
    }
  }
  const byId = new Map(companies.map((company) => [company.id, company]))
  const jobs = [
    ...companies.map((company) => ({
      id: `job-${company.id}`,
      company_id: company.id,
      user_id: company.jobUser === undefined ? `user-${company.id}` : company.jobUser,
      consent_id: company.jobConsent === undefined ? `consent-${company.id}` : company.jobConsent,
      provider: company.provider,
      created_at: iso(NOW - company.finishedAgo - 30 * MINUTE),
      updated_at: iso(NOW - company.finishedAgo),
    })),
    ...(options.extraJobs ?? []).map((job, index) => ({
      id: `job-extra-${index}`,
      company_id: job.company_id,
      user_id: `user-${job.company_id}`,
      consent_id: `consent-${job.company_id}`,
      provider: job.provider,
      created_at: iso(NOW - job.finishedAgo - 30 * MINUTE),
      updated_at: iso(NOW - job.finishedAgo),
    })),
  ].sort((a, b) => b.updated_at.localeCompare(a.updated_at))

  const mock = createTableMockSupabase({
    migration_jobs: (chain) => {
      const range = chain.find((call) => call.method === 'range')
      return { data: range && range.args[0] === 0 ? jobs : [] }
    },
    extension_data: (chain) => {
      const upsert = chain.find((call) => call.method === 'upsert')
      if (upsert) {
        const values = upsert.args[0] as Omit<Row, 'id' | 'updated_at'>
        if (rows.has(values.company_id) || options.insertLoses) return { data: [] }
        const row = { ...values, id: `row-${values.company_id}`, updated_at: stamp() }
        rows.set(values.company_id, row)
        return { data: [{ id: row.id, company_id: row.company_id, user_id: row.user_id, value: row.value, updated_at: row.updated_at }] }
      }
      const listed = (chain.find((call) => call.method === 'in')?.args[1] ?? []) as string[]
      return { data: [...rows.values()].filter((row) => listed.includes(row.company_id)) }
    },
    companies: (chain) => {
      const company = byId.get(eqFilters(chain).id as string)
      return { data: company ? { archived_at: company.archived ? iso(NOW - DAY) : null } : null }
    },
    company_members: (chain) => {
      const filters = eqFilters(chain)
      const company = byId.get(filters.company_id as string)
      if (!company || company.role === null || filters.user_id !== `user-${company.id}`) return { data: null }
      return { data: { role: company.role ?? 'owner' } }
    },
    provider_consents: (chain) => {
      const company = byId.get(eqFilters(chain).company_id as string)
      if (company?.consentsFail) return { error: { message: 'canceling statement due to statement timeout' } }
      if (!company || company.accepted === false) return { data: [] }
      return { data: [{ id: `consent-${company.id}`, provider: company.provider, created_at: iso(NOW - 90 * DAY) }] }
    },
    sie_imports: (chain) => {
      const company = byId.get(eqFilters(chain).company_id as string)
      if (!company || company.ledger === false) return { data: null }
      return { data: { imported_at: iso(NOW - 80 * DAY), created_at: iso(NOW - 80 * DAY) } }
    },
  })

  return {
    supabase: mock.supabase as unknown as SupabaseClient,
    mock,
    row: (companyId: string) => rows.get(companyId),
    inserted: () => mock.payloads('extension_data', 'upsert') as Omit<Row, 'id' | 'updated_at'>[],
  }
}

/** A finished run the company keeps, as a tab left it. */
function finishedRun(overrides: Partial<DocumentImportRunSummary> = {}): DocumentImportRunSummary {
  return {
    ...queuedDocumentImportRun('fortnox', 'consent-x', iso(NOW - 60 * DAY)),
    complete: true,
    total: 120,
    scanned: 120,
    linked: 118,
    unmatched: 2,
    driver: 'browser',
    ...overrides,
  }
}

describe('backfillDocumentImportRuns', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const backfill = (db: ReturnType<typeof database>, apply: boolean, limit?: number) =>
    backfillDocumentImportRuns({ supabase: db.supabase, apply, limit, now: () => NOW })

  it('counts per provider what it would queue, and writes nothing on a dry run', async () => {
    const db = database([
      { id: 'company-a', provider: 'fortnox', finishedAgo: 30 * DAY },
      { id: 'company-b', provider: 'fortnox', finishedAgo: 40 * DAY },
      { id: 'company-c', provider: 'bokio', finishedAgo: 50 * DAY },
      { id: 'company-d', provider: 'visma', finishedAgo: 60 * DAY, kept: finishedRun({ provider: 'visma' }) },
    ])

    const result = await backfill(db, false)

    expect(result).toEqual({
      apply: false,
      finishedBefore: iso(NOW - 14 * DAY),
      providers: {
        fortnox: { companies: 2, queued: 2, skipped: {} },
        bokio: { companies: 1, queued: 1, skipped: {} },
        visma: { companies: 1, queued: 0, skipped: { run_kept: 1 } },
      },
    })
    expect(db.inserted()).toEqual([])
    expect(db.mock.findCalls('extension_data', 'update')).toEqual([])
  })

  it('reads every finished job of the underlag providers, newest first, and leaves a company whose latest job is inside the window to the continuation', async () => {
    const db = database(
      [
        { id: 'company-a', provider: 'fortnox', finishedAgo: 30 * DAY },
        // Its latest job finished two days ago: the continuation starts that one.
        { id: 'company-b', provider: 'fortnox', finishedAgo: 2 * DAY },
      ],
      { extraJobs: [{ company_id: 'company-b', provider: 'fortnox', finishedAgo: 40 * DAY }] },
    )

    const result = await backfill(db, false)

    expect(db.mock.findCalls('migration_jobs', 'eq')).toEqual([['phase', 'completed']])
    expect(db.mock.findCall('migration_jobs', 'in')).toEqual(['provider', ['fortnox', 'bokio', 'visma']])
    expect(db.mock.findCalls('migration_jobs', 'order')).toEqual([
      ['updated_at', { ascending: false }],
      ['id', { ascending: true }],
    ])
    expect(db.mock.findCall('migration_jobs', 'range')).toEqual([0, expect.any(Number)])
    expect(result.providers).toEqual({ fortnox: { companies: 1, queued: 1, skipped: {} } })
    expect(db.mock.findCall('extension_data', 'in')).toEqual(['company_id', ['company-a']])
  })

  it('queues the run the continuation queues, as the job\'s member on its connection, for the cron to take', async () => {
    const db = database([{ id: 'company-a', provider: 'fortnox', finishedAgo: 30 * DAY }])

    const result = await backfill(db, true)

    expect(result.providers.fortnox).toEqual({ companies: 1, queued: 1, skipped: {} })
    expect(db.inserted()).toEqual([{
      company_id: 'company-a',
      user_id: 'user-company-a',
      extension_id: 'arcim-migration',
      key: 'document_import_run',
      value: queuedDocumentImportRun('fortnox', 'consent-company-a', iso(NOW)),
    }])
    expect(db.mock.findCall('extension_data', 'upsert')?.[1]).toEqual({
      onConflict: 'company_id,extension_id,key', ignoreDuplicates: true,
    })
    // The cron's continuation takes it at once: server-driven, no lease, inside its window.
    expect(documentImportServerMayClaim(db.row('company-a')!.value as DocumentImportRunSummary, NOW + MINUTE)).toBe(true)
  })

  it('leaves a company that keeps any run as it is, without reading its member or connection', async () => {
    const kept: [string, unknown][] = [
      ['a finished run', finishedRun()],
      ['an unfinished run', finishedRun({ complete: false, nextCursor: 'file-40', scanned: 40 })],
      ['a run waiting for a reconnect', finishedRun({ complete: false, needsReconnect: true })],
      ['a run already queued', queuedDocumentImportRun('fortnox', 'consent-x', iso(NOW - DAY))],
      ['a value that is no summary', { started: true }],
    ]
    const db = database(kept.map(([, value], index) => ({
      id: `company-${index}`, provider: 'fortnox', finishedAgo: (20 + index) * DAY, kept: value,
    })))

    const result = await backfill(db, true)

    expect(result.providers.fortnox).toEqual({ companies: 5, queued: 0, skipped: { run_kept: 5 } })
    expect(db.inserted()).toEqual([])
    expect(db.mock.tables()).not.toContain('company_members')
  })

  it('queues nothing on a second pass', async () => {
    const db = database([
      { id: 'company-a', provider: 'fortnox', finishedAgo: 30 * DAY },
      { id: 'company-b', provider: 'visma', finishedAgo: 30 * DAY },
    ])

    await backfill(db, true)
    const second = await backfill(db, true)

    expect(db.inserted()).toHaveLength(2)
    expect(second.providers).toEqual({
      fortnox: { companies: 1, queued: 0, skipped: { run_kept: 1 } },
      visma: { companies: 1, queued: 0, skipped: { run_kept: 1 } },
    })
  })

  describe('queues nothing where the continuation would not', () => {
    const cases: [string, Partial<Company>, string][] = [
      ['without a ledger import in place', { ledger: false }, 'no_ledger_import'],
      ['when the job\'s member can no longer write', { role: 'viewer' }, 'driver_not_a_writer'],
      ['when the job\'s member left the company', { role: null }, 'driver_not_a_writer'],
      ['for an archived company', { archived: true }, 'company_archived'],
      ['when the job\'s connection is no longer accepted', { accepted: false }, 'connection_unknown'],
      ['when the job names no member', { jobUser: null }, 'job_without_member_or_connection'],
      ['when the job names no connection', { jobConsent: null }, 'job_without_member_or_connection'],
    ]

    it.each(cases)('%s', async (_reason, setup, skipped) => {
      const db = database([{ id: 'company-a', provider: 'fortnox', finishedAgo: 30 * DAY, ...setup }])

      const result = await backfill(db, true)

      expect(result.providers.fortnox).toEqual({ companies: 1, queued: 0, skipped: { [skipped]: 1 } })
      expect(db.inserted()).toEqual([])
    })
  })

  it('yields to a run another writer inserted first', async () => {
    const db = database([{ id: 'company-a', provider: 'bokio', finishedAgo: 30 * DAY }], { insertLoses: true })

    const result = await backfill(db, true)

    expect(result.providers.bokio).toEqual({ companies: 1, queued: 0, skipped: { written_elsewhere: 1 } })
  })

  it('queues at most the limit in one pass, newest job first, and the next pass takes the rest', async () => {
    const db = database([
      { id: 'company-old', provider: 'fortnox', finishedAgo: 60 * DAY },
      { id: 'company-new', provider: 'fortnox', finishedAgo: 20 * DAY },
      { id: 'company-mid', provider: 'fortnox', finishedAgo: 40 * DAY },
    ])

    const first = await backfill(db, true, 2)

    expect(first.providers.fortnox).toEqual({ companies: 3, queued: 2, skipped: { after_limit: 1 } })
    expect(db.inserted().map((row) => row.company_id)).toEqual(['company-new', 'company-mid'])

    const second = await backfill(db, true, 2)

    expect(second.providers.fortnox).toEqual({ companies: 3, queued: 1, skipped: { run_kept: 2 } })
    expect(db.row('company-old')).toBeDefined()
  })

  it('counts a company whose reads the database refused as failed, and goes on with the rest', async () => {
    const db = database([
      { id: 'company-a', provider: 'fortnox', finishedAgo: 20 * DAY, consentsFail: true },
      { id: 'company-b', provider: 'fortnox', finishedAgo: 30 * DAY },
    ])

    const result = await backfill(db, true)

    expect(result.providers.fortnox).toEqual({ companies: 2, queued: 1, skipped: { failed: 1 } })
    expect(db.row('company-a')).toBeUndefined()
    expect(logError).toHaveBeenCalledWith(
      'underlag run could not be queued by the backfill',
      expect.any(Error),
      { companyId: 'company-a' },
    )
  })
})
