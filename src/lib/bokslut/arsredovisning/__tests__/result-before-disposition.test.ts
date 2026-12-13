/**
 * A comparison year whose books moved its result on to balanserat resultat
 * on the closing day, as some accounting systems close a year: the report
 * has to be, post for post, the one the same year gives when its result was
 * left on 2099 for the stämma to decide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks, type BooksForm } from '@/tests/fixtures/report-books'
import type { EquityEntry } from '../equity-specification'
import { loadAnnualReportRowAccounts } from '../flow/load-row-accounts'
import { buildCanonicalAnnualReport } from '../model'
import { resultBeforeDisposition } from '../result-before-disposition'

type Line = [account: string, debit: number, credit: number]

// ─── The reading itself ─────────────────────────────────────────────────────

const cents = (n: number) => Math.round(n * 100) / 100

function row(account: string, opening: number, debit: number, credit: number): TrialBalanceRow {
  const closing = cents(opening + credit - debit)
  return {
    account_number: account,
    account_name: account,
    account_class: Number(account[0]),
    opening_debit: Math.max(-opening, 0),
    opening_credit: Math.max(opening, 0),
    period_debit: debit,
    period_credit: credit,
    closing_debit: Math.max(-closing, 0),
    closing_credit: Math.max(closing, 0),
  }
}

let seq = 0
function entry(lines: Line[], extra: Partial<EquityEntry> = {}): EquityEntry {
  seq += 1
  return {
    id: `je-${seq}`,
    voucher: `A${seq}`,
    entry_date: '2025-12-31',
    description: null,
    source_type: 'import',
    reverses_id: null,
    lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
    ...extra,
  }
}

const RESULT = 40_000.1
const OPENING = 60_000

/** A year that opens with 60 000 kr retained and makes `result`, with the closing day's verifikat booked. */
function year(closingDay: EquityEntry[], options: { result?: number; earlier?: Line[] } = {}) {
  const result = options.result ?? RESULT
  const activity = new Map<string, { debit: number; credit: number }>()
  const book = ([account, debit, credit]: Line) => {
    const at = activity.get(account) ?? { debit: 0, credit: 0 }
    activity.set(account, { debit: cents(at.debit + debit), credit: cents(at.credit + credit) })
  }
  book(result >= 0 ? ['3001', 0, result] : ['5010', -result, 0])
  book(['1930', Math.max(result, 0), Math.max(-result, 0)])
  for (const line of options.earlier ?? []) book(line)
  const openings: Record<string, number> = { '1930': -(OPENING + 25_000), '2081': 25_000, '2091': OPENING }
  const rows = () =>
    [...new Set([...Object.keys(openings), ...activity.keys()])].sort().map((account) => {
      const at = activity.get(account)
      return row(account, openings[account] ?? 0, at?.debit ?? 0, at?.credit ?? 0)
    })
  const preClosing = rows()
  for (const { lines } of closingDay) for (const line of lines) book([line.account_number, line.debit, line.credit])
  return { pair: { full: rows(), preClosing }, closingDay }
}

const read = ({ pair, closingDay }: ReturnType<typeof year>) => resultBeforeDisposition(pair, closingDay, 'aktiebolag')

/** Credit-positive closing balance of the accounts in the reading. */
function closing(reading: ReturnType<typeof read>, ...accounts: string[]): number {
  const rows = reading!.pair.full.filter((r) => accounts.includes(r.account_number))
  return cents(rows.reduce((sum, r) => sum + r.closing_credit - r.closing_debit, 0)) || 0
}

