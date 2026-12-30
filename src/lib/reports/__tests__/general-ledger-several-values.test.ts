/**
 * The huvudbok over several values of a dimension (cost centres F1 and F2
 * together) is the huvudbok of the chosen values as one: opening balances,
 * running balances, totals and lines.
 *
 * The judge is the one-value report: the same books with the chosen codes
 * renamed to one code, read with that code. Only the tags on the lines
 * differ. A second judge is the trial balance, which already sums several
 * values and which the resultaträkning, the resultatrapport and the KPIs
 * are built on.
 */
import { describe, expect, it } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { roundOre } from '@/lib/money'
import { dimensionFilterBags, type DimensionSelection } from '../dimension-filter'
import {
  generateGeneralLedger,
  generateGeneralLedgerAccountPage,
  generateGeneralLedgerArrangedPage,
  generateGeneralLedgerOverview,
  GENERAL_LEDGER_INLINE_LINES,
  type GeneralLedgerCursor,
  type GeneralLedgerLine,
} from '../general-ledger'
import { generateIncomeStatement } from '../income-statement'
import { generateTrialBalance } from '../trial-balance'

const COMPANY = 'co-1'
const YEAR = 'fp-2026'
/** The code the chosen ones are renamed to in the judge's books. */
const AS_ONE = 'TOGETHER'

type Dims = Record<string, string>
/** Account, amount (debit positive, credit negative), tags. */
type Line = [account: string, amount: number, dims?: Dims]
type Tables = Record<string, LedgerRow[]>

function books({ linkedIb = true } = {}): Tables {
  const entries: LedgerRow[] = []
  const lines: LedgerRow[] = []
  const book = (date: string, voucher: number, entryLines: Line[], extra: LedgerRow = {}) => {
    const id = `je-${entries.length + 1}`
    entries.push({
      id, company_id: COMPANY, fiscal_period_id: date < '2026' ? 'fp-2025' : YEAR, entry_date: date,
      description: `Verifikat ${voucher}`, voucher_series: 'A', voucher_number: voucher, status: 'posted',
      source_type: 'manual', reverses_id: null, correction_of_id: null, updated_at: `${date}T12:00:00Z`, ...extra,
    })
    for (const [account, amount, dims] of entryLines) {
      // Ids in another order than the bookings: two lines on one day and number sort by id.
      const seq = String((lines.length * 7919 + 13) % 10007).padStart(5, '0')
      lines.push({
        id: `${seq}000-0000-4000-8000-000000000000`, company_id: COMPANY, journal_entry_id: id, account_number: account,
        debit_amount: Math.max(amount, 0), credit_amount: Math.max(-amount, 0), dimensions: dims ?? {},
      })
    }
    return id
  }

  // What each projekt carries into 2026. A 26xx balance is never a projekt's.
  const carried: Line[] = [
    ['1470', 10_000, { '6': 'P1' }], ['1470', 4_000.25, { '6': 'P2' }], ['1470', 900, { '6': 'P3' }], ['1470', 100],
    ['1510', 1_200.5, { '6': 'P1' }], ['2440', -3_000, { '6': 'P2' }], ['2611', -250, { '6': 'P1' }],
    ['1930', 5_000], ['2081', -17_950.75],
  ]
  book('2025-11-30', 1, carried)
  const ib = linkedIb ? book('2026-01-01', 1, carried, { source_type: 'opening_balance' }) : null

  // A year of verifikat over three kostnadsställen and three projekt, some lines on both, some on neither.
  for (let i = 0; i < 48; i++) {
    const cost = [{ '1': 'F1' }, { '1': 'F2' }, { '1': 'F3' }, {}][i % 4] as Dims
    const project = [{ '6': 'P1' }, {}, { '6': 'P2' }, { '6': 'P3' }, { '6': 'P1' }][i % 5] as Dims
    const net = 1_000 + i * 37.13
    const date = `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + ((i * 11) % 28)).padStart(2, '0')}`
    book(date, 10 + i, [
      ['1510', roundOre(net * 1.25), project], ['3001', -roundOre(net), { ...cost, ...project }],
      ['2611', -roundOre(roundOre(net * 1.25) - roundOre(net)), project],
    ])
    book(date, 100 + i, [['4010', roundOre(net / 3), { ...project, ...cost }], ['1470', -roundOre(net / 3), project]])
  }
  // One verifikat with a line on each of two kostnadsställen, on one account.
  book('2026-05-25', 200, [['7010', 30_000, { '1': 'F1' }], ['7010', 20_000, { '1': 'F2' }], ['1930', -50_000]])
  // The same day and number in two series.
  for (const series of ['A', 'B']) {
    book('2026-08-10', 300, [
      ['7010', 10.1, { '1': 'F1' }], ['7010', 20.2, { '1': 'F2' }], ['7010', 5, { '1': 'F1', '6': 'P2' }], ['1930', -35.3],
    ], { voucher_series: series })
  }

  return {
    fiscal_periods: [
      { id: 'fp-2025', company_id: COMPANY, period_start: '2025-01-01', period_end: '2025-12-31', opening_balance_entry_id: null },
      { id: YEAR, company_id: COMPANY, period_start: '2026-01-01', period_end: '2026-12-31', opening_balance_entry_id: ib },
    ],
    dimensions: [
      { company_id: COMPANY, sie_dim_no: 1, resets_annually: true },
      { company_id: COMPANY, sie_dim_no: 6, resets_annually: false },
    ],
    chart_of_accounts: ['1470', '1510', '1930', '2081', '2440', '2611', '3001', '4010', '7010'].map((account) => ({
      company_id: COMPANY, account_number: account, account_name: `Konto ${account}`, account_class: Number(account[0]),
    })),
    journal_entries: entries,
    journal_entry_lines: lines,
  }
}

