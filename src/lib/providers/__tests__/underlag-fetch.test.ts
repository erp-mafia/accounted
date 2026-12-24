import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  UNDERLAG_FETCH_SILENT_MS,
  UNDERLAG_RUN_MAX_SERVER_FAILURES,
  UNDERLAG_SLICE_MAX_MS,
  UNDERLAG_SLICE_STARTED_KEY,
  readUnderlagFetch,
  underlagFetchNow,
  type UnderlagFetchRows,
} from '../underlag-fetch'

const NOW = Date.parse('2026-12-21T20:30:00Z')
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
const SILENT_MINUTES = UNDERLAG_FETCH_SILENT_MS / 60_000
const SLICE_MINUTES = UNDERLAG_SLICE_MAX_MS / 60_000

/** A run in the middle: 4 120 of 6 916 files gone through. */
function keptRun(summary: Record<string, unknown> = {}, updatedMinutesAgo = 1) {
  return {
    value: {
      provider: 'fortnox',
      complete: false,
      startedAt: minutesAgo(60),
      scanned: 4120,
      total: 6916,
      nextCursor: 'file-4120',
      ...summary,
    },
    updated_at: minutesAgo(updatedMinutesAgo),
  }
}

/** A register import that finished a minute ago, on a connection a member then accepted. */
function registerJob(row: Partial<NonNullable<UnderlagFetchRows['job']>> = {}): UnderlagFetchRows['job'] {
  return {
    provider: 'fortnox',
    phase: 'completed',
    state: 'completed',
    consent_id: 'consent-1',
    created_at: minutesAgo(10),
    updated_at: minutesAgo(1),
    ...row,
  }
}

const now = (rows: Partial<UnderlagFetchRows>) =>
  underlagFetchNow({ run: null, started: null, job: null, acceptedConsentIds: ['consent-1'], ...rows }, NOW)