describe('resultBeforeDisposition', () => {
  const one = () =>
    entry([
      ['8999', RESULT, 0],
      ['2099', 0, RESULT],
      ['2099', RESULT, 0],
      ['2098', 0, RESULT],
      ['2098', RESULT, 0],
      ['2091', 0, RESULT],
    ])

  it.each([
    ['one verifikat', () => [one()]],
    [
      'one verifikat per step',
      () => [
        entry([['8999', RESULT, 0], ['2099', 0, RESULT]]),
        entry([['2099', RESULT, 0], ['2098', 0, RESULT]]),
        entry([['2098', RESULT, 0], ['2091', 0, RESULT]]),
      ],
    ],
    ['8999 straight against 2091', () => [entry([['8999', RESULT, 0], ['2091', 0, RESULT]])]],
    ['8999 straight against 2098', () => [entry([['8999', RESULT, 0], ['2098', 0, RESULT]])]],
  ])('puts the result back on 2099: %s', (_label, closingDay) => {
    const books = year(closingDay())
    const reading = read(books)
    expect(reading?.moved).toBe(RESULT)
    expect(closing(reading, '2099')).toBe(RESULT)
    expect(closing(reading, '2091', '2098')).toBe(OPENING)
    // Only the equity accounts change, and the year still balances.
    const others = (rows: TrialBalanceRow[]) => rows.filter((r) => !['2091', '2098', '2099'].includes(r.account_number))
    expect(others(reading!.pair.full)).toEqual(others(books.pair.full))
    expect(reading!.pair.preClosing).toBe(books.pair.preClosing)
    expect(closing(reading, ...reading!.pair.full.map((r) => r.account_number))).toBe(0)
    for (const r of reading!.pair.full) {
      expect(cents(r.opening_credit - r.opening_debit + r.period_credit - r.period_debit)).toBe(cents(r.closing_credit - r.closing_debit))
    }
  })

  it('reads a loss moved on the same way', () => {
    const loss = 5_000.25
    const reading = read(year([entry([['2099', loss, 0], ['8999', 0, loss], ['2091', loss, 0], ['2099', 0, loss]])], { result: -loss }))
    expect(reading?.moved).toBe(-loss)
    expect(closing(reading, '2099')).toBe(-loss)
    expect(closing(reading, '2091')).toBe(OPENING)
  })

  it('leaves a dividend decided earlier in the year where it was booked', () => {
    const reading = read(year([one()], { earlier: [['2091', 10_000, 0], ['2898', 0, 10_000]] }))
    expect(closing(reading, '2099')).toBe(RESULT)
    expect(closing(reading, '2091', '2098')).toBe(OPENING - 10_000)
    expect(closing(reading, '2898')).toBe(10_000)
  })

  it('names the verifikat and reads it as the result reaching 2099, any other as booked', () => {
    const closingEntry = one()
    const reading = read(year([closingEntry]))
    expect(reading?.vouchers).toEqual([closingEntry.voucher])
    const other = entry([['2091', 100, 0], ['2898', 0, 100]])
    const [asRead, otherAsRead] = reading!.readEntries([closingEntry, other])
    expect(asRead.recorded_kind).toBe('arets_resultat')
    expect(new Set(asRead.lines.map((line) => line.account_number))).toEqual(new Set(['8999', '2099']))
    expect(otherAsRead).toBe(other)
  })

  it.each([
    ['closed to 2099 and left there', () => year([entry([['8999', RESULT, 0], ['2099', 0, RESULT]])])],
    ['never closed', () => year([])],
    [
      'a dividend taken in the same verifikat',
      () => year([entry([['8999', RESULT, 0], ['2091', 0, RESULT - 5_000], ['2898', 0, 5_000]])]),
    ],
    [
      'a dividend taken on the closing day in a verifikat of its own',
      () => year([one(), entry([['2091', 20_000, 0], ['2898', 0, 20_000]])]),
    ],
    [
      'moved on to another post than balanserat resultat',
      () => year([entry([['8999', RESULT, 0], ['2099', 0, RESULT]]), entry([['2099', RESULT, 0], ['2086', 0, RESULT]])]),
    ],
    // An earlier result of the same size leaving 2099, in a year never closed.
    ['an unclosed year where 2099 moved an equal amount', () => year([entry([['2099', RESULT, 0], ['2091', 0, RESULT]])])],
  ])('reads the books as they are: %s', (_label, books) => {
    expect(read(books())).toBeNull()
  })

  it('counts only what was moved when part of the result stayed on 2099', () => {
    const reading = read(year([entry([['8999', RESULT, 0], ['2099', 0, RESULT]]), entry([['2099', 15_000, 0], ['2091', 0, 15_000]])]))
    expect(reading?.moved).toBe(15_000)
    expect(closing(reading, '2099')).toBe(RESULT)
    expect(closing(reading, '2091')).toBe(OPENING)
  })

  it('reads a year whose result accounts were zeroed against 2099 before the move', () => {
    const reading = read(year([entry([['3001', RESULT, 0], ['2099', 0, RESULT]]), entry([['2099', RESULT, 0], ['2091', 0, RESULT]])]))
    expect(reading?.moved).toBe(RESULT)
    expect(closing(reading, '2099')).toBe(RESULT)
  })

  it('does not count a closing that was reversed', () => {
    const wrong = one()
    const storno = entry(wrong.lines.map((l): Line => [l.account_number, l.credit, l.debit]), { reverses_id: wrong.id })
    const right = one()
    const reading = read(year([wrong, storno, right]))
    expect(reading?.vouchers).toEqual([right.voucher])
    expect(closing(reading, '2099')).toBe(RESULT)
  })

  it('has nothing to read for a form that closes straight into its equity account', () => {
    const { pair, closingDay } = year([one()])
    expect(resultBeforeDisposition(pair, closingDay, 'enskild_firma')).toBeNull()
  })
})

// ─── The report ─────────────────────────────────────────────────────────────

