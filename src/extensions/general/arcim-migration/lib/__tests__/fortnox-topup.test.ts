/**
 * The nightly top-up from Fortnox (lib/fortnox-topup.ts): which companies a
 * night runs, that each year goes through the append as the member who
 * turned it on, and what the connection is told: vouchers added, nothing
 * new, a night tried again, or why it stopped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExtensionSettings } from '@/lib/extensions/types'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/company/company-access', () => ({ readLiveMembership: vi.fn() }))
vi.mock('@/lib/providers/resolve-consent', () => ({ resolveConsent: vi.fn() }))
vi.mock('@/lib/import/sie-append', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-append')>()),
  appendableSIEYears: vi.fn(),
}))
vi.mock('../sie-fetcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-fetcher')>()),
  fetchProviderSieFiles: vi.fn(),
}))
vi.mock('@/lib/import/sie-jobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-jobs')>()),
  submitSIEJob: vi.fn(),
  getSIEJob: vi.fn(),
  acceptsSIEJobs: vi.fn(),
  runsSIEJobs: vi.fn(),
}))
vi.mock('@/lib/import/sie-job-worker', () => ({ runSIEWorker: vi.fn() }))
// A plain wrapper (not a vi.fn, which resetAllMocks would empty) that records
// which exports were parsed, in order with the submits.
const events: string[] = []
vi.mock('@/lib/import/sie-parser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/import/sie-parser')>()
  return { ...actual, parseSIEFile: (...args: Parameters<typeof actual.parseSIEFile>) => {
    events.push(`parse ${args[0]}`)
    return actual.parseSIEFile(...args)
  } }
})
vi.mock('@/lib/import/sie-import', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-import')>()),
  loadMappings: vi.fn(),
}))

import { readLiveMembership } from '@/lib/company/company-access'
import { resolveConsent } from '@/lib/providers/resolve-consent'
import { ProviderCallError } from '@/lib/providers/with-provider-call'
import { ExecutionBudgetExceeded, ResponseByteLimitExceeded } from '@/lib/http/execution-budget'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { appendableSIEYears, appendConflictRefusal, appendNothingNewRefusal } from '@/lib/import/sie-append'
import {
  acceptsSIEJobs, getSIEJob, runsSIEJobs, sieAppendRefusalError, SIEJobDatabaseError, SIEJobValidationError, submitSIEJob,
} from '@/lib/import/sie-jobs'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { loadMappings } from '@/lib/import/sie-import'
import { FiscalYearSelectionError, fetchProviderSieFiles } from '../sie-fetcher'
import { SIE_REQUEST_LIMITS, SieRequestLimitError } from '../sie-request-limits'
import { parseSIEFile } from '@/lib/import/sie-parser'
import {
  FORTNOX_TOPUP_KEY,
  FORTNOX_TOPUP_RUN_KEY,
  fortnoxTopupErrorVerdict,
  fortnoxTopupView,
  readFortnoxTopup,
  resumeFortnoxTopupAfterReconnect,
  runFortnoxTopups,
  withoutSourceVouchers,
  type FortnoxTopupRun,
  type FortnoxTopupSetting,
} from '../fortnox-topup'

const NOW = Date.parse('2026-11-26T01:30:00.000Z')
const SETTING: FortnoxTopupSetting = {
  enabled: true, consentId: 'consent-1', changedBy: 'user-1', changedAt: '2026-11-20T10:00:00.000Z',
}
const YEAR_2026 = {
  fiscalPeriodId: 'p-2026', name: '2026', start: '2026-01-01', end: '2026-12-31', baseImportId: 'base-2026',
  sourceYear: { start: '2026-01-01', end: '2026-12-31' },
}
const SIE_2026 = [
  '#FLAGGA 0', '#PROGRAM "Fortnox" 3.62', '#SIETYP 4', '#RAR 0 20260101 20261231',
  '#KONTO 1930 "Företagskonto"', '#KONTO 3001 "Försäljning"',
  '#VER A 1 20260304 "Faktura 1"', '{', '#TRANS 1930 {} 100.00', '#TRANS 3001 {} -100.00', '}',
].join('\n')

type Row = Record<string, unknown>

function settingRow(companyId: string, setting: FortnoxTopupSetting = SETTING): Row {
  return { id: `setting-${companyId}`, company_id: companyId, key: FORTNOX_TOPUP_KEY, value: setting, updated_at: 'v-setting' }
}

function runRow(companyId: string, run: Partial<FortnoxTopupRun>): Row {
  return {
    id: `run-${companyId}`, company_id: companyId, key: FORTNOX_TOPUP_RUN_KEY, updated_at: 'v-run',
    value: { settingChangedAt: SETTING.changedAt, startedAt: '2026-11-25T01:30:00.000Z', finishedAt: '2026-11-25T01:31:00.000Z', outcome: 'nothing_new',
      added: 0, skippedDuplicates: 0, skippedReversed: 0, failures: 0, reason: null, ...run },
  }
}

interface BooksOptions {
  /** The compare-and-set on the run row finds nothing: another delivery claimed it. */
  claimLost?: boolean
  /** The setting as it reads when the run checks it again, per read (the last one sticks); default: as listed. */
  current?: Array<FortnoxTopupSetting | null>
  /** The year's entries from Fortnox imports, by status. */
  reversed?: Row[]
  posted?: Row[]
}

/** The books as the sweep reads and writes them. */
function books(rows: Row[], options: BooksOptions = {}) {
  const current = [...(options.current ?? [])]
  const mock = createTableMockSupabase({
    extension_data: (calls) => {
      if (calls.some((c) => c.method === 'insert')) return { data: { id: 'run-new' } }
      if (calls.some((c) => c.method === 'update')) {
        const compareAndSet = calls.some((c) => c.method === 'eq' && c.args[0] === 'updated_at')
        return { data: compareAndSet && options.claimLost ? [] : [{ id: 'run-claimed' }] }
      }
      if (calls.some((c) => c.method === 'maybeSingle')) {
        // The setting read again before the claim and before each year.
        const company = calls.find((c) => c.method === 'eq' && c.args[0] === 'company_id')?.args[1]
        const listed = rows.find((r) => r.company_id === company && r.key === FORTNOX_TOPUP_KEY)?.value ?? null
        const value = current.length ? (current.length > 1 ? current.shift() : current[0]) : listed
        return { data: value ? { value } : null }
      }
      return { data: rows }
    },
    // The year's batches: the Fortnox import, another program's, and a
    // Fortnox append undone before it completed (its manifest names it).
    sie_imports: { data: [{ id: 'base-2026', program: 'Fortnox', sealed_program: null },
      { id: 'other-2026', program: 'Bokio', sealed_program: null }, { id: 'early-2026', program: null, sealed_program: 'Fortnox' }] },
    journal_entries: (calls) => {
      const status = calls.find((c) => c.method === 'eq' && c.args[0] === 'status')?.args[1]
      const [from, to] = (calls.find((c) => c.method === 'range')?.args ?? [0, Infinity]) as [number, number]
      return { data: ((status === 'reversed' ? options.reversed : options.posted) ?? []).slice(from, to + 1) }
    },
  })
  return { ...mock, supabase: mock.supabase as unknown as SupabaseClient }
}