const open = (tables: Tables) => createLedgerFakeDb({ companyId: COMPANY, tables })
const client = (db: ReturnType<typeof open>) => db.supabase as never

/** The judge's books and filter: every chosen code is one code. */
function asOne(tables: Tables, selection: DimensionSelection): { tables: Tables; filter: Dims } {
  const chosen = new Set(Object.entries(selection).flatMap(([dimNo, codes]) => [codes].flat().map((code) => `${dimNo}:${code}`)))
  const rename = (dims: Dims) =>
    Object.fromEntries(Object.entries(dims).map(([dimNo, code]) => [dimNo, chosen.has(`${dimNo}:${code}`) ? AS_ONE : code]))
  return {
    tables: {
      ...tables,
      journal_entry_lines: tables.journal_entry_lines.map((line) => ({ ...line, dimensions: rename(line.dimensions as Dims) })),
    },
    filter: Object.fromEntries(Object.keys(selection).map((dimNo) => [dimNo, AS_ONE])),
  }
}

/** A report without its lines' tags, the one thing the judge's books change. */
const untagged = <T,>(report: T): T => JSON.parse(JSON.stringify(report, (key, value) => (key === 'dimensions' ? undefined : value)))

const SELECTIONS: Array<[label: string, selection: DimensionSelection]> = [
  ['two kostnadsställen, which open at zero', { '1': ['F1', 'F2'] }],
  ['three, in another order', { '1': ['F3', 'F1', 'F2'] }],
  ['two projekt, which carry their opening balance', { '6': ['P1', 'P2'] }],
  ['one projekt named twice', { '6': ['P1', 'P1'] }],
  ['two kostnadsställen within a projekt', { '1': ['F1', 'F2'], '6': 'P1' }],
  ['two of each', { '1': ['F1', 'F2'], '6': ['P1', 'P2'] }],
]
const WINDOWS: Array<{ accounts?: [string, string]; fromDate?: string; toDate?: string }> = [
  {},
  { fromDate: '2026-03-01', toDate: '2026-08-12' },
  { accounts: ['1470', '3999'], fromDate: '2026-05-25' },
]