type Tables = Record<string, LedgerRow[]>

interface Close {
  /**
   * 'moved': the 2024 result went on to 2091 in its closing verifikat and 2025 opens that way.
   * 'left': it stayed on 2099, 2025 opens on it, and a verifikat of 2025 disposes of it.
   */
  books: 'moved' | 'left'
  /** A cost booked in 2024 before the close, so its result is 15 876,25 kr less this. */
  cost?: number
  /** An amount the 2025 ingående balans has too much on the bank and on 2091. */
  openingError?: number
}

/** reportBooks with 2024 closed by another system through 8999, and 2025 opened on it. */
function importedClose(form: BooksForm, { books, cost = 0, openingError = 0 }: Close): Tables {
  const tables = reportBooks(form)
  const closingId = String(tables.fiscal_periods.find((p) => p.id === 'fp-2024')?.closing_entry_id)
  const openingId = String(tables.fiscal_periods.find((p) => p.id === 'fp-2025')?.opening_balance_entry_id)
  const booked = tables.journal_entry_lines.find((l) => l.journal_entry_id === closingId && l.account_number === '2099')
  const result = cents(Number(booked?.credit_amount) - cost)
  const template = tables.journal_entries.find((e) => e.id === closingId)!
  let line = 0
  const lines = (journal_entry_id: string, of: Line[]): LedgerRow[] =>
    of.map(([account_number, debit, credit]) => {
      const net = cents(credit - debit)
      line += 1
      return {
        id: `jl-x-${line}`,
        journal_entry_id,
        company_id: BOOKS_COMPANY_ID,
        account_number,
        debit_amount: Math.max(-net, 0),
        credit_amount: Math.max(net, 0),
        line_description: null,
        dimensions: {},
      }
    })
  const moves: Line[] = [['2099', result, 0], ['2098', 0, result], ['2098', result, 0], ['2091', 0, result]]
  return {
    ...tables,
    chart_of_accounts: [
      ...tables.chart_of_accounts,
      { ...tables.chart_of_accounts[0], id: 'acc-8999', account_number: '8999', account_name: 'Årets resultat', account_class: 8 },
    ],
    fiscal_periods: tables.fiscal_periods.map((p) => (p.id === 'fp-2024' ? { ...p, closing_entry_id: null, is_closed: false } : p)),
    journal_entries: [
      ...tables.journal_entries.map((e) => (e.id === closingId ? { ...e, source_type: 'import' } : e)),
      { ...template, id: 'je-cost', entry_date: '2024-12-30', voucher_number: 900, source_type: 'import' },
      ...(books === 'left'
        ? [{ ...template, id: 'je-stamma', fiscal_period_id: 'fp-2025', entry_date: '2025-05-15', voucher_number: 901, source_type: 'manual' }]
        : []),
    ],
    journal_entry_lines: [
      ...tables.journal_entry_lines.filter((l) => l.journal_entry_id !== closingId),
      ...lines(closingId, [['8999', result, 0], ['2099', 0, result], ...(books === 'moved' ? moves : [])]),
      ...lines('je-cost', [['5010', cost, 0], ['1930', 0, cost]]),
      // The fixture carries the results on 2098: take the 2024 result off it, and open 2025 as these books do.
      ...lines(openingId, [
        ['2098', cents(result + cost), 0],
        ['1930', openingError - cost, 0],
        [books === 'moved' ? '2091' : '2099', 0, result],
        ['2091', 0, openingError],
      ]),
      ...(books === 'left' ? lines('je-stamma', [['2099', result, 0], ['2091', 0, result]]) : []),
    ],
  }
}

type Framework = 'k2' | 'k3'