/** The run each company's night ended with: the last write of the run row. */
function finalRun(payloads: (table: string, method: string) => unknown[]): FortnoxTopupRun {
  return (payloads('extension_data', 'update').at(-1) as { value: FortnoxTopupRun }).value
}

let clock = NOW
const sweep = (supabase: SupabaseClient) => runFortnoxTopups({
  supabase, deadline: NOW + 600_000, hardDeadline: NOW + 760_000,
  now: () => clock, sleep: async (ms) => { clock += ms },
})

beforeEach(() => {
  vi.resetAllMocks()
  events.length = 0
  clock = NOW
  vi.mocked(acceptsSIEJobs).mockReturnValue(true)
  vi.mocked(runsSIEJobs).mockReturnValue(true)
  vi.mocked(readLiveMembership).mockResolvedValue({ role: 'owner', companyName: null, orgNumber: null })
  vi.mocked(appendableSIEYears).mockResolvedValue([YEAR_2026])
  vi.mocked(resolveConsent).mockResolvedValue({ consent: { provider: 'fortnox' }, accessToken: 'token-1' })
  vi.mocked(fetchProviderSieFiles).mockResolvedValue({
    files: [{ fiscalYear: 2026, rawContent: SIE_2026 }], failedYears: [], sourceYears: [], omittedYears: [],
  })
  vi.mocked(loadMappings).mockResolvedValue([])
  vi.mocked(submitSIEJob).mockResolvedValue({ id: 'import-1', job_state: 'queued' } as never)
  vi.mocked(runSIEWorker).mockResolvedValue({ jobs: 1, chunks: 1 })
  vi.mocked(getSIEJob).mockResolvedValue({
    id: 'import-1', job_state: 'completed', job_result: { details: { append: { added: 3, possibleDuplicatesSkipped: 1 } } },
  } as never)
})

