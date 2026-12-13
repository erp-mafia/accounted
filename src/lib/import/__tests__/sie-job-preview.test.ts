/**
 * previewSIEJob: the dry run of POST /api/v1/.../imports/sie. It refuses with
 * the import's own codes (checkSIEJob, sie_import_admission_refusal) and
 * otherwise answers what the import would read in, without writing anything.
 * The books are a scripted Supabase double.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/vat/filing-record-store', () => ({ listVatFilings: vi.fn(async () => []) }))
vi.mock('@/lib/company/entity-type', async (load) => ({
  ...(await load<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: vi.fn(async () => 'aktiebolag'),
}))
vi.mock('../sie-continuity', async (load) => ({
  ...(await load<typeof import('../sie-continuity')>()),
  appendOpeningBalanceDifferences: vi.fn(async () => []),
  diagnoseOpeningBalanceContinuity: vi.fn(async () => null),
  continuityWarnings: vi.fn(() => ['Ingående balans skiljer sig']),
}))

import { diagnoseOpeningBalanceContinuity } from '../sie-continuity'
import { previewSIEJob } from '../sie-job-preview'
import { sieAdmissionRefusalError, type SIEJobOptions } from '../sie-jobs'
import type { SIEPreparedEntry } from '../sie-job-contract'
import type { SIEAppendVerdict } from '../sie-append'
import type { AccountMapping } from '../types'

const ACCOUNTS = ['1930', '3001', '2081', '2099']
const mappings: AccountMapping[] = ACCOUNTS.map((number) => ({
  sourceAccount: number, targetAccount: number, sourceName: 'Konto', targetName: 'Konto',
  confidence: 1, matchType: 'exact', isOverride: false,
}))
const OPTIONS: SIEJobOptions = {
  filename: 'kassa.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true,
}
const APPEND: SIEJobOptions = { ...OPTIONS, onExistingPeriod: 'append' }

const HEAD = ['#FLAGGA 0', '#PROGRAM "Kassasystemet" "3.0"', '#SIETYP 4', '#FNAMN "Exempelbolaget AB"', '#ORGNR 556677-8899',
  '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"']
const ver = (number: string, date: string, amount: string) =>
  [`#VER A ${number} ${date} "Dagskassa ${number}"`, '{', `#TRANS 1930 {} ${amount}`, `#TRANS 3001 {} -${amount}`, '}']
const FILE = [...HEAD, ...ver('1', '20260304', '100.00'), ...ver('2', '20260305', '200.50')].join('\n')

const OPEN_YEAR = {
  id: 'period-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false,
  locked_at: null, closed_externally: null, closing_entry_id: null,
}

interface Books {
  period?: Record<string, unknown> | null
  orgNumber?: string
  /** What sie_import_admission_refusal answers. */
  admission?: Record<string, unknown> | null
  verdicts?: Record<string, SIEAppendVerdict>
  /** The year already holds an import of this very file. */
  sameFile?: boolean
  lockedThrough?: string
}

function books(config: Books = {}) {
  const period = config.period === undefined ? OPEN_YEAR : config.period
  const mock = createTableMockSupabase({
    companies: { data: { org_number: config.orgNumber ?? '5566778899', entity_type: 'aktiebolag' } },
    fiscal_periods: (calls) => calls.some((c) => c.method === 'single' || c.method === 'maybeSingle')
      ? { data: calls.some((c) => c.method === 'gt') ? null : period }
      : { data: [] },
    sie_imports: (calls) => calls.some((c) => c.method === 'eq' && c.args[0] === 'file_hash')
      ? { data: config.sameFile ? [{ id: 'same-file' }] : [] }
      : { data: { id: 'base-import' } },
    chart_of_accounts: { data: ACCOUNTS.map((n) => ({ id: `acc-${n}`, account_number: n })) },
    voucher_sequences: { data: [{ voucher_series: 'A' }] },
    company_settings: { data: { bookkeeping_locked_through: config.lockedThrough ?? null } },
    'rpc:sie_import_admission_refusal': { data: config.admission ?? null },
    'rpc:sie_append_plan': () => {
      const args = mock.findCalls('rpc:sie_append_plan', 'rpc').at(-1)![0] as { p_entries: SIEPreparedEntry[] }
      return {
        data: args.p_entries.map((entry) => {
          const verdict = config.verdicts?.[entry.sourceId] ?? 'new'
          return {
            sourceOrdinal: entry.sourceOrdinal, verdict,
            entryId: verdict === 'new' ? null : `entry-${entry.sourceId}`,
            voucher: verdict === 'new' ? null : entry.sourceId,
          }
        }),
      }
    },
  })
  const client = mock.supabase as unknown as SupabaseClient
  const preview = (options: SIEJobOptions = OPTIONS, content = FILE) =>
    previewSIEJob(client, 'company-1', content, mappings, options)
  return { ...mock, client, preview }
}