describe('underlagFetchNow', () => {
  it('is null for a company that never moved in', () => {
    expect(now({ acceptedConsentIds: [] })).toBeNull()
  })

  describe('the run', () => {
    it('is running with how far it has come, whoever drives it', () => {
      const running = { state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 4120, total: 6916 }
      expect(now({ run: keptRun({ driver: 'browser' }) })).toEqual(running)
      expect(now({ run: keptRun({ driver: 'server' }) })).toEqual(running)
    })

    it('is running from the moment the server queues it, before the first slice has answered', () => {
      const queued = keptRun({ driver: 'server', nextCursor: null, scanned: 0, total: 0 })
      expect(now({ run: queued })).toEqual({ state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 0, total: 0 })
    })

    it('is running while the server waits between two attempts', () => {
      const waiting = keptRun({ serverFailures: UNDERLAG_RUN_MAX_SERVER_FAILURES - 1, serverRetryAt: minutesAgo(-20) }, 40)
      expect(now({ run: waiting })).toMatchObject({ state: 'running' })
    })

    it('has ended when it reached the end of the list, also with files left in locked years', () => {
      expect(now({ run: keptRun({ complete: true, scanned: 6916, locked: 12 }) })).toBeNull()
    })

    // A run nobody carries on must not keep a year open for good.
    it.each([
      ['silent for more than two hours', keptRun({}, SILENT_MINUTES + 1)],
      ['waiting for a person to connect the program again', keptRun({ needsReconnect: true })],
      ['given up by the server', keptRun({ serverFailures: UNDERLAG_RUN_MAX_SERVER_FAILURES })],
      ['kept with a time that cannot be read', { ...keptRun(), updated_at: 'never' }],
    ])('has stopped when it is %s', (_when, run) => {
      expect(now({ run })).toEqual({ state: 'stopped', provider: 'fortnox', providerName: 'Fortnox', scanned: 4120, total: 6916 })
    })

    // The program's list could not be read, so the slice reached no file: the
    // page stops there, and the server has no point to carry the run on from.
    it('has stopped when it has no point to go on from', () => {
      const run = keptRun({ driver: 'browser', nextCursor: null, scanned: 0, total: 0 })
      expect(now({ run })).toEqual({ state: 'stopped', provider: 'fortnox', providerName: 'Fortnox', scanned: 0, total: 0 })
    })

    it('says nothing when the row holds something else', () => {
      for (const value of [null, 'text', {}, { provider: 'fortnox' }, { provider: 'unknown', complete: false }]) {
        expect(now({ run: { value, updated_at: minutesAgo(1) } })).toBeNull()
      }
    })
  })

  // A slice answers only after the provider's whole listing, minutes for a
  // large company, and the run is written with its answer.
  describe('a slice a tab has begun', () => {
    const running = { state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 0, total: 0 }
    const begun = (minutes: number, provider = 'fortnox') => ({ value: { provider }, updated_at: minutesAgo(minutes) })

    it.each([
      ['no run was kept', null],
      ['the kept run has finished', keptRun({ complete: true }, 30)],
      ['the kept run waited for a reconnect', keptRun({ needsReconnect: true }, 30)],
      ['the server had given the kept run up', keptRun({ serverFailures: UNDERLAG_RUN_MAX_SERVER_FAILURES }, 30)],
      ['the kept run had gone silent', keptRun({}, SILENT_MINUTES + 1)],
    ])('is running before it has answered: %s', (_when, run) => {
      expect(now({ run, started: begun(1) })).toEqual(running)
    })

    it('leaves the word to the run once it has answered', () => {
      expect(now({ run: keptRun({ complete: true }, 1), started: begun(2) })).toBeNull()
      expect(now({ run: keptRun({ needsReconnect: true }, 1), started: begun(2) })).toMatchObject({ state: 'stopped' })
      expect(now({ run: keptRun({}, 3), started: begun(1) })).toMatchObject({ state: 'running', scanned: 4120 })
    })

    // One run is kept per company, whichever program it reads.
    it('is running when what was written after it is another program\'s run', () => {
      expect(now({ run: keptRun({ provider: 'bokio', complete: true }, 1), started: begun(2) })).toEqual(running)
    })

    it('holds nothing once no answer can come any more', () => {
      expect(now({ started: begun(SLICE_MINUTES) })).toEqual(running)
      expect(now({ started: begun(SLICE_MINUTES + 1) })).toBeNull()
      expect(now({ run: keptRun({ needsReconnect: true }, 60), started: begun(SLICE_MINUTES + 1) })).toMatchObject({ state: 'stopped' })
    })

    it('says nothing when the row holds something else', () => {
      for (const started of [begun(1, 'briox'), { value: null, updated_at: minutesAgo(1) }, { ...begun(1), updated_at: 'never' }]) {
        expect(now({ started })).toBeNull()
      }
    })
  })

  describe('the register import before it', () => {
    const expected = { state: 'expected', provider: 'fortnox', providerName: 'Fortnox', scanned: 0, total: 0 }

    // The onboarding offers to close the years as soon as the registers are in,
    // and the server starts the run some ten minutes later.
    it('is expected once the registers are in, also with records left to look at', () => {
      expect(now({ job: registerJob() })).toEqual(expected)
      expect(now({ job: registerJob({ state: 'needs_attention' }) })).toEqual(expected)
    })

    it('is expected while the registers are being imported, before the connection is accepted', () => {
      for (const state of ['queued', 'running', 'retry_wait'] as const) {
        expect(now({ job: registerJob({ state, phase: 'import' }), acceptedConsentIds: [] })).toEqual(expected)
      }
    })

    it('is expected again when the registers are imported once more after a finished run', () => {
      expect(now({ job: registerJob(), run: keptRun({ complete: true }) })).toEqual(expected)
    })

    it('is over when the run that followed it has finished', () => {
      expect(now({ job: registerJob({ created_at: minutesAgo(90) }), run: keptRun({ complete: true }) })).toBeNull()
    })

    // Where the server starts no run, or never got to it, nothing holds the years.
    it.each([
      ['the connection was never accepted', { job: registerJob(), acceptedConsentIds: [] }],
      ['the connection is gone', { job: registerJob({ consent_id: null }) }],
      ['no run came within two hours', { job: registerJob({ updated_at: minutesAgo(SILENT_MINUTES + 1) }) }],
      ['the register import stopped midway', { job: registerJob({ phase: 'import', state: 'needs_attention' }) }],
      ['no underlag are fetched from the program', { job: registerJob({ provider: 'briox' }) }],
    ])('is not expected when %s', (_why, rows) => {
      expect(now(rows)).toBeNull()
    })

    it('leaves a run that waits for a reconnect as stopped: the server starts none over it', () => {
      expect(now({ job: registerJob(), run: keptRun({ needsReconnect: true }) })).toMatchObject({ state: 'stopped', scanned: 4120 })
    })
  })
})

