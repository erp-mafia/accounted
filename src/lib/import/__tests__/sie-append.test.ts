/**
 * The append planner (issue #108): one verdict per file voucher, read from
 * the books (sie_append_plan, its rule pinned in tests/pg/sie-append-import),
 * and what the planner makes of it: what is added, what refuses the whole
 * append, what only warns. The books are a scripted Supabase double.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/vat/filing-record-store', () => ({ listVatFilings: vi.fn() }))
vi.mock('@/lib/company/entity-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: vi.fn(async () => 'aktiebolag'),
}))
vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn(async () => ({ rows: [] })) }))
vi.mock('../sie-continuity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-continuity')>()),
  appendOpeningBalanceDifferences: vi.fn(async () => []),
}))

import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { listVatFilings } from '@/lib/vat/filing-record-store'
import { appendOpeningBalanceDifferences } from '../sie-continuity'
import { parseSIEFile } from '../sie-parser'
import {
  appendConflictRefusal, appendVoucherImbalance, invalidSkippedVouchers, planSIEAppend,
  selectSIEAppendEntries, type SIEAppendVerdict, type SIEAppendVerdictRow,
} from '../sie-append'
import type { SIEPreparedEntry } from '../sie-job-contract'
import { appendJobOptions } from '../sie-jobs'
import { prepareSIEVouchers } from '../sie-import'
import { isYearEndAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import type { AccountMapping } from '../types'

const ACCOUNTS = ['1930', '3001', '6110', '2890', '8999', '2099', '3740']
const mappings: AccountMapping[] = ACCOUNTS.map((number) => ({
  sourceAccount: number, targetAccount: number, sourceName: 'Konto', targetName: 'Konto',
  confidence: 1, matchType: 'exact', isOverride: false,
}))

function ver(series: string, number: string, date: string, text: string, lines: Array<[string, string]>): string[] {
  return [`#VER ${series} ${number} ${date} "${text}"`, '{', ...lines.map(([account, amount]) => `#TRANS ${account} {} ${amount}`), '}']
}

function sie(...vouchers: string[][]): string {
  return ['#FLAGGA 0', '#PROGRAM "Fortnox" "3.0"', '#SIETYP 4', '#RAR 0 20260101 20261231', ...vouchers.flat()].join('\n')
}

const A1 = ver('A', '1', '20260304', 'Faktura 1', [['1930', '100.00'], ['3001', '-100.00']])
const A2 = ver('A', '2', '20260305', 'Faktura 2', [['1930', '200.00'], ['3001', '-200.00']])
const CARD = ver('""', '""', '20260306', 'Kortköp', [['6110', '50.00'], ['2890', '-50.00']])
const K1 = ver('K', '1', '20260307', 'Kort', [['6110', '30.00'], ['2890', '-30.00']])

/** A completed import of the year: its sealed mappings, and the accounts its verifikat use. */
interface YearImport {
  mappings: AccountMapping[]
  /** The class 9 accounts (every one it maps, unless named), as the job seals them. */
  uses?: string[]
  /** The archived file of an import from before the job sealed them. */
  file?: string
  unreadable?: boolean
  /** Targets other accounts moved. */
  alsoMoved?: string[]
}

interface Books {
  period?: Record<string, unknown> | null
  base?: string | null
  /** The year's own import first, then its appends. */
  imports?: YearImport[]
  /** The year holds an import from before import jobs (job_state NULL). */
  legacyImport?: boolean
  verdicts?: Record<string, SIEAppendVerdict>
  series?: string[]
  lockedThrough?: string | null
  nextYear?: Record<string, unknown> | null
}

const OPEN_YEAR = { id: 'period-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false,
  locked_at: null, closed_externally: null, closing_entry_id: null }

let planRequests: Array<Record<string, unknown>> = []
/** The imports whose sealed mappings were read. */
let mappingsRead: unknown[] = []