describe('a night of the top-up', () => {
  it('adds each year\'s new vouchers through the append, as the member who turned it on', async () => {
    const { supabase, payloads } = books([settingRow('company-1')])
    const result = await sweep(supabase)

    expect(fetchProviderSieFiles).toHaveBeenCalledWith('fortnox', 'token-1', undefined, { years: [2026], fileLimitAtSubmit: true })
    expect(submitSIEJob).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', SIE_2026, expect.any(Array),
      { filename: 'fortnox-2026-11-26.se', createFiscalPeriod: false, importOpeningBalances: false,
        importTransactions: true, onExistingPeriod: 'append' },
      undefined, 'provider_migration',
      { source: 'migration', via: 'provider_migration', fetchedBy: { type: 'cron', user_id: 'user-1', label: 'fortnox-topup' } })
    expect(runSIEWorker).toHaveBeenCalledWith(expect.objectContaining({ importId: 'import-1', supabase }))
    // The first night claims the company by inserting its run row.
    expect(payloads('extension_data', 'insert')).toEqual([expect.objectContaining({
      company_id: 'company-1', user_id: 'user-1', extension_id: 'arcim-migration', key: FORTNOX_TOPUP_RUN_KEY,
      value: expect.objectContaining({ outcome: 'running', finishedAt: null }),
    })])
    expect(finalRun(payloads)).toEqual({ settingChangedAt: SETTING.changedAt, startedAt: '2026-11-26T01:30:00.000Z', finishedAt: expect.any(String),
      outcome: 'added', added: 3, skippedDuplicates: 1, skippedReversed: 0, failures: 0, reason: null })
    expect(result).toEqual({ due: 1, ran: 1, added: 1, nothingNew: 0, failed: 0, stopped: 0, running: 0 })
  })

  it('fetches each open year in its own request, so two years too large together both import', async () => {
    const year2025 = { ...YEAR_2026, fiscalPeriodId: 'p-2025', name: '2025', start: '2025-01-01', end: '2025-12-31', baseImportId: 'base-2025',
      sourceYear: { start: '2025-01-01', end: '2025-12-31' } }
    const sie2025 = SIE_2026.replaceAll('2026', '2025')
    vi.mocked(appendableSIEYears).mockResolvedValue([year2025, YEAR_2026])
    // Each year fits one request; both together pass the request's byte limit.
    vi.mocked(fetchProviderSieFiles).mockImplementation(async (_provider, _token, _company, opts) => {
      if ((opts?.years?.length ?? 0) > 1) throw new SieRequestLimitError('bytes', 64 * 1024 * 1024)
      const year = opts!.years![0]
      return { files: [{ fiscalYear: year, rawContent: year === 2025 ? sie2025 : SIE_2026 }], failedYears: [], sourceYears: [], omittedYears: [] }
    })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)

    expect(vi.mocked(fetchProviderSieFiles).mock.calls.map((call) => call[3])).toEqual([{ years: [2025], fileLimitAtSubmit: true }, { years: [2026], fileLimitAtSubmit: true }])
    expect(vi.mocked(submitSIEJob).mock.calls.map((call) => call[3])).toEqual([sie2025, SIE_2026])
    expect(finalRun(payloads)).toMatchObject({ outcome: 'added' })
  })

  it('parses each source year when the run reaches it, not every open year up front', async () => {
    const year2025 = { ...YEAR_2026, fiscalPeriodId: 'p-2025', name: '2025', start: '2025-01-01', end: '2025-12-31', baseImportId: 'base-2025',
      sourceYear: { start: '2025-01-01', end: '2025-12-31' } }
    const sie2025 = SIE_2026.replaceAll('2026', '2025')
    vi.mocked(appendableSIEYears).mockResolvedValue([year2025, YEAR_2026])
    vi.mocked(fetchProviderSieFiles).mockImplementation(async (_provider, _token, _company, opts) => {
      const year = opts!.years![0]
      return { files: [{ fiscalYear: year, rawContent: year === 2025 ? sie2025 : SIE_2026 }], failedYears: [], sourceYears: [], omittedYears: [] }
    })
    vi.mocked(submitSIEJob).mockImplementation(async (_supabase, _company, _user, raw) => {
      events.push(`submit ${raw}`)
      return { id: 'import-1', job_state: 'queued' } as never
    })
    const { supabase } = books([settingRow('company-1')])
    await sweep(supabase)

    const at = (event: string) => events.indexOf(event)
    expect(at(`submit ${sie2025}`)).toBeGreaterThan(-1)
    // 2026 is parsed only after 2025 went to the import: one parsed ledger at a time.
    expect(at(`parse ${SIE_2026}`)).toBeGreaterThan(at(`submit ${sie2025}`))
    expect(events.filter((event) => event === `parse ${sie2025}`)).toHaveLength(1)
  })

  it('appends the years before one too large for a fetch, then stops on that year without fetching the rest', async () => {
    const year = (y: number) => ({ ...YEAR_2026, fiscalPeriodId: `p-${y}`, name: String(y), start: `${y}-01-01`, end: `${y}-12-31`,
      baseImportId: `base-${y}`, sourceYear: { start: `${y}-01-01`, end: `${y}-12-31` } })
    const sie2024 = SIE_2026.replaceAll('2026', '2024')
    vi.mocked(appendableSIEYears).mockResolvedValue([year(2024), year(2025), YEAR_2026])
    // 2025 alone passes the limit; 2026 is never asked for.
    vi.mocked(fetchProviderSieFiles).mockImplementation(async (_provider, _token, _company, opts) => {
      const y = opts!.years![0]
      if (y === 2025) throw new SieRequestLimitError('bytes', 64 * 1024 * 1024)
      return { files: [{ fiscalYear: y, rawContent: sie2024 }], failedYears: [], sourceYears: [], omittedYears: [] }
    })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)

    expect(vi.mocked(fetchProviderSieFiles).mock.calls.map((call) => call[3])).toEqual([{ years: [2024], fileLimitAtSubmit: true }, { years: [2025], fileLimitAtSubmit: true }])
    expect(vi.mocked(submitSIEJob).mock.calls.map((call) => call[3])).toEqual([sie2024])
    expect(finalRun(payloads)).toMatchObject({ outcome: 'stopped', added: 3, reason: expect.objectContaining({ code: 'FORTNOX_TOPUP_SIE_TOO_LARGE' }) })
  })

  it('appends the years fetched before a later listing fails, then fails the night on that year', async () => {
    const year2025 = { ...YEAR_2026, fiscalPeriodId: 'p-2025', name: '2025', start: '2025-01-01', end: '2025-12-31', baseImportId: 'base-2025',
      sourceYear: { start: '2025-01-01', end: '2025-12-31' } }
    const sie2025 = SIE_2026.replaceAll('2026', '2025')
    vi.mocked(appendableSIEYears).mockResolvedValue([year2025, YEAR_2026])
    // Each request lists the years again; the second listing fails.
    vi.mocked(fetchProviderSieFiles).mockImplementation(async (_provider, _token, _company, opts) => {
      if (opts!.years![0] === 2026) throw new ProviderCallError('PROVIDER_UPSTREAM_ERROR', 'fortnox', 'HTTP 502')
      return { files: [{ fiscalYear: 2025, rawContent: sie2025 }], failedYears: [], sourceYears: [], omittedYears: [] }
    })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)

    expect(vi.mocked(submitSIEJob).mock.calls.map((call) => call[3])).toEqual([sie2025])
    expect(finalRun(payloads)).toMatchObject({ outcome: 'failed', added: 3, failures: 1, reason: { code: 'FORTNOX_TOPUP_PROVIDER_UNAVAILABLE' } })
  })

  it('appends the years before a later export Fortnox could not serve, then fails the night on it', async () => {
    const year2025 = { ...YEAR_2026, fiscalPeriodId: 'p-2025', name: '2025', start: '2025-01-01', end: '2025-12-31', baseImportId: 'base-2025',
      sourceYear: { start: '2025-01-01', end: '2025-12-31' } }
    const sie2025 = SIE_2026.replaceAll('2026', '2025')
    vi.mocked(appendableSIEYears).mockResolvedValue([year2025, YEAR_2026])
    vi.mocked(fetchProviderSieFiles).mockImplementation(async (_provider, _token, _company, opts) => opts!.years![0] === 2026
      ? { files: [], failedYears: [{ year: 2026, error: 'HTTP 500', code: 'PROVIDER_SIE_FETCH_FAILED' }], sourceYears: [], omittedYears: [] }
      : { files: [{ fiscalYear: 2025, rawContent: sie2025 }], failedYears: [], sourceYears: [], omittedYears: [] })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)

    expect(vi.mocked(submitSIEJob).mock.calls.map((call) => call[3])).toEqual([sie2025])
    expect(finalRun(payloads)).toMatchObject({ outcome: 'failed', added: 3, failures: 1 })
  })

  it('fetches every year again with the new token when Fortnox ends the token on a later year', async () => {
    const year2025 = { ...YEAR_2026, fiscalPeriodId: 'p-2025', name: '2025', start: '2025-01-01', end: '2025-12-31', baseImportId: 'base-2025',
      sourceYear: { start: '2025-01-01', end: '2025-12-31' } }
    const sie2025 = SIE_2026.replaceAll('2026', '2025')
    vi.mocked(appendableSIEYears).mockResolvedValue([year2025, YEAR_2026])
    vi.mocked(resolveConsent)
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'old' })
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'new' })
    vi.mocked(fetchProviderSieFiles).mockImplementation(async (_provider, token, _company, opts) => {
      const year = opts!.years![0]
      if (token === 'old' && year === 2026) return { files: [], failedYears: [{ year, error: 'HTTP 401', code: 'PROVIDER_AUTH_EXPIRED' }], sourceYears: [], omittedYears: [] }
      return { files: [{ fiscalYear: year, rawContent: year === 2025 ? sie2025 : SIE_2026 }], failedYears: [], sourceYears: [], omittedYears: [] }
    })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)

    expect(vi.mocked(fetchProviderSieFiles).mock.calls.map((call) => [call[1], call[3]!.years![0]]))
      .toEqual([['old', 2025], ['old', 2026], ['new', 2025], ['new', 2026]])
    expect(vi.mocked(submitSIEJob).mock.calls.map((call) => call[3])).toEqual([sie2025, SIE_2026])
    expect(finalRun(payloads)).toMatchObject({ outcome: 'added' })
  })

  it('passes the real byte checks with two years that only together exceed one request', async () => {
    const year2025 = { ...YEAR_2026, fiscalPeriodId: 'p-2025', name: '2025', start: '2025-01-01', end: '2025-12-31', baseImportId: 'base-2025',
      sourceYear: { start: '2025-01-01', end: '2025-12-31' } }
    vi.mocked(appendableSIEYears).mockResolvedValue([year2025, YEAR_2026])
    // The fetcher here is the real one, down to the Fortnox client; only the
    // HTTP answers are canned. Each export is 40 MiB: under the per-file limit,
    // and twice that is over the 64 MiB a request may carry.
    const actual = await vi.importActual<typeof import('../sie-fetcher')>('../sie-fetcher')
    vi.mocked(fetchProviderSieFiles).mockImplementation(actual.fetchProviderSieFiles)
    const exportBytes = 40 * 1024 * 1024
    expect(exportBytes).toBeLessThan(SIE_REQUEST_LIMITS.fileBytes)
    expect(2 * exportBytes).toBeGreaterThan(SIE_REQUEST_LIMITS.bytes)
    const padded = (sie: string) => {
      const filler = `#KONTO 9999 "${'x'.repeat(1000)}"\n`
      return sie + '\n' + filler.repeat(Math.ceil((exportBytes - sie.length) / filler.length))
    }
    const exports = new Map([['1', padded(SIE_2026.replaceAll('2026', '2025'))], ['2', padded(SIE_2026)]])
    const requested: string[] = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input)
      requested.push(url.replace(/^https?:\/\/[^/]+/, ''))
      if (url.includes('/financialyears')) {
        return new Response(JSON.stringify({ FinancialYears: [
          { Id: 1, FromDate: '2025-01-01', ToDate: '2025-12-31' },
          { Id: 2, FromDate: '2026-01-01', ToDate: '2026-12-31' },
        ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      const id = /financialyear=(\d+)/.exec(url)?.[1]
      const body = id ? exports.get(id) : undefined
      if (!body) return new Response('not found', { status: 404 })
      return new Response(new TextEncoder().encode(body), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    }) as typeof fetch)
    try {
      const { supabase, payloads } = books([settingRow('company-1')])
      await sweep(supabase)

      expect(requested.filter((path) => path.includes('/sie/4'))).toEqual([
        expect.stringContaining('financialyear=1'), expect.stringContaining('financialyear=2'),
      ])
      const submitted = vi.mocked(submitSIEJob).mock.calls.map((call) => call[3] as string)
      expect(submitted).toHaveLength(2)
      expect(submitted.map((content) => Buffer.byteLength(content, 'utf8') > 39 * 1024 * 1024)).toEqual([true, true])
      expect(finalRun(payloads)).toMatchObject({ outcome: 'added' })
    } finally {
      fetchSpy.mockRestore()
    }
  }, 120_000)

  it('records a night with nothing new, and the possible duplicates it left out', async () => {
    vi.mocked(submitSIEJob).mockRejectedValue(sieAppendRefusalError(appendNothingNewRefusal(40, 2)))
    const { supabase, payloads } = books([settingRow('company-1'), runRow('company-1', {})])
    await sweep(supabase)
    expect(runSIEWorker).not.toHaveBeenCalled()
    expect(finalRun(payloads)).toMatchObject({ outcome: 'nothing_new', added: 0, skippedDuplicates: 2, failures: 0, reason: null })
  })

  it('stops on a refusal with its own sentence, and the connection shows it until the top-up is turned on again', async () => {
    vi.mocked(submitSIEJob).mockRejectedValue(sieAppendRefusalError(appendConflictRefusal([{ sourceId: 'A7', voucher: 'A7' }])))
    const { supabase, payloads } = books([settingRow('company-1')])
    const result = await sweep(supabase)

    const run = finalRun(payloads)
    expect(run).toMatchObject({ outcome: 'stopped', added: 0, reason: { code: 'SIE_IMPORT_APPEND_CONFLICT' } })
    expect(run.reason!.message).toContain('A7')
    // An English reader is told the same: which voucher, and what to do.
    expect(run.reason!.message_en).toBe(
      "1 of the file's vouchers has the same number as a booked voucher but different content: A7. " +
        "Appending only adds new vouchers and never changes booked ones. If the file is the correct one, replace the fiscal year's import instead.",
    )
    expect(result.stopped).toBe(1)
    expect(fortnoxTopupView(SETTING, run)).toEqual({ consentId: 'consent-1', enabled: false, lastRun: run })
    // Turned on again: a new choice, the stop belongs to the one before.
    expect(fortnoxTopupView({ ...SETTING, changedAt: '2026-11-26T09:00:00.000Z' }, run))
      .toEqual({ consentId: 'consent-1', enabled: true, lastRun: null })
  })

  it('tries a night Fortnox does not answer again the next night, and the third failed night in a row stops it', async () => {
    vi.mocked(fetchProviderSieFiles).mockRejectedValue(new ProviderCallError('PROVIDER_UPSTREAM_ERROR', 'fortnox', 'HTTP 502'))
    const second = books([settingRow('company-1'), runRow('company-1', { outcome: 'failed', failures: 1 })])
    await sweep(second.supabase)
    // The claim is a compare-and-set on the row as read.
    expect(second.findCalls('extension_data', 'eq')).toEqual(expect.arrayContaining([['id', 'run-company-1'], ['updated_at', 'v-run']]))
    expect(finalRun(second.payloads)).toMatchObject({ outcome: 'failed', failures: 2, reason: { code: 'FORTNOX_TOPUP_PROVIDER_UNAVAILABLE' } })
    expect(submitSIEJob).not.toHaveBeenCalled()

    const third = books([settingRow('company-1'), runRow('company-1', { outcome: 'failed', failures: 2 })])
    await sweep(third.supabase)
    const run = finalRun(third.payloads)
    expect(run).toMatchObject({ outcome: 'stopped', failures: 3 })
    expect(run.reason!.message).toContain('tre misslyckade nätter i rad')
    expect(run.reason!.message_en).toContain('three failed nights in a row')

    // Failed nights under an earlier choice do not count: it was turned on again since.
    const again = books([settingRow('company-1'), runRow('company-1', { outcome: 'failed', failures: 2, settingChangedAt: '2026-11-01T08:00:00.000Z' })])
    await sweep(again.supabase)
    expect(finalRun(again.payloads)).toMatchObject({ outcome: 'failed', failures: 1, settingChangedAt: SETTING.changedAt })
  })

  it('stops at once when Fortnox refuses the connection', async () => {
    vi.mocked(resolveConsent).mockRejectedValue(new ProviderCallError('PROVIDER_AUTH_EXPIRED', 'fortnox', 'refresh refused'))
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)
    expect(fetchProviderSieFiles).not.toHaveBeenCalled()
    expect(finalRun(payloads)).toMatchObject({ outcome: 'stopped', reason: {
      code: 'PROVIDER_AUTH_EXPIRED', message: getErrorEntry('PROVIDER_AUTH_EXPIRED')!.message_sv,
    } })
  })

  it('replaces a token Fortnox ends midway once, and fetches the years again', async () => {
    vi.mocked(resolveConsent)
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'old' })
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'new' })
    vi.mocked(fetchProviderSieFiles).mockResolvedValueOnce({
      files: [], failedYears: [{ year: 2026, error: 'HTTP 401', code: 'PROVIDER_AUTH_EXPIRED' }], sourceYears: [], omittedYears: [],
    })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)
    expect(resolveConsent).toHaveBeenLastCalledWith('company-1', 'consent-1', { rejectedAccessToken: 'old' })
    expect(fetchProviderSieFiles).toHaveBeenLastCalledWith('fortnox', 'new', undefined, { years: [2026], fileLimitAtSubmit: true })
    expect(finalRun(payloads)).toMatchObject({ outcome: 'added', added: 3 })
  })

  it('stops before Fortnox is asked when the member who turned it on can no longer book', async () => {
    vi.mocked(readLiveMembership).mockResolvedValue({ role: 'viewer', companyName: null, orgNumber: null })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)
    expect(readLiveMembership).toHaveBeenCalledWith(supabase, 'user-1', 'company-1')
    expect(resolveConsent).not.toHaveBeenCalled()
    expect(finalRun(payloads)).toMatchObject({ outcome: 'stopped', reason: { code: 'FORTNOX_TOPUP_ACTOR_CANNOT_BOOK' } })
  })

  it('stops when no year imported from Fortnox takes vouchers any more', async () => {
    vi.mocked(appendableSIEYears).mockResolvedValue([])
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)
    expect(appendableSIEYears).toHaveBeenCalledWith(supabase, 'company-1', 'Fortnox')
    expect(resolveConsent).not.toHaveBeenCalled()
    expect(finalRun(payloads)).toMatchObject({ outcome: 'stopped', reason: {
      code: 'PROVIDER_TOPUP_NO_OPEN_YEAR', message: getErrorEntry('PROVIDER_TOPUP_NO_OPEN_YEAR')!.message_sv,
    } })
  })

  it('leaves alone a company that ran tonight, one that stopped, one switched off and one another delivery took', async () => {
    const { supabase } = books([
      settingRow('ran'), runRow('ran', { startedAt: '2026-11-25T23:30:00.000Z' }),
      settingRow('stopped'), runRow('stopped', { outcome: 'stopped', reason: { code: 'X', message: 'Stopp.' } }),
      settingRow('off', { ...SETTING, enabled: false }),
      settingRow('taken'), runRow('taken', {}),
    ], { claimLost: true })
    const result = await sweep(supabase)
    expect(result).toEqual({ due: 1, ran: 0, added: 0, nothingNew: 0, failed: 0, stopped: 0, running: 0 })
    expect(readLiveMembership).not.toHaveBeenCalled()
    expect(submitSIEJob).not.toHaveBeenCalled()
  })

  it('runs the other companies while one with a large ledger is still at it', async () => {
    let endLarge = () => {}
    vi.mocked(resolveConsent).mockImplementation(async (companyId) => {
      if (companyId === 'large') await new Promise<void>((resolve) => { endLarge = resolve })
      return { consent: { provider: 'fortnox' }, accessToken: 'token-1' } as never
    })
    const { supabase } = books([settingRow('large'), settingRow('company-1'), settingRow('company-2')])

    const running = sweep(supabase)
    await vi.waitFor(() => expect(vi.mocked(submitSIEJob).mock.calls.map(([, companyId]) => companyId)).toEqual(['company-1', 'company-2']))

    endLarge()
    expect(await running).toMatchObject({ due: 3, ran: 3, added: 3 })
  })

  it('runs nothing and records nothing while the installation has SIE imports paused', async () => {
    vi.mocked(acceptsSIEJobs).mockReturnValue(false)
    const { supabase, tables } = books([settingRow('company-1')])
    expect(await sweep(supabase)).toMatchObject({ paused: true, ran: 0 })
    expect(tables()).toEqual([])
  })

  it('counts a run the platform ended as a failed night, and stops at the third', async () => {
    // Claimed 30 minutes ago and never finished: the cron is long gone.
    const { supabase, payloads } = books([settingRow('company-1'),
      runRow('company-1', { startedAt: '2026-11-26T01:00:00.000Z', finishedAt: null, outcome: 'running', failures: 2 })])
    await sweep(supabase)
    expect(submitSIEJob).not.toHaveBeenCalled()
    expect(finalRun(payloads)).toMatchObject({ outcome: 'stopped', failures: 3, reason: { code: 'FORTNOX_TOPUP_UNFINISHED' } })
  })

  it('leaves an import that outlasts the run to the SIE worker, and the connection reads it once it has ended', async () => {
    vi.mocked(getSIEJob).mockResolvedValue({ id: 'import-1', job_state: 'running' } as never)
    const { supabase, payloads } = books([settingRow('company-1')])
    const result = await sweep(supabase)
    const run = finalRun(payloads)
    expect(run).toMatchObject({ outcome: 'running', importId: 'import-1', finishedAt: expect.any(String) })
    expect(result.running).toBe(1)

    vi.mocked(getSIEJob).mockResolvedValue({
      id: 'import-1', job_state: 'completed', job_result: { details: { append: { added: 4, possibleDuplicatesSkipped: 0 } } },
    } as never)
    const stored: Record<string, unknown> = { [FORTNOX_TOPUP_KEY]: SETTING, [FORTNOX_TOPUP_RUN_KEY]: run }
    const settings = { get: vi.fn(async (key: string) => stored[key] ?? null), set: vi.fn(), clear: vi.fn() } as unknown as ExtensionSettings
    const view = await readFortnoxTopup(settings, supabase, 'company-1')
    expect(getSIEJob).toHaveBeenLastCalledWith(supabase, 'company-1', 'import-1')
    expect(view).toMatchObject({ enabled: true, lastRun: { outcome: 'added', added: 4 } })
  })
})