describe.each(SELECTIONS)('the huvudbok over %s', (_label, selection) => {
  it('is the huvudbok of them as one, read in one call each or a page at a time', async () => {
    const tables = books()
    const judge = asOne(tables, selection)
    for (const { accounts = [], ...dates } of WINDOWS) {
      const expected = await generateGeneralLedger(client(open(judge.tables)), COMPANY, YEAR, accounts[0], accounts[1], {
        ...dates, dimensions: judge.filter,
      })
      expect(expected.accounts.some((account) => account.lines.length > 1)).toBe(true)
      for (const readLimits of [undefined, { singleRead: 0, page: 2 }]) {
        const report = await generateGeneralLedger(client(open(tables)), COMPANY, YEAR, accounts[0], accounts[1], {
          ...dates, dimensions: selection, readLimits,
        })
        expect(untagged(report)).toEqual(untagged(expected))
      }
    }
  })

  it('shows the same on the screen: the overview, and each account a page at a time', async () => {
    const tables = books()
    const judge = asOne(tables, selection)
    for (const { accounts = [], ...dates } of WINDOWS) {
      const db = client(open(tables))
      const options = { ...dates, dimensions: selection }
      const overview = await generateGeneralLedgerOverview(db, COMPANY, YEAR, accounts[0], accounts[1], options)
      const expected = await generateGeneralLedgerOverview(client(open(judge.tables)), COMPANY, YEAR, accounts[0], accounts[1], {
        ...dates, dimensions: judge.filter,
      })
      expect(overview.lines_included).toBe(true)
      expect(untagged(overview)).toEqual(untagged(expected))

      for (const account of overview.accounts) {
        const lines: GeneralLedgerLine[] = []
        let after: GeneralLedgerCursor | undefined
        do {
          const page = await generateGeneralLedgerAccountPage(db, COMPANY, YEAR, account.account_number, { ...options, after, limit: 3 })
          expect(page.lines.length).toBeLessThanOrEqual(3)
          lines.push(...page.lines)
          after = page.next ?? undefined
        } while (after)
        expect(lines, account.account_number).toEqual(account.lines)

        const newestFirst = await generateGeneralLedgerArrangedPage(db, COMPANY, YEAR, account.account_number, {
          ...options, sort: { column: 'date', ascending: false },
        })
        expect(newestFirst.line_count).toBe(account.line_count)
        expect(newestFirst.lines.map((line) => line.balance).sort()).toEqual(lines.map((line) => line.balance).sort())
      }
    }
  })

  it('adds up to the trial balance under the same filter, account by account', async () => {
    const db = client(open(books()))
    for (const dates of [{}, { fromDate: '2026-03-01', toDate: '2026-08-12' }]) {
      const ledger = await generateGeneralLedger(db, COMPANY, YEAR, undefined, undefined, { ...dates, dimensions: selection })
      const trialBalance = await generateTrialBalance(db, COMPANY, YEAR, { ...dates, dimensions: selection, closingEntry: 'include' })
      const figures = trialBalance.rows.map((row) => ({
        account_number: row.account_number,
        opening_balance: roundOre(row.opening_debit - row.opening_credit),
        total_debit: row.period_debit,
        total_credit: row.period_credit,
        closing_balance: roundOre(row.closing_debit - row.closing_credit),
      }))
      expect(ledger.accounts.map(({ account_number, opening_balance, total_debit, total_credit, closing_balance }) =>
        ({ account_number, opening_balance, total_debit, total_credit, closing_balance }))).toEqual(figures)
    }
  })
})