/** The books, answered per table; sie_append_plan answers by sourceId. */
function books(config: Books = {}): SupabaseClient {
  const imports = (config.imports ?? []).map(({ mappings: rows, uses, file, unreadable, alsoMoved = [] }, i) => {
    const class9 = rows.filter((m) => m.sourceAccount.startsWith('9') && (uses ?? [m.sourceAccount]).includes(m.sourceAccount))
    const hash = createHash('sha256').update(file ?? '').digest('hex')
    return { id: `import-${i}`, company_id: 'company-1', file_hash: hash, file_storage_path: `company-1/sie-jobs/${hash}.se`, file: unreadable ? undefined : file, rows,
      class9: file === undefined ? Object.fromEntries(class9.map((m) => [m.sourceAccount, 0])) : null,
      movements: [...class9.map((m) => m.targetAccount), ...alsoMoved].map((account) => [account, 0]) }
  })
  const mock = createTableMockSupabase({
    fiscal_periods: (calls) => calls.some((c) => c.method === 'gt')
      ? { data: config.nextYear ?? null }
      : { data: config.period === undefined ? OPEN_YEAR : config.period },
    // The legacy reading goes through whereSieImportInPlace (its `or`).
    sie_imports: (calls) => {
      if (calls.some((c) => c.method === 'or')) return { data: config.legacyImport ? [{ id: 'legacy-import' }] : [] }
      const columns = String(calls.find((c) => c.method === 'select')?.args[0])
      if (columns.includes('class9:')) return { data: imports }
      if (columns.startsWith('mappings:')) {
        const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
        mappingsRead.push(id)
        return { data: { mappings: imports.find((row) => row.id === id)?.rows ?? null } }
      }
      return { data: config.base === null ? null : { id: config.base ?? 'base-import' } }
    },
    chart_of_accounts: { data: ACCOUNTS.map((n) => ({ id: `acc-${n}`, account_number: n })) },
    voucher_sequences: { data: (config.series ?? ['A']).map((s) => ({ voucher_series: s })) },
    company_settings: { data: { bookkeeping_locked_through: config.lockedThrough ?? null } },
    'rpc:sie_append_plan': () => {
      const args = mock.findCalls('rpc:sie_append_plan', 'rpc').at(-1)![0] as Record<string, unknown>
      planRequests.push(args)
      return {
        data: (args.p_entries as SIEPreparedEntry[]).map((entry) => {
          const verdict = config.verdicts?.[entry.sourceId] ?? 'new'
          return { sourceOrdinal: entry.sourceOrdinal, verdict, entryId: verdict === 'new' ? null : `entry-${entry.sourceId}`,
            voucher: verdict === 'new' ? null : entry.sourceId }
        }),
      }
    },
  })
  const storage = { from: () => ({ download: async (path: string) => {
    const content = imports.find((row) => row.file !== undefined && row.file_storage_path === path)?.file
    return content === undefined ? { data: null, error: { message: 'Object not found' } } : { data: new Blob([content]), error: null }
  } }) }
  return { ...mock.supabase, storage } as unknown as SupabaseClient
}

beforeEach(() => {
  vi.clearAllMocks()
  planRequests = []
  mappingsRead = []
  vi.mocked(listVatFilings).mockResolvedValue([])
})