const UNFINISHED = { reason: 'unfinished_import', import_id: 'imp-1' }
const WRITES = ['insert', 'update', 'upsert', 'delete']

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
})
afterEach(() => vi.unstubAllEnvs())

describe('previewSIEJob: an import', () => {
  it('answers what the file would read in and writes nothing', async () => {
    const { preview, calls, client } = books()

    expect(await preview()).toEqual({
      mode: 'import',
      file: {
        filename: 'kassa.se',
        company_name: 'Exempelbolaget AB',
        org_number: '556677-8899',
        sie_type: 4,
        source_program: 'Kassasystemet',
        fiscal_year: { start: '2026-01-01', end: '2026-12-31' },
        account_count: 2,
        voucher_count: 2,
        transaction_line_count: 4,
        opening_balance_total: 0,
      },
      fiscal_period_id: 'period-2026',
      org_number_match: true,
      validation: { valid: true, errors: [], warnings: expect.any(Array) },
      append: null,
    })
    expect(calls.filter((c) => WRITES.includes(c.method))).toEqual([])
    expect(calls.filter((c) => c.method === 'rpc').map((c) => c.table)).toEqual(['rpc:sie_import_admission_refusal'])
    // The double has no storage: archiving the file would throw.
    expect('storage' in client).toBe(false)
  })

  it('asks the admission rule with the import\'s own options', async () => {
    const { preview, findCall } = books()
    await preview({ ...OPTIONS, importOpeningBalances: false })
    expect(findCall('rpc:sie_import_admission_refusal', 'rpc')![0]).toMatchObject({
      p_company_id: 'company-1', p_period_id: 'period-2026', p_import_opening_balances: false,
    })
  })

  it('names no fiscal year when the import would create it', async () => {
    expect((await books({ period: null }).preview()).fiscal_period_id).toBeNull()
  })

  it('does not compare a file without #ORGNR', async () => {
    const preview = await books().preview(OPTIONS, FILE.replace('#ORGNR 556677-8899\n', ''))
    expect(preview.org_number_match).toBeNull()
  })

  it('says that a confirmed file is another organisation\'s', async () => {
    const preview = await books({ orgNumber: '5599887766' }).preview({ ...OPTIONS, confirmOrgNumberMismatch: true })
    expect(preview.org_number_match).toBe(false)
  })

  it('warns when the file opens on other balances than last year closed on', async () => {
    expect((await books().preview()).validation.warnings).not.toContain('Ingående balans skiljer sig')
    vi.mocked(diagnoseOpeningBalanceContinuity).mockResolvedValueOnce({} as never)
    expect((await books().preview()).validation.warnings).toContain('Ingående balans skiljer sig')
  })
})

describe('previewSIEJob: the company lock date', () => {
  const behindLock = expect.stringContaining('låst t.o.m. 2026-03-31')

  it('warns that an import with a voucher behind it cannot be completed', async () => {
    expect((await books({ lockedThrough: '2026-03-31' }).preview()).validation.warnings).toContainEqual(behindLock)
  })

  it('says nothing about one before the file\'s first voucher, or without its vouchers', async () => {
    expect((await books({ lockedThrough: '2026-03-03' }).preview()).validation.warnings.join()).not.toContain('låst')
    const { warnings } = (await books({ lockedThrough: '2026-03-31' }).preview({ ...OPTIONS, importTransactions: false })).validation
    expect(warnings).not.toContainEqual(behindLock)
  })

  it('refuses an append behind it, as its plan does', async () => {
    await expect(books({ lockedThrough: '2026-03-31' }).preview(APPEND)).rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_LOCKED' })
  })
})