describe('what a night leaves alone', () => {
  it('does not run a company switched off after the night\'s list was read', async () => {
    const { supabase, payloads } = books([settingRow('company-1')], { current: [{ ...SETTING, enabled: false, changedAt: '2026-11-26T01:29:00.000Z' }] })
    expect(await sweep(supabase)).toMatchObject({ due: 1, ran: 0 })
    expect(payloads('extension_data', 'insert')).toEqual([])
    expect(resolveConsent).not.toHaveBeenCalled()
  })

  it('books nothing more once it is switched off during the run', async () => {
    // On at the claim, off by the time the year is to be imported.
    const { supabase, payloads } = books([settingRow('company-1')],
      { current: [SETTING, { ...SETTING, enabled: false, changedAt: '2026-11-26T01:31:00.000Z' }] })
    await sweep(supabase)
    expect(submitSIEJob).not.toHaveBeenCalled()
    // Recorded under the choice it ran for, which the connection no longer shows.
    expect(finalRun(payloads)).toMatchObject({ outcome: 'nothing_new', added: 0, settingChangedAt: SETTING.changedAt })
  })

  it('leaves out of the file what the books received from Fortnox and reversed since, and counts it', async () => {
    const twoVouchers = SIE_2026 + '\n' + ['#VER A 2 20260305 "Faktura 2"', '{', '#TRANS 1930 {} 200.00', '#TRANS 3001 {} -200.00', '}'].join('\n')
    vi.mocked(fetchProviderSieFiles).mockResolvedValue({
      files: [{ fiscalYear: 2026, rawContent: twoVouchers }], failedYears: [], sourceYears: [], omittedYears: [],
    })
    const { supabase, payloads, findCalls } = books([settingRow('company-1')],
      { reversed: [{ source_voucher_series: 'A', source_voucher_number: 1, import_batch_id: 'base-2026' }] })
    await sweep(supabase)
    const raw = vi.mocked(submitSIEJob).mock.calls[0][3]
    expect(raw).not.toContain('Faktura 1')
    expect(raw).toContain('Faktura 2')
    expect(finalRun(payloads)).toMatchObject({ outcome: 'added', skippedReversed: 1 })
    // The year's imports and entries, of this company only.
    expect(findCalls('sie_imports', 'eq')).toEqual(expect.arrayContaining([['company_id', 'company-1'], ['fiscal_period_id', 'p-2026']]))
    expect(findCalls('journal_entries', 'eq')).toEqual(expect.arrayContaining([['company_id', 'company-1'], ['fiscal_period_id', 'p-2026'],
      ['status', 'reversed']]))
  })

  it('reads the reversed vouchers of any size of year without a list of ids in the URL', async () => {
    // A re-run migration reverses the whole year's earlier import.
    const many = Array.from({ length: 1500 }, (_, i) => ({ source_voucher_series: 'A', source_voucher_number: i + 1, import_batch_id: 'base-2026' }))
    const { supabase, payloads, findCalls } = books([settingRow('company-1')], {
      reversed: many,
      // The re-run's import holds them again, all but A1.
      posted: many.slice(1).map((entry) => ({ ...entry, import_batch_id: 'early-2026' })),
    })
    await sweep(supabase)
    expect(findCalls('journal_entries', 'in')).toEqual([])
    expect(findCalls('sie_imports', 'in')).toEqual([])
    expect(finalRun(payloads)).toMatchObject({ skippedReversed: 1 })
  })

  it('counts an append undone before it completed as from Fortnox, and another program\'s import not', async () => {
    const twoVouchers = SIE_2026 + '\n' + ['#VER A 2 20260305 "Faktura 2"', '{', '#TRANS 1930 {} 200.00', '#TRANS 3001 {} -200.00', '}'].join('\n')
    vi.mocked(fetchProviderSieFiles).mockResolvedValue({
      files: [{ fiscalYear: 2026, rawContent: twoVouchers }], failedYears: [], sourceYears: [], omittedYears: [],
    })
    const { supabase } = books([settingRow('company-1')], { reversed: [
      { source_voucher_series: 'A', source_voucher_number: 1, import_batch_id: 'early-2026' },
      { source_voucher_series: 'A', source_voucher_number: 2, import_batch_id: 'other-2026' },
    ] })
    await sweep(supabase)
    const raw = vi.mocked(submitSIEJob).mock.calls[0][3]
    expect(raw).not.toContain('Faktura 1')
    expect(raw).toContain('Faktura 2')
  })

  it('keeps a reversed voucher a posted entry holds again: the append decides it', async () => {
    const { supabase, payloads } = books([settingRow('company-1')], {
      reversed: [{ source_voucher_series: 'A', source_voucher_number: 1, import_batch_id: 'base-2026' }],
      posted: [{ source_voucher_series: 'A', source_voucher_number: 1, import_batch_id: 'early-2026' }],
    })
    await sweep(supabase)
    expect(vi.mocked(submitSIEJob).mock.calls[0][3]).toBe(SIE_2026)
    expect(finalRun(payloads)).toMatchObject({ skippedReversed: 0 })
  })
})