describe('the huvudbok over several values', () => {
  it('has the result the resultaträkning has under the same filter', async () => {
    const db = client(open(books()))
    const dimensions = { '1': ['F1', 'F2'] }
    const ledger = await generateGeneralLedger(db, COMPANY, YEAR, '3000', '8999', { dimensions })
    const incomeStatement = await generateIncomeStatement(db, COMPANY, YEAR, { dimensions })
    expect(incomeStatement.net_result).not.toBe(0)
    expect(roundOre(-ledger.accounts.reduce((sum, account) => sum + account.closing_balance, 0))).toBe(incomeStatement.net_result)
  })

  it('opens each projekt at its own balance, together, and a kostnadsställe at zero', async () => {
    for (const linkedIb of [true, false]) {
      const db = client(open(books({ linkedIb })))
      const opening = async (dimensions: DimensionSelection) =>
        Object.fromEntries((await generateGeneralLedgerOverview(db, COMPANY, YEAR, undefined, undefined, { dimensions })).accounts
          .map((account) => [account.account_number, account.opening_balance]))
      // 1470 is 10 000 on P1 and 4 000.25 on P2. The VAT account opens at zero: it is never a projekt's.
      expect(await opening({ '6': ['P1', 'P2'] })).toMatchObject({ '1470': 14_000.25, '1510': 1_200.5, '2440': -3_000, '2611': 0 })
      expect(new Set(Object.values(await opening({ '1': ['F1', 'F2'] })))).toEqual(new Set([0]))
    }
  })

  it('counts a line once: each value of a shared verifikat, a line tagged on two dimensions, a value named twice', async () => {
    const db = open(books())
    const wages = async (dimensions: DimensionSelection) => {
      const report = await generateGeneralLedger(client(db), COMPANY, YEAR, '7010', '7010', { dimensions })
      return report.accounts[0]
    }
    const both = await wages({ '1': ['F1', 'F2'] })
    // 30 000 + 20 000 on one verifikat, then 10.10, 20.20 and 5 (F1 and P2) in each of two series.
    expect(both.lines).toHaveLength(8)
    expect(both).toMatchObject({ total_debit: 50_070.6, total_credit: 0, closing_balance: 50_070.6 })
    expect(both.lines.slice(0, 2).map((line) => [line.debit, line.dimensions])).toEqual(
      expect.arrayContaining([[30_000, { '1': 'F1' }], [20_000, { '1': 'F2' }]]))
    expect(await wages({ '1': ['F1', 'F2', 'F1'] })).toEqual(both)
    expect(await wages({ '1': ['F2', 'F1'] })).toEqual(both)
  })

  it('counts every value\'s lines against what the overview carries with it', async () => {
    const tables = books()
    const template = tables.journal_entry_lines.find((line) => (line.dimensions as Dims)['1'] === 'F1')!
    for (let i = 0; i <= GENERAL_LEDGER_INLINE_LINES; i++) {
      tables.journal_entry_lines.push({
        ...template, id: `ffffffff-0000-4000-8000-${String(i).padStart(12, '0')}`, account_number: '6110',
        debit_amount: 1, credit_amount: 0, dimensions: { '1': i % 2 === 0 ? 'F1' : 'F2' },
      })
    }
    // Neither value reaches the limit alone; the two together pass it.
    const db = client(open(tables))
    const one = await generateGeneralLedgerOverview(db, COMPANY, YEAR, '6110', '6110', { dimensions: { '1': 'F1' } })
    expect(one.lines_included).toBe(true)
    const both = await generateGeneralLedgerOverview(db, COMPANY, YEAR, '6110', '6110', { dimensions: { '1': ['F1', 'F2'] } })
    expect(both.lines_included).toBe(false)
    expect(both.accounts).toMatchObject([{ account_number: '6110', line_count: GENERAL_LEDGER_INLINE_LINES + 1, total_debit: GENERAL_LEDGER_INLINE_LINES + 1 }])
  })

  it('asks for one value at a time, each once', async () => {
    const db = open(books())
    const dimensions = { '1': ['F1', 'F2', 'F1'] }
    await generateGeneralLedgerAccountPage(client(db), COMPANY, YEAR, '7010', { dimensions })
    const asked = db.supabase.rpc.mock.calls.map(([, args]) => (args as { p_dimensions?: Dims }).p_dimensions)
    expect(asked).toEqual(dimensionFilterBags(dimensions))
    expect(asked).toEqual([{ '1': 'F1' }, { '1': 'F2' }])
  })

  /**
   * One line moves from F1 to F2 between the two values' reads of `fn`: the
   * retag as the app writes it, the line's tags and a row in the log.
   */
  function retagBetweenReads(fn: string) {
    const tables: Tables = { ...books(), dimension_retag_log: [] }
    const moved = tables.journal_entry_lines.find((line) => line.account_number === '7010' && line.debit_amount === 30_000)!
    const db = open(tables)
    const rpc = db.supabase.rpc.getMockImplementation()!
    db.supabase.rpc.mockImplementation((name: string, args: Record<string, unknown> = {}) => {
      if (name === fn && (args.p_dimensions as Dims)?.['1'] === 'F2' && tables.dimension_retag_log.length === 0) {
        moved.dimensions = { '1': 'F2' }
        tables.dimension_retag_log.push({ id: 'retag-1', company_id: COMPANY })
      }
      return rpc(name, args)
    })
    return { db, tables, calls: () => db.supabase.rpc.mock.calls.filter(([name]) => name === fn).length }
  }

  it('shows a line retagged between the two reads once, with the balance it should have', async () => {
    const { db, tables } = retagBetweenReads('get_general_ledger_account_page')
    const page = await generateGeneralLedgerAccountPage(client(db), COMPANY, YEAR, '7010', { dimensions: { '1': ['F1', 'F2'] } })
    expect(tables.dimension_retag_log).toHaveLength(1)
    expect(page.lines.filter((line) => line.debit === 30_000)).toHaveLength(1)
    expect(page.lines.at(-1)!.balance).toBe(50_070.6)
  })

  it('exports one state of the ledger: a retag between the reads is seen and they run again', async () => {
    const dimensions = { '1': ['F1', 'F2'] }
    for (const [fn, readLimits, readsPerRun] of [
      ['get_general_ledger_lines', undefined, 2],
      ['get_general_ledger_account_page', { singleRead: 0, page: 100 }, 2],
    ] as const) {
      const { db, tables, calls } = retagBetweenReads(fn)
      const report = await generateGeneralLedger(client(db), COMPANY, YEAR, '7010', '7010', { dimensions, readLimits })
      expect(tables.dimension_retag_log, fn).toHaveLength(1)
      expect(calls(), fn).toBe(2 * readsPerRun)
      expect(report.accounts[0].lines.filter((line) => line.debit === 30_000).map((line) => line.dimensions), fn).toEqual([{ '1': 'F2' }])
      expect(report, fn).toEqual(await generateGeneralLedger(client(open(tables)), COMPANY, YEAR, '7010', '7010', { dimensions }))
    }
  })
})