describe('previewSIEJob: the import\'s own refusals', () => {
  it.each([
    ['another organisation\'s file', { orgNumber: '5599887766' }, 'SIE_IMPORT_ORG_NUMBER_MISMATCH'],
    ['a year that is already imported', { admission: { reason: 'existing_import', import_id: 'imp-1' } }, 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED'],
    ['an opening balance booked by hand', {
      admission: { reason: 'opening_balance', entry_id: 'e', voucher: 'A1', entry_date: '2026-01-01', message: 'Året har redan en ingående balans.' },
    }, 'SIE_IMPORT_PERIOD_HAS_OPENING_BALANCE'],
  ] as Array<[string, Books, string]>)('refuses %s', async (_what, config, code) => {
    await expect(books(config).preview()).rejects.toMatchObject({ code })
  })

  it('refuses while another import is not finished', async () => {
    await expect(books({ admission: UNFINISHED }).preview())
      .rejects.toMatchObject({ code: 'SIE_IMPORT_UNFINISHED' })
  })

  it('refuses a year that is closed or locked', async () => {
    await expect(books({ period: { ...OPEN_YEAR, locked_at: '2026-06-30T00:00:00Z' } }).preview())
      .rejects.toThrow('är låst')
  })

  it('refuses a missing year when it may not create it', async () => {
    await expect(books({ period: null }).preview({ ...OPTIONS, createFiscalPeriod: false }))
      .rejects.toThrow('Inget matchande räkenskapsår')
  })

  it('refuses a file with an account that is not mapped', async () => {
    await expect(books().preview(OPTIONS, FILE.replaceAll('#TRANS 3001', '#TRANS 3999')))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_UNMAPPED_ACCOUNTS' })
  })
})

describe('previewSIEJob: an append', () => {
  it('answers what the year already holds and what would be added', async () => {
    const preview = await books({ verdicts: { A1: 'present' } }).preview(APPEND)
    expect(preview).toMatchObject({ mode: 'append', fiscal_period_id: 'period-2026' })
    expect(preview.append).toEqual({
      base_import_id: 'base-import',
      counts: { total: 2, already_booked: 1, possible_duplicates: 0, to_add: 1 },
      vouchers: [{
        source_voucher: 'A2', date: '2026-03-05', description: 'Dagskassa 2', amount: 200.5, series: 'A',
        verdict: 'new', would_add: true, matched_voucher: null,
      }],
      vouchers_truncated: false,
      series: [{ source: 'A', target: 'A', exists: true, vouchers: 1 }],
    })
    // An append refuses another opening balance instead of warning about it.
    expect(diagnoseOpeningBalanceContinuity).not.toHaveBeenCalled()
  })

  it('adds a possible duplicate only when asked to', async () => {
    const config: Books = { verdicts: { A2: 'possible_duplicate' } }
    const skipped = await books(config).preview(APPEND)
    expect(skipped.append!.counts).toEqual({ total: 2, already_booked: 0, possible_duplicates: 1, to_add: 1 })
    expect(skipped.append!.vouchers.map((v) => [v.source_voucher, v.would_add, v.matched_voucher]))
      .toEqual([['A1', true, null], ['A2', false, 'A2']])

    const included = await books(config).preview({ ...APPEND, includePossibleDuplicates: true })
    expect(included.append!.counts.to_add).toBe(2)
    expect(included.append!.vouchers.every((v) => v.would_add)).toBe(true)
  })

  it.each([
    ['a changed voucher', { A1: 'conflict' }, 'SIE_IMPORT_APPEND_CONFLICT'],
    ['nothing new', { A1: 'present', A2: 'present' }, 'SIE_IMPORT_APPEND_NOTHING_NEW'],
  ] as Array<[string, Record<string, SIEAppendVerdict>, string]>)('refuses %s', async (_what, verdicts, code) => {
    await expect(books({ verdicts }).preview(APPEND)).rejects.toMatchObject({ code })
  })

  it('goes into a year that holds an import, which refuses a plain import', async () => {
    const admission = { reason: 'existing_import', import_id: 'base-import' }
    expect((await books({ admission }).preview(APPEND)).mode).toBe('append')
    await expect(books({ admission }).preview()).rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED' })
  })

  // start_sie_append_job never books one file twice, whatever the plan finds new in it.
  it('refuses a file that already has an import in the year', async () => {
    const { preview, findCalls } = books({ sameFile: true, verdicts: { A2: 'possible_duplicate' } })
    await expect(preview({ ...APPEND, includePossibleDuplicates: true }))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED' })
    expect(findCalls('sie_imports', 'not')).toEqual([['job_state', 'in', '(undone,failed)']])
    expect(findCalls('sie_imports', 'eq')).toContainEqual(['fiscal_period_id', 'period-2026'])
  })

  it('waits for an import that is not finished', async () => {
    await expect(books({ admission: UNFINISHED }).preview(APPEND))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_UNFINISHED' })
  })
})

describe('sieAdmissionRefusalError', () => {
  it('keeps the rule\'s own sentence for an opening balance', () => {
    expect(sieAdmissionRefusalError({
      reason: 'opening_balance', entryId: 'e', voucher: 'A1', entryDate: '2026-01-01', message: 'Året har redan en ingående balans.',
    })).toMatchObject({
      code: 'SIE_IMPORT_PERIOD_HAS_OPENING_BALANCE',
      message: expect.stringContaining('Året har redan en ingående balans.'),
    })
  })
})