describe('a refused token', () => {
  it('is the failure acted on when another year failed first', async () => {
    vi.mocked(resolveConsent)
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'old' })
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'new' })
    vi.mocked(fetchProviderSieFiles).mockResolvedValueOnce({ files: [], sourceYears: [], omittedYears: [], failedYears: [
      { year: 2025, error: 'empty export', code: 'PROVIDER_SIE_FETCH_FAILED' },
      { year: 2026, error: 'HTTP 401', code: 'PROVIDER_AUTH_EXPIRED' },
    ] })
    const { supabase } = books([settingRow('company-1')])
    await sweep(supabase)
    expect(resolveConsent).toHaveBeenLastCalledWith('company-1', 'consent-1', { rejectedAccessToken: 'old' })
  })

  it('stops the top-up when Fortnox refuses the new token too', async () => {
    vi.mocked(resolveConsent)
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'old' })
      .mockResolvedValueOnce({ consent: { provider: 'fortnox' }, accessToken: 'new' })
    vi.mocked(fetchProviderSieFiles).mockResolvedValue({ files: [], sourceYears: [], omittedYears: [],
      failedYears: [{ year: 2026, error: 'HTTP 401', code: 'PROVIDER_AUTH_EXPIRED' }] })
    const { supabase, payloads } = books([settingRow('company-1')])
    await sweep(supabase)
    expect(fetchProviderSieFiles).toHaveBeenCalledTimes(2)
    expect(finalRun(payloads)).toMatchObject({ outcome: 'stopped', reason: { code: 'PROVIDER_AUTH_EXPIRED' } })
  })
})