describe('planSIEAppend', () => {
  it('adds only what the books do not hold, and reads source numbers within the file\'s program', async () => {
    const plan = await planSIEAppend(books({ verdicts: { A1: 'present' } }), 'company-1', parseSIEFile(sie(A1, A2)), mappings)
    expect(plan.refusal).toBeNull()
    expect(plan).toMatchObject({ fiscalPeriodId: 'period-2026', baseImportId: 'base-import' })
    expect(plan.counts).toEqual({ total: 2, present: 1, conflicts: 0, possibleDuplicates: 0, new: 1, toAdd: 1 })
    expect(plan.vouchers.map((v) => [v.sourceId, v.verdict, v.amount])).toEqual([['A2', 'new', 200]])
    expect(planRequests[0]).toMatchObject({ p_company_id: 'company-1', p_period_id: 'period-2026', p_source_program: 'Fortnox' })
  })

  it('asks the books with the numbers a voucher holds, and adds it without them (crm#1599)', async () => {
    // A2 cancelled in the source: every row struck, nothing to book.
    const cancelled = ['#VER A 2 20260305 "Makulerad"', '{', '#BTRANS 1930 {} 200.00', '#BTRANS 3001 {} -200.00', '}']
    const A3 = ver('A', '3', '20260306', 'Faktura 3', [['1930', '300.00'], ['3001', '-300.00']])
    const plan = await planSIEAppend(books({ verdicts: { A1: 'present' } }), 'company-1', parseSIEFile(sie(A1, cancelled, A3)), mappings)
    expect(plan.refusal).toBeNull()
    // The plan sees the hold: sie_append_plan matches a voucher whose stored
    // hash kept numberGap (written before the writer left it out) as well.
    const sent = planRequests.flatMap((r) => r.p_entries as SIEPreparedEntry[])
    expect(sent.map((e) => [e.sourceId, e.numberGap?.count ?? 0])).toEqual([['A1', 0], ['A3', 1]])
    expect(plan.counts).toMatchObject({ new: 1, toAdd: 1 })
  })

  it('skips a possible duplicate by default and books it when the user includes it', async () => {
    const parsed = () => parseSIEFile(sie(A1, CARD))
    const config = { verdicts: { A1: 'present', '#2': 'possible_duplicate' } as Record<string, SIEAppendVerdict> }
    const skipped = await planSIEAppend(books(config), 'company-1', parsed(), mappings)
    expect(skipped.refusal?.code).toBe('SIE_IMPORT_APPEND_NOTHING_NEW')
    expect(skipped.refusal?.message).toContain('1 ser ut som dubbletter')
    const included = await planSIEAppend(books(config), 'company-1', parsed(), mappings, { includePossibleDuplicates: true })
    expect(included.refusal).toBeNull()
    expect(included.counts).toMatchObject({ possibleDuplicates: 1, toAdd: 1 })
  })

  it('refuses the whole append when a booked voucher changed, naming it', async () => {
    const plan = await planSIEAppend(books({ verdicts: { A1: 'conflict' } }), 'company-1', parseSIEFile(sie(A1, A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_CONFLICT')
    expect(plan.refusal?.message).toContain('A1')
    expect(plan.refusal?.details).toEqual({ conflicts: [{ sourceId: 'A1', voucher: 'A1' }] })
  })

  it('refuses a file whose #IB differs from what the year opens on', async () => {
    vi.mocked(appendOpeningBalanceDifferences).mockResolvedValueOnce([{ account: '1930', file: 500, books: 400, difference: -100 }])
    const withIb = sie(A2).replace('#RAR 0 20260101 20261231', '#RAR 0 20260101 20261231\n#IB 0 1930 500.00\n#IB 0 2099 -500.00')
    const plan = await planSIEAppend(books(), 'company-1', parseSIEFile(withIb), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    expect(plan.refusal?.message).toContain('1930 (filen 500, bokfört 400)')
  })

  describe('a new year the source system created while the old one is still booked', () => {
    // The #IB is the balance of the day the year was created; the #UB -1 is
    // the old year as booked since. Its result is not on 2099 yet.
    const file = (previousBank: string | null, ...vouchers: string[][]) => parseSIEFile(sie(...vouchers)
      .replace('#RAR 0 20260101 20261231', ['#RAR 0 20260101 20261231', '#RAR -1 20250101 20251231', '#IB 0 1930 500.00',
        ...(previousBank ? [`#UB -1 1930 ${previousBank}`] : [])].join('\n')))
    const booksOpenOn = (amount: number) => vi.mocked(appendOpeningBalanceDifferences).mockResolvedValueOnce([
      ...(amount === 500 ? [] : [{ account: '1930', file: 500, books: amount, difference: amount - 500 }]),
      { account: '2099', file: 0, books: -amount, difference: -amount }])

    it('has nothing to add from a year without vouchers, whatever its #IB', async () => {
      const plan = await planSIEAppend(books(), 'company-1', file(null), mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_NOTHING_NEW')
      expect(appendOpeningBalanceDifferences).not.toHaveBeenCalled()
    })

    it('adds its vouchers when the books open on the file\'s own #UB -1, and names the difference', async () => {
      booksOpenOn(400)
      const plan = await planSIEAppend(books(), 'company-1', file('400.00', A2), mappings)
      expect(plan.refusal).toBeNull()
      expect(plan.counts.toAdd).toBe(1)
      expect(plan.warnings).toEqual([expect.stringContaining('på 2 konton: 1930 (filen 500, bokfört 400), 2099 (filen 0, bokfört -400)')])
      expect(plan.warnings[0]).toContain('ändrades för hand')
    })

    it('adds its vouchers when only the old year\'s result differs, on 2099', async () => {
      booksOpenOn(500)
      const plan = await planSIEAppend(books(), 'company-1', file('500.00', A2), mappings)
      expect(plan.refusal).toBeNull()
      expect(plan.counts.toAdd).toBe(1)
      expect(plan.warnings[0]).toContain('på 1 konto: 2099')
      expect(plan.warnings[0]).not.toContain('ändrades för hand')
    })

    it.each([
      ['differs from the #UB -1 too: one side holds a voucher the other does not', '450.00'],
      ['has no #UB -1 to be judged by', null],
    ])('refuses its vouchers when the books\' opening balance %s', async (_case, previousBank) => {
      booksOpenOn(400)
      const plan = await planSIEAppend(books(), 'company-1', file(previousBank, A2), mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    })

    // A cost the owner paid is booked on an equity account and a result
    // account only: the bank agrees, 2018 does not.
    it('refuses when only an equity account and the result differ', async () => {
      vi.mocked(appendOpeningBalanceDifferences).mockResolvedValueOnce([
        { account: '1930', file: 500, books: 400, difference: -100 },
        { account: '2018', file: 0, books: -30, difference: -30 },
        { account: '2099', file: 0, books: -370, difference: -370 }])
      const plan = await planSIEAppend(books(), 'company-1', file('400.00', A2), mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    })
  })

  it('is strict about balance: a voucher 0.50 off refuses, where the import books 3740 öresutjämning', async () => {
    const off = ver('A', '3', '20260308', 'Avrundad', [['1930', '100.50'], ['3001', '-100.00']])
    const plan = await planSIEAppend(books(), 'company-1', parseSIEFile(sie(off)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_INVALID_VOUCHERS')
    expect(plan.refusal?.message).toContain('A3')
  })

  it('refuses an unmapped account in a new voucher', async () => {
    const plan = await planSIEAppend(books(), 'company-1', parseSIEFile(sie(A2)),
      mappings.filter((m) => m.sourceAccount !== '3001'))
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_INVALID_VOUCHERS')
    expect(plan.refusal?.message).toContain('konton utan koppling: A2')
  })

  describe('a new voucher on an unmapped account that moves no balance', () => {
    const system = (number: string, ...rows: Array<[string, string]>) => ver('A', number, '20260309', 'System', rows)
    const plan = (...vouchers: string[][]) => planSIEAppend(books(), 'company-1', parseSIEFile(sie(...vouchers)), mappings)

    it('is left out and named, and the others are added', async () => {
      const one = await plan(A2, system('3', ['0099', '50.00'], ['0099', '-50.00']))
      expect(one.refusal).toBeNull()
      expect(one.counts.toAdd).toBe(1)
      expect(one.vouchers.map((v) => v.sourceId)).toEqual(['A2'])
      expect(one.warnings).toEqual(['Verifikation A3 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.'])
      const two = await plan(A2, system('3', ['0099', '50.00'], ['0099', '-50.00']), system('4', ['0099', '0.00']))
      expect(two.warnings).toEqual(['2 verifikationer bokförs inte: A3, A4. De är på konton utan målkonto och ändrar inga saldon.'])
    })

    it('is nothing new on its own', async () => {
      expect((await plan(system('3', ['0099', '50.00'], ['0099', '-50.00']))).refusal?.code).toBe('SIE_IMPORT_APPEND_NOTHING_NEW')
    })

    it('refuses when the books hold its number: booked with amounts, and changed since', async () => {
      const file = parseSIEFile(sie(A2, system('3', ['0099', '50.00'], ['0099', '-50.00'])))
      const { refusal, counts } = await planSIEAppend(books({ verdicts: { A3: 'conflict' } }), 'company-1', file, mappings)
      expect(refusal?.code).toBe('SIE_IMPORT_APPEND_CONFLICT')
      expect(refusal?.message).toContain('A3')
      expect(counts.conflicts).toBe(1)
      const asked = planRequests.flatMap((r) => r.p_entries as SIEPreparedEntry[]).find((e) => e.sourceId === 'A3')
      expect(asked).toMatchObject({ sourceSeries: 'A', sourceNumber: 3, lines: [] })
    })

    it('still refuses when a mapped account on it moves', async () => {
      const { refusal } = await plan(A2, system('3', ['0099', '50.00'], ['0099', '-50.00'], ['1930', '10.00'], ['3001', '-10.00']))
      expect(refusal?.code).toBe('SIE_IMPORT_APPEND_INVALID_VOUCHERS')
      expect(refusal?.message).toContain('konton utan koppling: A3')
    })
  })

  it('refuses a closed or locked year with the import\'s own sentence', async () => {
    const plan = await planSIEAppend(books({ period: { ...OPEN_YEAR, locked_at: '2026-06-30T00:00:00Z' } }), 'company-1',
      parseSIEFile(sie(A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_PERIOD_LOCKED')
    expect(plan.refusal?.message).toContain('är låst')
    expect(planRequests).toHaveLength(0)
  })

  it('refuses a new voucher behind the company lock date', async () => {
    const plan = await planSIEAppend(books({ lockedThrough: '2026-03-31' }), 'company-1', parseSIEFile(sie(A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_PERIOD_LOCKED')
    expect(plan.refusal?.message).toContain('låst t.o.m. 2026-03-31')
  })

  it('refuses a year without an import to add to', async () => {
    const plan = await planSIEAppend(books({ base: null }), 'company-1', parseSIEFile(sie(A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_NO_BASE')
    expect(plan.refusal?.message).toContain('Importera filen som en vanlig import')
    expect(planRequests).toHaveLength(0)
  })

  it('names the way out when the year\'s import is from before import jobs (crm#1816)', async () => {
    const supabase = books({ base: null, legacyImport: true })
    const plan = await planSIEAppend(supabase, 'company-1', parseSIEFile(sie(A2)), mappings)
    // Still a refusal: a legacy import is never an append base.
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_NO_BASE')
    expect(plan.baseImportId).toBeNull()
    expect(plan.refusal?.details).toEqual({ fiscal_period_id: 'period-2026', reason: 'legacy_import' })
    expect(plan.refusal?.message).toContain('Bokföring > Ny verifikation')
    expect(plan.refusal?.message).not.toContain('vanlig import')
    expect(planRequests).toHaveLength(0)
  })

  it('maps a series the year lacks and lists the year\'s own', async () => {
    const plan = await planSIEAppend(books({ series: ['A', 'B'] }), 'company-1', parseSIEFile(sie(A2, K1)), mappings,
      { seriesMap: { K: 'A' } })
    expect(plan.series).toEqual([
      { source: 'A', target: 'A', exists: true, vouchers: 1 },
      { source: 'K', target: 'A', exists: false, vouchers: 1 },
    ])
    expect(plan.yearSeries).toEqual(['A', 'B'])
    expect(plan.vouchers.find((v) => v.sourceId === 'K1')?.series).toBe('A')
  })

  it('warns about a filed VAT period and about year-end vouchers while next year has a posted IB', async () => {
    vi.mocked(listVatFilings).mockResolvedValue([{ tax_period: '2026-03', period_start: '2026-03-01', period_end: '2026-03-31' }] as never)
    const closing = ver('A', '9', '20261231', 'Årets resultat', [['8999', '100.00'], ['2099', '-100.00']])
    const plan = await planSIEAppend(books({ nextYear: { id: 'p-2027', name: '2027', opening_balance_entry_id: 'ib-2027' } }),
      'company-1', parseSIEFile(sie(A2, closing)), mappings)
    expect(plan.refusal).toBeNull()
    expect(plan.vouchers.map((v) => [v.sourceId, v.yearEnd])).toEqual([['A2', false], ['A9', true]])
    expect(plan.warnings).toHaveLength(2)
    expect(plan.warnings[0]).toContain('Momsdeklarationen för 2026-03 är redan inlämnad')
    expect(plan.warnings[1]).toContain('Räkenskapsåret 2027 har redan en bokförd ingående balans')
  })
})

describe('selectSIEAppendEntries', () => {
  const entry = (sourceOrdinal: number, sourceId: string, series = 'A') =>
    ({ sourceOrdinal, sourceId, series, lines: [] }) as unknown as SIEPreparedEntry
  const row = (sourceOrdinal: number, verdict: SIEAppendVerdict): SIEAppendVerdictRow =>
    ({ sourceOrdinal, verdict, entryId: null, voucher: verdict === 'new' ? null : `A${sourceOrdinal}` })
  const balanced = { lines: [{ account: '1930', amount: 10 }, { account: '3001', amount: -10 }] }
  const map = new Map([['1930', '1930'], ['3001', '3001']])

  it('applies each verdict and the series map', () => {
    const verdicts = new Map([[0, row(0, 'present')], [1, row(1, 'conflict')], [2, row(2, 'possible_duplicate')], [3, row(3, 'new')]])
    const result = selectSIEAppendEntries([entry(0, 'A1'), entry(1, 'A2'), entry(2, 'B#3'), entry(3, 'K4', 'K')], verdicts,
      () => balanced as never, map, { seriesMap: { K: 'A' } })
    expect(result.present).toBe(1)
    expect(result.conflicts).toEqual([{ sourceId: 'A2', voucher: 'A1' }])
    expect(result.possibleDuplicatesSkipped).toBe(1)
    expect(result.entries.map((e) => [e.sourceId, e.series])).toEqual([['K4', 'A']])
  })

  it('writes an appended voucher without numberGap: an append holds no numbers (crm#1599)', () => {
    const held = { ...entry(51, 'A51'), numberGap: { count: 1, explanation: 'SIE-import: A50 bokfördes inte.' } }
    const result = selectSIEAppendEntries([held], new Map([[51, row(51, 'new')]]), () => balanced as never, map, {})
    expect(result.entries.map((e) => e.sourceId)).toEqual(['A51'])
    expect(result.entries[0]).not.toHaveProperty('numberGap')
  })

  it('throws when the books gave no verdict for an entry', () => {
    expect(() => selectSIEAppendEntries([entry(0, 'A1')], new Map(), () => balanced as never, map, {})).toThrow(/no verdict/)
  })
})

// crm#1751: an append booked a voucher the file gives no series in B, whatever
// series the caller chose. It follows the first import's rule now: the file's
// own series are kept, voucherSeries (B without one) fills a missing one, and
// the series map moves a series after that.
describe('the series of an append (crm#1751)', () => {
  // The file's own series A and K, and a card voucher without a series ("#2").
  const file = () => parseSIEFile(sie(A2, CARD, K1))
  const booked = (plan: Awaited<ReturnType<typeof planSIEAppend>>) => plan.vouchers.map((v) => [v.sourceId, v.series])
  const base = { filename: 'append.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }

  it('keeps the file\'s series and books a voucher without one in voucherSeries', async () => {
    const plan = await planSIEAppend(books(), 'company-1', file(), mappings, { voucherSeries: 'N' })
    expect(plan.refusal).toBeNull()
    expect(booked(plan)).toEqual([['A2', 'A'], ['#2', 'N'], ['K1', 'K']])
    expect(plan.series.map((s) => [s.source, s.target])).toEqual([['A', 'A'], ['K', 'K'], ['N', 'N']])
  })

  it('books a voucher without a series in B when no series is chosen', async () => {
    const plan = await planSIEAppend(books(), 'company-1', file(), mappings)
    expect(booked(plan)).toEqual([['A2', 'A'], ['#2', 'B'], ['K1', 'K']])
  })

  it('moves a mapped series; a series the map leaves out keeps its letter, a voucher without one its fallback', async () => {
    const plan = await planSIEAppend(books({ series: ['A', 'N'] }), 'company-1', file(), mappings,
      { voucherSeries: 'N', seriesMap: { K: 'A' } })
    expect(booked(plan)).toEqual([['A2', 'A'], ['#2', 'N'], ['K1', 'A']])
    expect(plan.series.find((s) => s.source === 'N')).toEqual({ source: 'N', target: 'N', exists: true, vouchers: 1 })
  })

  it('seals the chosen series, and the job books what the plan showed', () => {
    const parsed = file()
    const sealed = appendJobOptions({ ...base, voucherSeries: 'N', seriesMap: { K: 'A' }, openingBalanceSeries: 'Z',
      supersedesImportId: '00000000-0000-0000-0000-000000000001',
      bookOpeningBalanceDifference: [{ account: '2350', difference: -400 }, { account: '2390', difference: 400 }] }, parsed)
    expect(sealed).toMatchObject({ voucherSeries: 'N', seriesMap: { K: 'A' }, onExistingPeriod: 'append',
      createFiscalPeriod: false, importOpeningBalances: false, importTransactions: true, updateAccountNames: false })
    expect(sealed).not.toHaveProperty('openingBalanceSeries')
    expect(sealed).not.toHaveProperty('supersedesImportId')
    // An append never asks about the year's opening balance: it books vouchers.
    expect(sealed).not.toHaveProperty('bookOpeningBalanceDifference')
    // The job's preparation (sie-job-preparation.ts): the sealed series as
    // the fallback, then the append's selection with the sealed options.
    const accountMap = new Map(ACCOUNTS.map((n) => [n, n]))
    const prepared = prepareSIEVouchers(parsed, accountMap, sealed.voucherSeries ?? 'B', 'job-1',
      { startOrdinal: 0, accountIds: new Map(ACCOUNTS.map((n) => [n, `acc-${n}`])) })
    const verdicts = new Map(prepared.preparedEntries.map((e) => [e.sourceOrdinal,
      { sourceOrdinal: e.sourceOrdinal, verdict: 'new' as const, entryId: null, voucher: null }]))
    const selected = selectSIEAppendEntries(prepared.preparedEntries, verdicts, (o) => parsed.vouchers[o], accountMap, sealed)
    expect(selected.entries.map((e) => [e.sourceId, e.series])).toEqual([['A2', 'A'], ['#2', 'N'], ['K1', 'A']])
  })

  it('seals no series where it books nothing differently: B, or a file whose every voucher has one', () => {
    expect(appendJobOptions({ ...base, voucherSeries: 'B' }, file())).not.toHaveProperty('voucherSeries')
    expect(appendJobOptions({ ...base, voucherSeries: 'N' }, parseSIEFile(sie(A2, K1)))).not.toHaveProperty('voucherSeries')
    expect(appendJobOptions(base, file())).not.toHaveProperty('voucherSeries')
  })
})

describe('helpers', () => {
  it('measures a voucher\'s own balance in öre, mapped lines only', () => {
    const map = new Map([['1930', '1930'], ['3001', '3001']])
    expect(appendVoucherImbalance({ lines: [{ account: '1930', amount: 0.1 }, { account: '3001', amount: 0.2 },
      { account: '3001', amount: -0.3 }] } as never, map)).toBe(0)
    expect(appendVoucherImbalance({ lines: [{ account: '1930', amount: 100.5 }, { account: '3001', amount: -100 }] } as never, map)).toBe(0.5)
  })

  it('knows the year-end accounts: 88xx, 89xx and the form\'s result account', () => {
    expect(['8811', '8999', '2099', '1930', '2098'].map((a) => isYearEndAccount(a, '2099'))).toEqual([true, true, true, false, false])
  })

  it('keeps an unmapped or unbalanced skipped voucher, never an empty one', () => {
    expect(invalidSkippedVouchers([
      { voucherId: 'A1', date: '2026-01-01', description: '', reason: 'unmapped' },
      { voucherId: 'A2', date: '2026-01-01', description: '', reason: 'single_line' },
      { voucherId: 'A3', date: '2026-01-01', description: '', reason: 'zero_lines' },
      { voucherId: 'A4', date: '2026-01-01', description: '', reason: 'unmapped',
        leftOut: { sourceOrdinal: 3, series: 'A', sourceSeries: 'A', sourceNumber: 4 } },
    ])).toEqual([{ sourceId: 'A1', reason: 'unmapped' }, { sourceId: 'A2', reason: 'unbalanced' }])
  })

  it('names at most ten vouchers in a refusal', () => {
    const conflicts = Array.from({ length: 12 }, (_, i) => ({ sourceId: `A${i + 1}`, voucher: `A${i + 1}` }))
    expect(appendConflictRefusal(conflicts).message).toContain('A10 och 2 till')
  })
})

describe('class 9 in an append', () => {
  const onto = (target: string | null): AccountMapping[] => ['9010', '9091'].map((number) => ({
    sourceAccount: number, targetAccount: target ?? number, sourceName: 'Maskintid', targetName: target ? 'OBS-konto' : 'Maskintid',
    confidence: target ? 0.5 : 1, matchType: target ? 'class' : 'manual', isOverride: !target,
  }))
  const kept = [...mappings, ...onto(null)]
  const onObs = [...mappings, ...onto('2999')]
  const TIME = ver('L', '1', '20260331', 'Maskintid', [['9010', '700.00'], ['9091', '-700.00']])
  const OPEN = ver('L', '2', '20260430', 'Maskintid', [['9010', '300.00'], ['1930', '-300.00']])
  const internal = () => (planRequests.at(-1)!.p_entries as SIEPreparedEntry[])
    .flatMap((entry) => entry.lines.map((line) => line.account_number)).filter((account) => /^(9|2999)/.test(account))

  it('plans on the accounts the year is booked on, so a changed suggestion is no changed verifikat', async () => {
    const plan = await planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(TIME)), onObs)
    expect(plan.refusal).toBeNull()
    expect(internal()).toEqual(['9010', '9091'])
    expect(plan.warnings).toEqual(['Räkenskapsåret är bokfört med konton i klass 9, så de nya verifikationerna bokförs också där.'])

    const back = await planSIEAppend(books({ imports: [{ mappings: onObs }] }), 'company-1', parseSIEFile(sie(TIME)), kept)
    expect(back.refusal).toBeNull()
    expect(internal()).toEqual(['2999', '2999'])
    expect(back.warnings[0]).toContain('2999 OBS-konto')
  })

  it('adds to a year booked on class 9 whether the file is at zero or not', async () => {
    const plan = await planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(TIME, OPEN)), onObs)
    expect(plan.refusal).toBeNull()
    expect(internal()).toEqual(['9010', '9091', '9010'])
  })

  it('says what the year is left with on class 9, the books and the new verifikat together', async () => {
    const booked = (balance: number) => vi.mocked(generateTrialBalance).mockResolvedValueOnce({
      rows: [{ account_number: '9010', closing_debit: Math.max(balance, 0), closing_credit: Math.max(-balance, 0) },
        { account_number: '1930', closing_debit: 5000, closing_credit: 0 }],
    } as never)
    const left = async (...vouchers: string[][]) =>
      (await planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(...vouchers)), kept)).warnings.join()

    booked(50)
    expect(await left(TIME, OPEN)).toMatch(/kontona har tillsammans saldot 350,00\skr/)
    // The new verifikat bring the year to zero.
    booked(-300)
    expect(await left(OPEN)).toBe('')
    expect(generateTrialBalance).toHaveBeenLastCalledWith(expect.anything(), 'company-1', 'period-2026', { closingEntry: 'include' })
    // Nothing new on class 9: nothing to read, nothing to say.
    vi.mocked(generateTrialBalance).mockClear()
    expect(await left(A1)).toBe('')
    expect(generateTrialBalance).not.toHaveBeenCalled()
  })

  describe('to a year whose import had none', () => {
    const half = [...mappings, ...onto(null).slice(0, 1), ...onto('2999').slice(1)]
    const plan = (rows: AccountMapping[], base: AccountMapping[], ...vouchers: string[][]) =>
      planSIEAppend(books({ imports: [{ mappings: base }] }), 'company-1', parseSIEFile(sie(...vouchers)), rows)

    it('refuses half a pair as an import does: the file has no such amount on class 9', async () => {
      const { refusal, fiscalPeriodId } = await plan(half, mappings, TIME)
      expect(refusal).toMatchObject({ code: 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS',
        details: { account_numbers: ['9010'], class_9: { reason: 'partial', net: 700 } } })
      expect(refusal!.message).toMatch(/^Målkonto 9010 har saldot 700,00\skr/)
      expect(fiscalPeriodId).toBe('period-2026')
      expect(planRequests).toEqual([])
    })

    it('takes all of it, off zero too, and 2999', async () => {
      expect((await plan(kept, mappings, TIME, OPEN)).refusal).toBeNull()
      expect(internal()).toEqual(['9010', '9091', '9010'])
      expect((await plan(onObs, mappings, TIME, OPEN)).refusal).toBeNull()
      expect(internal()).toEqual(['2999', '2999', '2999'])
    })

    it('does not refuse an #IB on class 9, which an append never books', async () => {
      const withIb = sie(TIME).replace('#RAR 0 20260101 20261231', '#RAR 0 20260101 20261231\n#IB 0 9010 300.00')
      const { refusal } = await planSIEAppend(books({ imports: [{ mappings }] }), 'company-1', parseSIEFile(withIb), kept)
      expect(refusal).toBeNull()
    })

    it('leaves a year its import split alone: its verifikat are booked that way', async () => {
      expect((await plan(kept, half, TIME)).refusal).toBeNull()
      expect(internal()).toEqual(['9010', '2999'])
    })
  })

  describe('where the year has it is where its verifikat are booked', () => {
    const obs = (number: string): AccountMapping => ({ ...onObs.at(-1)!, sourceAccount: number })
    const unused = (number: string): AccountMapping => ({ ...kept.at(-1)!, sourceAccount: number, targetAccount: number, confidence: 0 })
    const own = (number: string): AccountMapping => ({ ...kept.at(-1)!, sourceAccount: number, targetAccount: number })
    const OTHER = ver('L', '3', '20260531', 'Maskintid', [['9010', '700.00'], ['9999', '-700.00']])
    const plan = async (imports: YearImport[], rows: AccountMapping[], ...vouchers: string[][]) =>
      planSIEAppend(books({ imports }), 'company-1', parseSIEFile(sie(...vouchers)), rows)

    it.each([
      ['on 2999', [...mappings, unused('9010'), obs('9999')]],
      ['on its own number', [...mappings, own('9010'), obs('9999')]],
    ])('an account the import only defines says nothing, %s too', async (_label, base) => {
      const { refusal, warnings } = await plan([{ mappings: base, uses: [] }], [...kept, own('9999')], OTHER)
      expect(refusal).toBeNull()
      expect(internal()).toEqual(['9010', '9999'])
      expect(warnings.join()).not.toContain('Räkenskapsåret är bokfört')
    })

    it('an earlier append counts when the year\'s own import has none', async () => {
      const onLaterObs = await plan([{ mappings }, { mappings: onObs }], kept, TIME)
      expect(onLaterObs.refusal).toBeNull()
      expect(internal()).toEqual(['2999', '2999'])
      // An account new to the year follows the rest of its class 9.
      await plan([{ mappings }, { mappings: kept }], [...onObs, obs('9999')], OTHER)
      expect(internal()).toEqual(['9010', '9999'])
    })

    it('each account goes where the import that booked it first put it, also one a later append brought', async () => {
      const onto9030: AccountMapping = { ...own('9999'), targetAccount: '9030' }
      // The year's own import defines 9999 and does not use it.
      const imports: YearImport[] = [{ mappings: [...mappings, own('9010'), obs('9999')], uses: ['9010'] }, { mappings: [...mappings, own('9010')] },
        { mappings: [...mappings, own('9010'), onto9030] }, { mappings: [...mappings, own('9010'), own('9999')] }]
      await plan(imports, [...onObs, obs('9999')], OTHER)
      expect(internal()).toEqual(['9010', '9030'])
      // One append a night for a year: only those that can tell are read.
      expect(mappingsRead).toEqual(['import-0', 'import-2'])
      mappingsRead = []
      await plan(imports, onObs, OPEN)
      expect(mappingsRead).toEqual(['import-0'])
    })

    it('an import from before the job sealed it answers from its file, since other accounts share 2999', async () => {
      const older = (file: string): YearImport => ({ mappings: [...onObs, { ...mappings[0], sourceAccount: '0999', targetAccount: '2999' }], file, alsoMoved: ['2999'] })
      await plan([older(sie(A1))], kept, TIME)
      expect(internal()).toEqual(['9010', '9091'])
      await plan([older(sie(A1, TIME))], kept, TIME)
      expect(internal()).toEqual(['2999', '2999'])
      // Without its file its mappings answer: an append of anything else is not stopped by it.
      expect((await plan([{ ...older(sie(A1)), unreadable: true }], kept, TIME, A2)).refusal).toBeNull()
      expect(internal()).toEqual(['2999', '2999'])
    })

    it('names the account when the year has it on another than 2999', async () => {
      const { warnings } = await plan([{ mappings: [...mappings, { ...own('9010'), targetAccount: '6110' }] }], [...mappings, obs('9010')], OPEN)
      expect(internal()).toEqual([])
      expect(warnings).toEqual(['Räkenskapsåret är bokfört med klass 9 på 6110, så de nya verifikationerna bokförs också där.'])
    })
  })

  it('hands the submit what it plans by, and asks nothing about the year for a file without class 9', async () => {
    const plan = (...vouchers: string[][]) => planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(...vouchers)), onObs)
    const aligned = (await plan(TIME)).mappings!
    expect(aligned.filter((m) => m.sourceAccount.startsWith('9')).map((m) => m.targetAccount)).toEqual(['9010', '9091'])
    expect((await plan(A1)).mappings).toBe(onObs)
  })
})