describe('readUnderlagFetch', () => {
  type Answer = { data: unknown; error: unknown }

  /** A client that answers per table and keeps the filters it was asked with. */
  function client(answers: Record<string, Partial<Answer>>) {
    const asked: Record<string, unknown[][]> = {}
    const from = vi.fn((table: string) => {
      const answer: Answer = { data: null, error: null, ...answers[table] }
      const query: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'in', 'order', 'limit']) {
        query[method] = (...args: unknown[]) => {
          ;(asked[table] ??= []).push([method, ...args])
          return query
        }
      }
      query.maybeSingle = async () => answer
      query.then = (resolve: (value: Answer) => unknown) => resolve(answer)
      return query
    })
    return { supabase: { from } as unknown as SupabaseClient, asked }
  }

  it('reads the run, the latest slice, the latest register import and the accepted connections of the company', async () => {
    const { supabase, asked } = client({
      extension_data: { data: keptRun({ complete: true }) },
      migration_jobs: { data: [registerJob()] },
      provider_consents: { data: [{ id: 'consent-1' }] },
    })
    expect(await readUnderlagFetch(supabase, 'company-1', NOW)).toMatchObject({ state: 'expected' })

    for (const table of ['extension_data', 'migration_jobs', 'provider_consents']) {
      expect(asked[table]).toContainEqual(['eq', 'company_id', 'company-1'])
    }
    expect(asked.extension_data).toContainEqual(['eq', 'extension_id', 'arcim-migration'])
    expect(asked.extension_data).toContainEqual(['eq', 'key', 'document_import_run'])
    expect(asked.extension_data).toContainEqual(['eq', 'key', UNDERLAG_SLICE_STARTED_KEY])
    expect(asked.migration_jobs).toContainEqual(['order', 'created_at', { ascending: false }])
    expect(asked.provider_consents).toContainEqual(['eq', 'status', 1])
  })

  // The server starts the run of the latest import that finished, whatever
  // came after it: one that stopped midway, or one from a program without files.
  it('reads past a register import the server starts nothing from', async () => {
    const { supabase, asked } = client({
      migration_jobs: { data: [registerJob({ phase: 'import', state: 'needs_attention' }), registerJob()] },
      provider_consents: { data: [{ id: 'consent-1' }] },
    })
    expect(await readUnderlagFetch(supabase, 'company-1', NOW)).toMatchObject({ state: 'expected' })

    expect(asked.migration_jobs).toContainEqual(['in', 'provider', ['fortnox', 'bokio', 'visma']])
    expect(asked.migration_jobs).toContainEqual(['limit', 2])
  })

  it('counts a first register import that is still going on', async () => {
    const { supabase } = client({ migration_jobs: { data: [registerJob({ phase: 'import', state: 'running' })] } })
    expect(await readUnderlagFetch(supabase, 'company-1', NOW)).toMatchObject({ state: 'expected' })
  })

  it.each(['extension_data', 'migration_jobs', 'provider_consents'])(
    'throws when %s cannot be read, with the database code',
    async (table) => {
      const { supabase } = client({ [table]: { error: { code: '57014', message: 'canceling statement due to statement timeout' } } })
      await expect(readUnderlagFetch(supabase, 'company-1', NOW)).rejects.toMatchObject({ code: '57014' })
    },
  )
})