describe('a night that failed after it ended', () => {
  it('counts an import the run left going that failed, and stops on the third', async () => {
    vi.mocked(getSIEJob).mockResolvedValue({ id: 'import-old', job_state: 'failed' } as never)
    const { supabase, payloads } = books([settingRow('company-1'),
      runRow('company-1', { outcome: 'running', importId: 'import-old', failures: 2 })])
    await sweep(supabase)
    expect(getSIEJob).toHaveBeenCalledWith(supabase, 'company-1', 'import-old')
    expect(submitSIEJob).not.toHaveBeenCalled()
    const run = finalRun(payloads)
    expect(run).toMatchObject({ outcome: 'stopped', failures: 3, reason: { code: 'FORTNOX_TOPUP_IMPORT_FAILED' } })
    expect(run.reason!.message).toContain('tre misslyckade nätter i rad')
  })

  it('shows a run the platform ended as a failed night, not as one still going, and the third as the stop', async () => {
    const read = (failures: number) => {
      const stored: Record<string, unknown> = { [FORTNOX_TOPUP_KEY]: SETTING, [FORTNOX_TOPUP_RUN_KEY]: runRow('company-1',
        { startedAt: new Date(Date.now() - 30 * 60_000).toISOString(), finishedAt: null, outcome: 'running', failures }).value }
      const settings = { get: vi.fn(async (key: string) => stored[key] ?? null), set: vi.fn(), clear: vi.fn() } as unknown as ExtensionSettings
      return readFortnoxTopup(settings, books([]).supabase, 'company-1')
    }
    expect(await read(0)).toMatchObject({ enabled: true, lastRun: { outcome: 'failed', failures: 1, reason: { code: 'FORTNOX_TOPUP_UNFINISHED' } } })
    expect(await read(2)).toMatchObject({ enabled: false, lastRun: { outcome: 'stopped', failures: 3 } })
  })

  it('carries the count of a night whose import is still going', async () => {
    vi.mocked(getSIEJob).mockImplementation(async (_supabase, _company, id) => (id === 'import-old'
      ? { id, job_state: 'running' } : { id, job_state: 'failed' }) as never)
    vi.mocked(fetchProviderSieFiles).mockRejectedValue(new ProviderCallError('PROVIDER_UPSTREAM_ERROR', 'fortnox', 'HTTP 502'))
    const { supabase, payloads } = books([settingRow('company-1'),
      runRow('company-1', { outcome: 'running', importId: 'import-old', failures: 2 })])
    await sweep(supabase)
    expect(finalRun(payloads)).toMatchObject({ outcome: 'stopped', failures: 3 })
  })
})