function database(form: BooksForm, close: Close, framework: Framework, narrative: LedgerRow = {}) {
  const tables = importedClose(form, close)
  return createLedgerFakeDb({
    companyId: BOOKS_COMPANY_ID,
    tables: {
      ...tables,
      arsredovisning_narratives: (tables.arsredovisning_narratives ?? []).map((n) => ({ ...n, ...narrative })),
      fiscal_period_frameworks: [{ company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', framework, source: 'election' }],
    },
  })
}

async function build(form: BooksForm, close: Close, framework: Framework, narrative?: LedgerRow) {
  const { supabase } = database(form, close, framework, narrative)
  const model = await buildCanonicalAnnualReport(supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
    stage: 'draft',
  })
  return model.report
}

async function drawer(form: BooksForm, close: Close, framework: Framework) {
  const { supabase } = database(form, close, framework)
  return loadAnnualReportRowAccounts(supabase as never, BOOKS_COMPANY_ID, 'fp-2025')
}

type Report = Awaited<ReturnType<typeof build>>
const isNotice = (warning: string) => warning.includes('av jämförelseårets resultat fördes om till balanserat resultat')
const previousResults = (report: Report) =>
  [...report.resultatrakning, ...report.balansrakning.equity_liabilities].filter((r) => r.label === 'Årets resultat').map((r) => r.previous)
const movements = (report: Report, concept: string) =>
  report.equity_specification!.current.posts.find((post) => post.concept === concept)?.movements

describe('årsredovisning after a year whose result was moved on at the closing day', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['aktiebolag', 'k2', 'a profit', 0, 15_876],
    ['aktiebolag', 'k3', 'a profit', 0, 15_876],
    ['ekonomisk_forening', 'k2', 'a profit', 0, 15_876],
    ['ekonomisk_forening', 'k3', 'a profit', 0, 15_876],
    ['aktiebolag', 'k2', 'a loss', 20_000, -4_124],
    ['aktiebolag', 'k3', 'a loss', 20_000, -4_124],
    ['aktiebolag', 'k2', 'a result of a few kronor', 15_870, 6],
  ] as const)('%s, %s, %s: the report of the year left on 2099, post for post', async (form, framework, _label, cost, result) => {
    const left = await build(form, { books: 'left', cost }, framework)
    const moved = await build(form, { books: 'moved', cost }, framework)

    expect(moved.balansrakning).toEqual(left.balansrakning)
    expect(moved.resultatrakning).toEqual(left.resultatrakning)
    expect(moved.equity_specification).toEqual(left.equity_specification)
    expect(moved.forvaltningsberattelse.flerarsoversikt).toEqual(left.forvaltningsberattelse.flerarsoversikt)

    // The two statements of the comparison year agree on the result.
    expect(previousResults(moved)).toEqual([result, result])
    expect(movements(moved, 'AretsResultatEgetKapital')?.resultatdisposition).toBe(-result)

    // Said once, and nothing left for the person to explain.
    expect(moved.warnings.filter(isNotice)).toHaveLength(1)
    expect(moved.warnings.filter((w) => !isNotice(w))).toEqual(left.warnings)
    expect(left.warnings.some(isNotice)).toBe(false)
  })

  it('keeps the disposition apart from an error in the new ingående balans', async () => {
    const report = await build('aktiebolag', { books: 'moved', openingError: 100 }, 'k2')
    expect(movements(report, 'AretsResultatEgetKapital')).toEqual({ arets_resultat: 25_876, resultatdisposition: -15_876 })
    expect(movements(report, 'BalanseratResultat')).toEqual({ resultatdisposition: 15_876, ovrigt: 100 })
  })

  it('does not let a choice saved on the closing verifikat replace what it is read as', async () => {
    const closingId = String(reportBooks('aktiebolag').fiscal_periods.find((p) => p.id === 'fp-2024')?.closing_entry_id)
    const choice = { equity_movement_overrides: { [closingId]: 'omforing' } }
    const chosen = await build('aktiebolag', { books: 'moved' }, 'k3', choice)
    const plain = await build('aktiebolag', { books: 'moved' }, 'k3')
    expect(chosen.equity_specification).toEqual(plain.equity_specification)
  })

  it.each([
    ['aktiebolag', 'k2'],
    ['aktiebolag', 'k3'],
    ['ekonomisk_forening', 'k2'],
  ] as const)('%s, %s: shows the accounts behind the two posts as they stood before the move, and says so', async (form, framework) => {
    const rows = await drawer(form, { books: 'moved' }, framework)
    expect(rows.previous_available).toBe(true)
    const marked = rows.equity_liabilities!.filter((r) => r?.previous_before_disposition)
    expect(marked.map((r) => [r!.label, r!.previous, r!.ties])).toEqual([
      ['Balanserat resultat', 5_877, true],
      ['Årets resultat', 15_876, true],
    ])
    expect(marked[1]!.accounts.map((l) => [l.account_number, l.previous])).toEqual([['2099', 15_876.25]])

    const left = await drawer(form, { books: 'left' }, framework)
    expect(left.equity_liabilities!.some((r) => r?.previous_before_disposition)).toBe(false)
  })

  it('reads no verifikat of the closing day for a year closed as usual', async () => {
    const { supabase } = database('aktiebolag', { books: 'left' }, 'k2')
    const rpc = vi.spyOn(supabase as unknown as { rpc: (name: string, args: Record<string, unknown>) => unknown }, 'rpc')
    await buildCanonicalAnnualReport(supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
      generatedAt: '2026-02-01T10:00:00.000Z',
      todayIso: '2026-02-01',
      stage: 'draft',
    })
    const closingDayReads = rpc.mock.calls.filter(([, args]) => args?.p_start === '2024-12-31')
    expect(closingDayReads).toEqual([])
  })
})