describe('resumeFortnoxTopupAfterReconnect', () => {
  const stoppedFor = (code: string) => runRow('company-1', { outcome: 'stopped', failures: 3, reason: { code, message: 'x' } })
  const reconnect = async (rows: Row[], consentId = 'consent-1') => {
    const { supabase, payloads, findCalls } = books(rows)
    await resumeFortnoxTopupAfterReconnect(supabase, 'company-1', consentId)
    return { written: payloads('extension_data', 'update') as Array<{ value: FortnoxTopupSetting }>, asked: findCalls('extension_data', 'eq') }
  }

  it('turns a top-up on again that stopped for the connection now made again, as the same member\'s choice', async () => {
    const run = stoppedFor('PROVIDER_AUTH_EXPIRED')
    const { written, asked } = await reconnect([settingRow('company-1'), run])
    expect(written).toHaveLength(1)
    const { value } = written[0]
    expect(value).toEqual({ ...SETTING, changedAt: expect.any(String) })
    expect(fortnoxTopupView(SETTING, run.value as FortnoxTopupRun)?.enabled).toBe(false)
    expect(fortnoxTopupView(value, run.value as FortnoxTopupRun)).toEqual({ consentId: 'consent-1', enabled: true, lastRun: null })
    // The company's rows, and only over the setting as it was read.
    expect(asked).toEqual(expect.arrayContaining([['company_id', 'company-1'], ['id', 'setting-company-1'], ['updated_at', 'v-setting']]))
  })

  it.each([
    ['it stopped for something else', [settingRow('company-1'), stoppedFor('SIE_IMPORT_APPEND_CONFLICT')], 'consent-1'],
    ['it fetches through another connection', [settingRow('company-1'), stoppedFor('PROVIDER_AUTH_EXPIRED')], 'consent-2'],
    ['it is switched off', [settingRow('company-1', { ...SETTING, enabled: false }), stoppedFor('PROVIDER_AUTH_EXPIRED')], 'consent-1'],
    ['it is on', [settingRow('company-1'), runRow('company-1', {})], 'consent-1'],
    ['it was never turned on', [], 'consent-1'],
  ])('leaves it alone when %s', async (_why, rows, consentId) => {
    expect((await reconnect(rows, consentId)).written).toEqual([])
  })

  it('never fails the reconnect', async () => {
    const failing = createTableMockSupabase({ extension_data: { data: null, error: { message: 'boom' } } })
    await expect(resumeFortnoxTopupAfterReconnect(failing.supabase as unknown as SupabaseClient, 'company-1', 'consent-1')).resolves.toBeUndefined()
  })
})

describe('fortnoxTopupErrorVerdict', () => {
  it.each([
    ['another import of the company still going', new SIEJobDatabaseError('SIE import is unfinished: resume or undo it', 'SIE_IMPORT_UNFINISHED', '55000'), false],
    // Tried again, and the third night stops.
    ['no connection, as resolveConsent words it', { status: 404, message: 'Consent not found' }, false],
    ['a connection that could not be read', dbError({ message: 'canceling statement due to statement timeout', code: '57014' }), false],
    ['a locked year the database refused', new SIEJobDatabaseError('locked', 'SIE_IMPORT_PERIOD_LOCKED', '55000'), true],
    ['a member the database refused', new SIEJobDatabaseError('SIE import requires company write access', 'DB_PERMISSION_DENIED', '42501'), true],
    ['a statement that timed out', new SIEJobDatabaseError('canceling statement due to statement timeout', '57014', '57014'), false],
    ['a dropped connection', new SIEJobDatabaseError('fetch failed', '', undefined), false],
    ['a target the reports do not take', new SIEJobValidationError('Klass 0', 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS', { account_numbers: ['0910'] }), true],
    ['a token Fortnox refused', new ProviderCallError('PROVIDER_AUTH_EXPIRED', 'fortnox', 'refused'), true],
    ['a register Fortnox closed', new ProviderCallError('PROVIDER_RESOURCE_FORBIDDEN', 'fortnox', 'Saknar behörighet'), true],
    ['a year Fortnox no longer has', new FiscalYearSelectionError([2025]), true],
    ['a run out of time', new ExecutionBudgetExceeded('fortnox-topup'), false],
    // One year alone passes the SIE request limit: it will not shrink by the next night.
    ['a year too large for one fetch', new SieRequestLimitError('bytes', 64 * 1024 * 1024), true],
    ['a year whose response passed the byte quota', new ResponseByteLimitExceeded(64 * 1024 * 1024), true],
    ['an error nobody expected', new Error('boom'), false],
  ])('%s: stop %s', (_label, error, stop) => {
    expect(fortnoxTopupErrorVerdict(error).stop).toBe(stop)
  })

  it('names a year too large for one fetch instead of an unexpected error', () => {
    expect(fortnoxTopupErrorVerdict(new SieRequestLimitError('bytes', 1)).reason.code).toBe('FORTNOX_TOPUP_SIE_TOO_LARGE')
  })

  it('names the year Fortnox no longer has', () => {
    expect(fortnoxTopupErrorVerdict(new FiscalYearSelectionError([2025])).reason.message).toContain('2025')
  })

  it('words a database failure nobody expected as such, never as the code it came with', () => {
    expect(fortnoxTopupErrorVerdict(new SIEJobDatabaseError('timeout', '57014', '57014')).reason.code).toBe('FORTNOX_TOPUP_UNEXPECTED')
    expect(fortnoxTopupErrorVerdict(dbError({ message: 'TypeError: fetch failed', code: '' })).reason.code).toBe('FORTNOX_TOPUP_UNEXPECTED')
  })
})

describe('withoutSourceVouchers', () => {
  const file = [
    '#FLAGGA 0', '#PROGRAM "Fortnox" 3.62', '#SIETYP 4', '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 3001 "Sälj"',
    '#VER A 1 20260304 "Faktura {1}"', '{', '#TRANS 1930 {1 "P1"} 100.00', '#TRANS 3001 {} -100.00', '}',
    '#VER "A" "2" 20260305 "Faktura 2"', '{', '#TRANS 1930 {} 200.00', '#TRANS 3001 {} -200.00', '}',
    '#VER B 1 20260306 "Kostnad"', '{', '#TRANS 1930 {} -50.00', '#TRANS 3001 {} 50.00', '}',
  ].join('\r\n') + '\r\n'

  it('leaves out the vouchers named, quoted or not, and keeps the rest of the file as it was', () => {
    const parsed = parseSIEFile(file)
    const result = withoutSourceVouchers(file, parsed, new Set(['A\u00002', 'B\u00001']), '2026')
    expect(result.dropped).toBe(2)
    expect(result.parsed.vouchers.map((v) => `${v.series}${v.number}`)).toEqual(['A1'])
    expect(result.raw).toContain('#KONTO 3001 "Sälj"\r\n#VER A 1 20260304 "Faktura {1}"\r\n')
    expect(result.raw).not.toContain('Faktura 2')
  })

  it('hands the file back untouched when nothing in it is named', () => {
    const parsed = parseSIEFile(file)
    expect(withoutSourceVouchers(file, parsed, new Set(['C\u00009']), '2026')).toEqual({ raw: file, parsed, dropped: 0 })
  })

  it('stops rather than book a voucher it could not leave out', () => {
    // A number field the parser reads as 2 and the line reading does not.
    const odd = file.replace('#VER "A" "2" 20260305', '#VER "A" " 2" 20260305')
    const parsed = parseSIEFile(odd)
    expect(parsed.vouchers.map((v) => `${v.series}${v.number}`)).toEqual(['A1', 'A2', 'B1'])
    expect(() => withoutSourceVouchers(odd, parsed, new Set(['A\u00002']), '2026')).toThrow(/A2/)
  })
})

describe('fortnoxTopupView', () => {
  const run = runRow('company-1', { startedAt: '2026-11-25T01:30:00.000Z', outcome: 'added', added: 2 }).value as FortnoxTopupRun
  it('shows the latest run while the top-up is on', () => {
    expect(fortnoxTopupView(SETTING, run)).toEqual({ consentId: 'consent-1', enabled: true, lastRun: run })
  })
  it('shows no run once it is switched off, and nothing when it was never turned on', () => {
    expect(fortnoxTopupView({ ...SETTING, enabled: false, changedAt: '2026-11-25T12:00:00.000Z' }, run))
      .toEqual({ consentId: 'consent-1', enabled: false, lastRun: null })
    expect(fortnoxTopupView(null, run)).toBeNull()
  })
})
