import { describe, expect, it, vi } from 'vitest'
import { k3BrPostForAccount } from '@/lib/bokslut/arsredovisning/k3-presentation'
import { roundOre } from '@/lib/money'
import { generateKassaflodesanalysWithStatement, type KassaflodesanalysOptions } from '../kassaflodesanalys'
import {
  KASSAFLODESANALYS_LAYOUT,
  type KassaflodesanalysLineKey,
  type KassaflodesanalysYear,
} from '@/lib/reports/kassaflodesanalys-statement'

// The K3 chapter 7 statement over balanced journal fixtures. The real
// report, trial-balance and tax-bridge modules run; the in-memory client
// stands in for the database reads (trial-balance aggregates, opening
// balances, the voucher evidence) and does not verify SQL. Amounts invented.
type Line = { account: string; debit: number; credit: number }
type Entry = Line[] | { lines: Line[]; reverses?: number; date?: string }

interface PeriodFixture {
  id: string
  start: string
  end: string
  entries: Entry[]
  opening?: Line[]
  /** The entry that is the year's IB verifikat, one the period does not point at. */
  unlinkedOpeningEntry?: number
}

const round = (value: number) => roundOre(value) || 0
const pair = (debit: string, credit: string, amount: number): Line[] => [
  { account: debit, debit: amount, credit: 0 },
  { account: credit, debit: 0, credit: amount },
]
const lines = (...parts: [string, number, number][]): Line[] =>
  parts.map(([account, debit, credit]) => ({ account, debit, credit }))
const linesOf = (entry: Entry) => (Array.isArray(entry) ? entry : entry.lines)

function aggregate(all: Line[]) {
  const sums = new Map<string, { account_number: string; debit: number; credit: number }>()
  for (const line of all) {
    const sum = sums.get(line.account) ?? { account_number: line.account, debit: 0, credit: 0 }
    sum.debit = round(sum.debit + line.debit)
    sum.credit = round(sum.credit + line.credit)
    sums.set(line.account, sum)
  }
  return [...sums.values()]
}

function makeClient(periods: PeriodFixture[]) {
  const entryRows = periods.flatMap((period) => period.entries.map((entry, index) => ({
    id: `${period.id}-entry-${index}`,
    fiscal_period_id: period.id,
    entry_date: (!Array.isArray(entry) && entry.date) || period.start,
    opening: period.unlinkedOpeningEntry === index,
    reverses_id: !Array.isArray(entry) && entry.reverses !== undefined ? `${period.id}-entry-${entry.reverses}` : null,
  })))
  const lineRows = periods.flatMap((period) => period.entries.flatMap((entry, index) =>
    linesOf(entry).map((line, i) => ({
      id: `${period.id}-line-${index}-${i}`, journal_entry_id: `${period.id}-entry-${index}`,
      account_number: line.account, debit_amount: line.debit, credit_amount: line.credit,
    }))))
  const periodRow = (period: PeriodFixture) => ({
    id: period.id, period_start: period.start, period_end: period.end,
    opening_balance_entry_id: null, closing_entry_id: null, is_closed: false, closed_externally: false,
  })

  const from = vi.fn((table: string) => {
    const filters = new Map<string, unknown>()
    let bounds = [0, 999]
    let leftOut: unknown
    const result = () => {
      // No transition to K3 made.
      if (table === 'k3_transitions') return { data: null, error: null }
      if (table === 'fiscal_periods') {
        const match = periods.find((period) => (filters.has('id') ? period.id === filters.get('id') : true)
          && (filters.has('period_end') ? period.end === filters.get('period_end') : true))
        return { data: match ? periodRow(match) : null, error: null }
      }
      if (table === 'journal_entries') {
        const rows = filters.get('source_type') === 'opening_balance'
          ? entryRows.filter((row) => row.opening && row.entry_date === filters.get('entry_date'))
          : entryRows.filter((row) => row.fiscal_period_id === filters.get('fiscal_period_id') && row.id !== leftOut)
        return { data: rows.slice(bounds[0], bounds[1] + 1), error: null }
      }
      if (table === 'journal_entry_lines') {
        const ids = filters.get('journal_entry_id') as string[]
        return { data: lineRows.filter((row) => ids.includes(row.journal_entry_id)).slice(bounds[0], bounds[1] + 1), error: null }
      }
      return { data: [], error: null }
    }
    const builder: Record<string, unknown> = {}
    builder.select = () => builder
    builder.eq = (key: string, value: unknown) => { filters.set(key, value); return builder }
    builder.in = (key: string, value: unknown) => { filters.set(key, value); return builder }
    builder.neq = (_key: string, value: unknown) => { leftOut = value; return builder }
    for (const method of ['not', 'order', 'limit']) builder[method] = () => builder
    builder.range = (start: number, end: number) => { bounds = [start, end]; return builder }
    builder.single = async () => result()
    builder.maybeSingle = async () => result()
    builder.then = (resolve: (value: ReturnType<typeof result>) => void) => resolve(result())
    return builder
  })
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'compute_prior_opening_balances') {
      const period = periods.find((p) => p.start === args.p_period_start)
      return { data: aggregate(period?.opening ?? []), error: null }
    }
    if (name === 'get_trial_balance_aggregates') {
      const period = periods.find((p) => p.id === args.p_fiscal_period_id)
      const counted = (period?.entries ?? []).filter((_, index) => `${period?.id}-entry-${index}` !== args.p_exclude_entry_id)
      return { data: aggregate(counted.flatMap(linesOf)).map((row) => ({ bucket: 'period', ...row })), error: null }
    }
    if (name === 'result_closing_entry_ids') return { data: [], error: null }
    // No earlier year points at an IB verifikat.
    if (name === 'prior_opening_balance_years') return { data: [], error: null }
    throw new Error(`Unexpected RPC: ${name}`)
  })
  return { from, rpc } as unknown as Parameters<typeof generateKassaflodesanalysWithStatement>[0]
}

const CURRENT = { id: 'period-2026', start: '2026-01-01', end: '2026-12-31' }
const PREVIOUS = { id: 'period-2025', start: '2025-01-01', end: '2025-12-31' }

async function statement(
  entries: Entry[],
  opening: Line[] = [],
  options: KassaflodesanalysOptions & { period?: { id: string; start: string; end: string }; previous?: PeriodFixture } = {},
) {
  const period = options.period ?? CURRENT
  for (const entry of [...entries.map(linesOf), opening]) {
    expect(round(entry.reduce((sum, line) => sum + line.debit - line.credit, 0))).toBe(0)
  }
  const fixtures: PeriodFixture[] = [{ ...period, entries, opening }]
  if (options.previous) fixtures.push(options.previous)
  const report = await generateKassaflodesanalysWithStatement(makeClient(fixtures), 'company-1', period.id, options)
  return report.statement
}

/** Every line, subtotal and total adds up, and the year ties to likvida medel. */
function expectConsistent(year: KassaflodesanalysYear) {
  const a = year.amounts
  const sumOf = (...keys: KassaflodesanalysLineKey[]) => round(keys.reduce((sum, key) => sum + a[key], 0))
  expect(a.kassaflode_fore_rorelsekapital).toBe(sumOf(
    'rorelseresultat', 'justeringar_ej_kassaflode', 'erhallen_utdelning', 'erhallen_ranta', 'erlagd_ranta',
    'ovriga_finansiella_poster', 'betald_inkomstskatt',
  ))
  expect(a.koncernbidrag).toBe(0)
  expect(a.kassaflode_lopande).toBe(sumOf(
    'kassaflode_fore_rorelsekapital', 'forandring_varulager', 'forandring_rorelsefordringar',
    'forandring_rorelseskulder', 'ovriga_poster',
  ))
  expect(a.kassaflode_investering).toBe(sumOf(
    'investering_immateriella', 'forsaljning_immateriella', 'investering_materiella', 'forsaljning_materiella',
    'investering_finansiella', 'forsaljning_finansiella', 'forandring_kortfristiga_placeringar',
  ))
  expect(a.forandring_sparrade_bankmedel).toBe(0)
  expect(a.kassaflode_finansiering).toBe(sumOf(
    'upptagna_lan', 'amortering_lan', 'forandring_checkrakningskredit', 'nyemission',
    'erhallna_aktieagartillskott', 'erhallna_koncernbidrag', 'lamnade_koncernbidrag', 'utbetald_utdelning',
  ))
  expect(a.arets_kassaflode).toBe(sumOf('kassaflode_lopande', 'kassaflode_investering', 'kassaflode_finansiering'))
  expect(a.likvida_medel_ub).toBe(sumOf('likvida_medel_ib', 'arets_kassaflode', 'kursdifferens_likvida_medel'))
  expect(a.justeringar_ej_kassaflode).toBe(round(
    year.justeringar.avskrivningar_nedskrivningar + year.justeringar.realisationsresultat
      + year.justeringar.orealiserade_kursdifferenser + year.justeringar.ovriga,
  ))
  expect(year.reconciliation.mismatch_amount).toBe(0)
  expect(year.reconciliation.is_reconciled).toBe(true)
  expect(year.likvida_medel.ib.total).toBe(a.likvida_medel_ib)
  expect(year.likvida_medel.ub.total).toBe(a.likvida_medel_ub)
  // Gross lines carry their sign.
  for (const key of ['investering_immateriella', 'investering_materiella', 'investering_finansiella', 'amortering_lan'] as const) {
    expect(a[key]).toBeLessThanOrEqual(0)
  }
  for (const key of ['forsaljning_immateriella', 'forsaljning_materiella', 'forsaljning_finansiella', 'upptagna_lan'] as const) {
    expect(a[key]).toBeGreaterThanOrEqual(0)
  }
}

describe('K3 chapter 7 statement', () => {
  it('lays out every amount key once, in sections, with a taxonomy concept where one exists', () => {
    const keys = KASSAFLODESANALYS_LAYOUT.map((row) => row.key)
    expect(new Set(keys).size).toBe(keys.length)
    const sections = KASSAFLODESANALYS_LAYOUT.map((row) => row.section)
    // Sections appear in statement order and never interleave.
    expect([...new Set(sections)]).toEqual(['lopande', 'investering', 'finansiering', 'likvida_medel'])
    for (const row of KASSAFLODESANALYS_LAYOUT) expect(row.label).not.toMatch(/[–—]/)
  })

  it('shows interest and dividends received and paid as cash, adjusted for accruals (7.14-7.15)', async () => {
    const opening = lines(['1930', 100_000, 0], ['1760', 300, 0], ['2960', 0, 1_000], ['2091', 0, 99_300])
    const result = await statement([
      pair('1930', '3001', 50_000),
      pair('1930', '8311', 700), // bank interest received
      pair('1930', '1760', 300), // last year's accrued interest received
      pair('1760', '8313', 400), // this year's accrued, not yet received
      pair('8410', '1930', 4_000), // loan interest paid
      pair('2960', '1930', 1_000), // last year's accrued interest paid
      pair('8410', '2960', 1_500), // this year's accrued, not yet paid
      pair('1930', '8012', 2_000), // dividend from a subsidiary
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.rorelseresultat).toBe(50_000)
    expect(a.erhallen_ranta).toBe(1_000) // 700 + 300 received; the 400 accrual is not cash
    expect(a.erlagd_ranta).toBe(-5_000) // 4 000 + 1 000 paid; the 1 500 accrual is not cash
    expect(a.erhallen_utdelning).toBe(2_000)
    expect(a.kassaflode_lopande).toBe(48_000)
    expect(a.arets_kassaflode).toBe(48_000)
  })

  it('keeps paid dividends in finansiering (7.16) and income tax in its own line (7.17, 7.20)', async () => {
    const opening = lines(['1930', 500_000, 0], ['2098', 0, 200_000], ['2512', 0, 30_000], ['2091', 0, 270_000])
    const result = await statement([
      pair('2098', '2898', 100_000), // dividend decided
      pair('2898', '1930', 100_000), // and paid
      pair('2512', '1930', 30_000), // last year's income tax paid
      pair('8910', '2512', 12_000), // this year's provision, unpaid
      pair('1930', '3001', 60_000),
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.utbetald_utdelning).toBe(-100_000)
    expect(a.betald_inkomstskatt).toBe(-30_000)
    expect(result.current.total_tax_payments).toBe(-30_000)
    expect(a.kassaflode_lopande).toBe(30_000)
  })

  it('shows borrowing and amortisation gross, not the net change in loans (7.11)', async () => {
    const opening = lines(['1930', 50_000, 0], ['2350', 0, 400_000], ['1110', 400_000, 0], ['2091', 0, 50_000])
    const result = await statement([
      pair('1930', '2350', 300_000), // new loan
      pair('2350', '1930', 100_000), // amortisation
      pair('2350', '2417', 50_000), // current portion reclassified: no flow
      pair('1930', '2480', 20_000), // checkräkningskredit drawn: netted (7.12)
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.upptagna_lan).toBe(300_000)
    expect(a.amortering_lan).toBe(-100_000)
    expect(a.forandring_checkrakningskredit).toBe(20_000)
    expect(a.kassaflode_finansiering).toBe(220_000)
  })

  it('nets a reversed borrowing with its storno instead of showing it twice', async () => {
    const result = await statement([
      pair('1930', '2350', 300_000),
      { lines: pair('2350', '1930', 300_000), reverses: 0 },
      pair('1930', '2350', 100_000),
      pair('2350', '1930', 40_000),
    ], lines(['1930', 100_000, 0], ['2091', 0, 100_000]))

    expectConsistent(result.current)
    expect(result.current.amounts.upptagna_lan).toBe(100_000)
    expect(result.current.amounts.amortering_lan).toBe(-40_000)
  })

  it('shows acquisitions and disposals gross per kind, the disposal at its proceeds', async () => {
    const opening = lines(
      ['1220', 80_000, 0], ['1229', 0, 30_000], ['1930', 200_000, 0], ['1310', 40_000, 0], ['2091', 0, 290_000],
    )
    const result = await statement([
      pair('1010', '1930', 20_000), // balanserade utgifter acquired
      pair('1220', '1930', 50_000), // new inventarier
      // Inventarier sold for 25 000: cost 30 000 less accumulated 10 000 is a book value of
      // 20 000, so a gain of 5 000.
      lines(['1930', 25_000, 0], ['1229', 10_000, 0], ['1220', 0, 30_000], ['3973', 0, 5_000]),
      pair('7832', '1229', 8_000), // depreciation
      pair('7811', '1019', 2_000),
      lines(['1930', 45_000, 0], ['1310', 0, 40_000], ['8020', 0, 5_000]), // subsidiary shares sold
      pair('1380', '1930', 15_000), // loan to another company
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.investering_immateriella).toBe(-20_000)
    expect(a.forsaljning_immateriella).toBe(0)
    expect(a.investering_materiella).toBe(-50_000)
    expect(a.forsaljning_materiella).toBe(25_000)
    expect(a.investering_finansiella).toBe(-15_000)
    expect(a.forsaljning_finansiella).toBe(45_000)
    expect(result.current.justeringar.avskrivningar_nedskrivningar).toBe(10_000)
    expect(result.current.justeringar.realisationsresultat).toBe(-5_000)
    // Rörelseresultat is the resultaträkning's: the gain is in it, then reversed.
    expect(a.rorelseresultat).toBe(-5_000)
  })

  it('shows koncernbidrag paid in the verifikat as financing, gross by direction', async () => {
    const opening = lines(['1930', 100_000, 0], ['2091', 0, 100_000])
    const result = await statement([
      pair('1930', '8820', 40_000), // received from the parent, straight to the bank
      pair('8830', '1930', 15_000), // given to a subsidiary, paid
      pair('1930', '3001', 10_000),
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.erhallna_koncernbidrag).toBe(40_000)
    expect(a.lamnade_koncernbidrag).toBe(-15_000)
    expect(a.kassaflode_lopande).toBe(10_000)
    expect(a.kassaflode_finansiering).toBe(25_000)
  })

  it('reads a koncernbidrag by the cash lines of its verifikat: a bank fee beside it does not make it unpaid', async () => {
    const opening = lines(['1930', 100_000, 0], ['2091', 0, 100_000])
    const result = await statement([
      lines(['1930', 39_900, 0], ['6570', 100, 0], ['8820', 0, 40_000]),
      lines(['8830', 15_000, 0], ['6570', 50, 0], ['1930', 0, 15_050]),
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.erhallna_koncernbidrag).toBe(40_000)
    expect(a.lamnade_koncernbidrag).toBe(-15_000)
    expect(a.rorelseresultat).toBe(-150)
    expect(a.ovriga_poster).toBe(0)
    expect(result.current.unclassified_accounts).toEqual([])
  })

  it('leaves out a koncernbidrag still owed at the end of the year, with its claim (kapitel 7 kommentar)', async () => {
    const opening = lines(['1930', 100_000, 0], ['2091', 0, 100_000])
    const result = await statement([
      pair('1660', '8820', 50_000), // received, booked at year end, not paid
      pair('8830', '2860', 20_000), // given, booked at year end, not paid
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.erhallna_koncernbidrag).toBe(0)
    expect(a.lamnade_koncernbidrag).toBe(0)
    expect(a.forandring_rorelsefordringar).toBe(0)
    expect(a.forandring_rorelseskulder).toBe(0)
    expect(a.arets_kassaflode).toBe(0)
    expect(result.current.unclassified_accounts).toEqual([])
  })

  it('reads a koncernbidrag received and one given in the same verifikat apart: neither pays the other', async () => {
    const opening = lines(['1930', 100_000, 0], ['2091', 0, 100_000])
    const report = (entries: Entry[]) =>
      generateKassaflodesanalysWithStatement(makeClient([{ ...CURRENT, opening, entries }]), 'company-1', CURRENT.id)
    const together = await report([
      lines(['1660', 50_000, 0], ['8820', 0, 50_000], ['8830', 50_000, 0], ['2860', 0, 50_000]),
    ])
    const apart = await report([pair('1660', '8820', 50_000), pair('8830', '2860', 50_000)])

    const a = together.statement.current.amounts
    expectConsistent(together.statement.current)
    expect(a.erhallna_koncernbidrag).toBe(0)
    expect(a.lamnade_koncernbidrag).toBe(0)
    expect(a.arets_kassaflode).toBe(0)
    expect(together.statement.current.amounts).toEqual(apart.statement.current.amounts)
    expect(together.finansierings).toEqual(apart.finansierings)
    expect(together.lopande).toEqual(apart.lopande)
    expect(together.finansierings.koncernbidrag).toBe(0)
  })

  it('reads a group claim moved to another claim account without a payment as settled: it follows a claim on its own account', async () => {
    // Deliberate, as with a claim account shared with other receivables:
    // 1660 is back at zero at the end of the year, so the koncernbidrag
    // reads as paid on it, and the claim on 1680 as a receivable that grew.
    // Årets kassaflöde is the same either way.
    const fixtures: PeriodFixture[] = [{
      ...CURRENT,
      opening: lines(['1930', 100_000, 0], ['2091', 0, 100_000]),
      entries: [
        pair('1660', '8820', 50_000), // koncernbidrag received, booked on the group claim
        pair('1680', '1660', 50_000), // the claim moved to another account, no payment
      ],
    }]
    const report = await generateKassaflodesanalysWithStatement(makeClient(fixtures), 'company-1', CURRENT.id)
    const a = report.statement.current.amounts
    expectConsistent(report.statement.current)
    expect(a.erhallna_koncernbidrag).toBe(50_000)
    expect(a.forandring_rorelsefordringar).toBe(-50_000)
    expect(a.kassaflode_finansiering).toBe(50_000)
    expect(a.kassaflode_lopande).toBe(-50_000)
    expect(a.arets_kassaflode).toBe(0)
    expect(report.finansierings.koncernbidrag).toBe(50_000)
    expect(report.lopande.delta_kortfristiga_fordringar).toBe(-50_000)
  })

  it('counts a koncernbidrag paid in part in its verifikat, and the rest once its claim is settled within the year', async () => {
    const opening = lines(['1930', 100_000, 0], ['2091', 0, 100_000])
    const partly = await statement([lines(['1930', 20_000, 0], ['1660', 30_000, 0], ['8820', 0, 50_000])], opening)
    expectConsistent(partly.current)
    expect(partly.current.amounts.erhallna_koncernbidrag).toBe(20_000)
    expect(partly.current.amounts.forandring_rorelsefordringar).toBe(0)
    expect(partly.current.unclassified_accounts).toEqual([])

    const settled = await statement([
      lines(['1930', 20_000, 0], ['1660', 30_000, 0], ['8820', 0, 50_000]),
      pair('1930', '1660', 30_000), // the rest, paid later in the year
      pair('2360', '1930', 10_000), // a long-term group debt repaid: not a koncernbidrag
    ], lines(['1930', 100_000, 0], ['2360', 0, 10_000], ['2091', 0, 90_000]))
    expectConsistent(settled.current)
    expect(settled.current.amounts.erhallna_koncernbidrag).toBe(50_000)
    expect(settled.current.amounts.forandring_rorelsefordringar).toBe(0)
    expect(settled.current.amounts.amortering_lan).toBe(-10_000)
  })

  it('shows a group claim settled in the year as koncernbidrag received, up to the year\'s koncernbidrag', async () => {
    const opening = lines(['1930', 100_000, 0], ['1660', 30_000, 0], ['2091', 0, 130_000])
    const result = await statement([
      pair('1930', '1660', 30_000), // last year's koncernbidrag received
      pair('1660', '8820', 50_000), // this year's, booked at year end, not paid
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    // The claim grew by 20 000 over the year: that much of the 50 000 is
    // still owed; the 30 000 that came in on it is shown as received.
    expect(a.erhallna_koncernbidrag).toBe(30_000)
    expect(a.forandring_rorelsefordringar).toBe(0)
    expect(a.arets_kassaflode).toBe(30_000)
  })

  it('reads a payment on a claim account that also holds other receivables as settling those before the koncernbidrag', async () => {
    // Deliberate: the books do not show which receivable a payment on a
    // shared account settles, and chapter 7 does not place it. The claim
    // grew by 100 000, so the whole koncernbidrag reads as still owed and
    // the 50 000 that came in as paying the invoice. Read the other way the
    // lines would be +50 000 in finansiering and -100 000 in
    // rörelsefordringar; årets kassaflöde and the totals are the same.
    const fixtures: PeriodFixture[] = [{
      ...CURRENT,
      opening: lines(['1930', 100_000, 0], ['2091', 0, 100_000]),
      entries: [
        pair('1660', '8820', 50_000), // koncernbidrag received, booked on the group claim
        pair('1930', '1660', 50_000), // a payment on the claim
        pair('1660', '3001', 100_000), // a group invoice on the same account, open at year end
      ],
    }]
    const report = await generateKassaflodesanalysWithStatement(makeClient(fixtures), 'company-1', CURRENT.id)
    const a = report.statement.current.amounts
    expectConsistent(report.statement.current)
    expect(a.erhallna_koncernbidrag).toBe(0)
    expect(a.forandring_rorelsefordringar).toBe(-50_000)
    expect(a.kassaflode_lopande).toBe(50_000)
    expect(a.kassaflode_finansiering).toBe(0)
    expect(a.arets_kassaflode).toBe(50_000)
    expect(report.finansierings.koncernbidrag).toBe(0)
    expect(report.lopande.delta_kortfristiga_fordringar).toBe(-50_000)
  })

  it('leaves out a koncernbidrag booked against a long-term group debt, and keeps it out of upptagna lån', async () => {
    const opening = lines(['1930', 100_000, 0], ['2091', 0, 100_000])
    const result = await statement([pair('8830', '2360', 60_000), pair('1930', '2350', 25_000)], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.lamnade_koncernbidrag).toBe(0)
    expect(a.upptagna_lan).toBe(25_000)
    expect(a.amortering_lan).toBe(0)
  })

  it('names the likvida medel accounts that hold a balance', async () => {
    const opening = lines(['1930', 100_000, 0], ['1950', 20_000, 0], ['1974', 5_000, 0], ['2091', 0, 125_000])
    const result = await statement([pair('1940', '1930', 10_000), pair('1930', '1950', 20_000)], opening)

    expectConsistent(result.current)
    expect(result.current.likvida_medel.accounts).toEqual(['1930', '1940', '1950'])
  })

  it('reports the exchange difference on likvida medel outside the three categories (7.13)', async () => {
    const opening = lines(['1980', 100_000, 0], ['1930', 50_000, 0], ['2091', 0, 150_000])
    const result = await statement([
      pair('1980', '8331', 3_000), // currency account revalued at balansdagen
      lines(['1930', 20_500, 0], ['1980', 0, 20_000], ['3960', 0, 500]), // currency exchanged at a gain
      pair('1930', '3001', 10_000),
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.kursdifferens_likvida_medel).toBe(3_500)
    expect(a.rorelseresultat).toBe(10_500)
    expect(result.current.justeringar.orealiserade_kursdifferenser).toBe(-500)
    expect(a.forandring_rorelsefordringar).toBe(0)
    expect(a.arets_kassaflode).toBe(10_000)
  })

  it('keeps a revaluation of a receivable in working capital, not in the kursdifferens', async () => {
    const opening = lines(['1510', 10_000, 0], ['1930', 5_000, 0], ['2091', 0, 15_000])
    const result = await statement([pair('1510', '3960', 400), lines(['1930', 10_400, 0], ['1510', 0, 10_400])], opening)

    expectConsistent(result.current)
    expect(result.current.amounts.kursdifferens_likvida_medel).toBe(0)
    expect(result.current.amounts.kassaflode_lopande).toBe(10_400)
  })

  it('leaves spärrade bankmedel out of likvida medel and counts a koncernkonto from 2026 (7.4)', async () => {
    const opening = lines(['1930', 100_000, 0], ['1960', 40_000, 0], ['2091', 0, 140_000])
    const entries = [pair('1974', '1930', 25_000), pair('1960', '1930', 10_000)]

    const from2026 = await statement(entries, opening)
    expectConsistent(from2026.current)
    expect(from2026.current.likvida_medel.definition.koncernkonto_included).toBe(true)
    // Not disponibla (7.4 b): a placement outside likvida medel, investing (7.6).
    expect(from2026.current.amounts.forandring_kortfristiga_placeringar).toBe(-25_000)
    expect(from2026.current.amounts.forandring_rorelsefordringar).toBe(0)
    expect(from2026.current.likvida_medel.ub).toEqual({
      kassamedel: 0, bank: 65_000, kortfristiga_placeringar: 0, koncernkonto: 50_000, total: 115_000,
    })

    const before2026 = await statement(entries, opening, { period: PREVIOUS })
    expectConsistent(before2026.current)
    expect(before2026.current.likvida_medel.definition.koncernkonto_included).toBe(false)
    expect(before2026.current.amounts.likvida_medel_ib).toBe(100_000)
    expect(before2026.current.amounts.forandring_rorelsefordringar).toBe(-10_000)
  })

  it('counts an account the caller adds as likvida medel (a klientmedelskonto, 38.16)', async () => {
    const opening = lines(['1930', 10_000, 0], ['1689', 90_000, 0], ['2091', 0, 100_000])
    const result = await statement([pair('1689', '1930', 5_000), pair('1689', '3001', 2_000)], opening, {
      extraLikvidaMedelAccounts: ['1689'],
    })

    expectConsistent(result.current)
    expect(result.current.amounts.likvida_medel_ib).toBe(100_000)
    expect(result.current.amounts.likvida_medel_ub).toBe(102_000)
    expect(result.current.amounts.forandring_rorelsefordringar).toBe(0)
  })

  it('adds the previous year as the comparative column (3.5)', async () => {
    const previous: PeriodFixture = {
      ...PREVIOUS,
      entries: [pair('1930', '3001', 70_000), pair('5010', '1930', 20_000)],
      opening: lines(['1930', 10_000, 0], ['2091', 0, 10_000]),
    }
    const result = await statement([pair('1930', '3001', 30_000)], lines(['1930', 60_000, 0], ['2091', 0, 60_000]), {
      includePreviousYear: true, previous,
    })

    expect(result.previous_status).toBe('included')
    expectConsistent(result.previous!)
    expect(result.previous!.period_start).toBe('2025-01-01')
    expect(result.previous!.amounts.rorelseresultat).toBe(50_000)
    expect(result.previous!.amounts.likvida_medel_ub).toBe(60_000)
    expect(result.current.amounts.likvida_medel_ib).toBe(60_000)
  })

  it('says why there is no comparative column', async () => {
    const opening = lines(['1930', 10_000, 0], ['2091', 0, 10_000])
    expect((await statement([], opening)).previous_status).toBe('not_requested')
    expect((await statement([], opening, { includePreviousYear: true })).previous_status).toBe('no_previous_period')
    const onlyOpening: PeriodFixture = { ...PREVIOUS, entries: [], opening }
    const result = await statement([], opening, { includePreviousYear: true, previous: onlyOpening })
    expect(result.previous_status).toBe('no_activity')
    expect(result.previous).toBeNull()
  })

  it('maps the BAS financial items around the interest accounts to their resultaträkning post (K3 Exempel 1)', async () => {
    const opening = lines(['1930', 100_000, 0], ['2350', 0, 50_000], ['2091', 0, 50_000])
    const result = await statement([
      pair('1930', '8390', 1_000), // övriga finansiella intäkter
      pair('8255', '1930', 300), // avkastningsskatt: not an income tax (29.2 kommentar)
      pair('8490', '1930', 200), // övriga skuldrelaterade poster
      pair('2350', '8491', 5_000), // ackord on a bank loan: the debt falls without a payment
    ], opening)

    const a = result.current.amounts
    expectConsistent(result.current)
    expect(a.erhallen_ranta).toBe(700)
    expect(a.erlagd_ranta).toBe(-200)
    expect(a.betald_inkomstskatt).toBe(0)
    expect(a.ovriga_finansiella_poster).toBe(0)
    expect(a.amortering_lan).toBe(0)
    expect(a.upptagna_lan).toBe(0)
    expect(a.arets_kassaflode).toBe(500)
    expect(result.current.unclassified_accounts).toEqual([])
  })

  describe('transactions without a payment (K3 kapitel 7, kommentaren)', () => {
    const opening = lines(
      ['1930', 500_000, 0], ['1110', 1_000_000, 0], ['2081', 0, 100_000], ['2350', 0, 400_000], ['2086', 0, 80_000], ['2091', 0, 920_000],
    )
    const paid = pair('2898', '1930', 30_000)
    const base = [pair('1930', '3001', 50_000), pair('2098', '2898', 30_000), paid]

    it.each<[string, Entry[]]>([
      ['an uppskrivning with its uppskjuten skatt', [pair('1110', '2085', 140_000), pair('2085', '2240', 28_840)]],
      ['an uppskrivning booked net of uppskjuten skatt', [lines(['1110', 140_000, 0], ['2085', 0, 111_160], ['2240', 0, 28_840])]],
      ['a fondemission from the reservfond', [pair('2086', '2081', 80_000)]],
      ['an uppskrivning used for a fondemission', [pair('1110', '2081', 200_000)]],
      ['an apportemission', [lines(['1310', 250_000, 0], ['2081', 0, 50_000], ['2097', 0, 200_000])]],
      ['a debt converted to equity', [pair('2350', '2081', 100_000)]],
      ['an asset taken over with its debt', [pair('1220', '2350', 90_000)]],
      ['a dividend left in the company as a tillskott', [pair('2091', '2898', 50_000), pair('2898', '2093', 50_000)]],
      ['a dividend set off against new shares', [pair('2091', '2898', 50_000), lines(['2898', 50_000, 0], ['2081', 0, 10_000], ['2097', 0, 40_000])]],
      ['a fondemission decided in one verifikat with a dividend', [lines(['2091', 130_000, 0], ['2081', 0, 100_000], ['2898', 0, 30_000]), pair('2898', '2098', 30_000)]],
      ['an earlier tillskott moved to balanserat resultat', [pair('2093', '2091', 60_000)]],
      ['one that was reversed', [pair('1110', '2085', 140_000), { lines: pair('2085', '1110', 140_000), reverses: 3 }]],
    ])('leaves out %s', async (_case, entries) => {
      const without = await statement(base, opening)
      const result = await statement([...base, ...entries], opening)
      expectConsistent(result.current)
      expect(result.current.amounts).toEqual(without.current.amounts)
      expect(result.current.amounts.utbetald_utdelning).toBe(-30_000)
    })

    it('leaves them out of the summary and the comparison year too', async () => {
      const entries = [...base, pair('1110', '2085', 140_000)]
      const fixtures: PeriodFixture[] = [{ ...CURRENT, opening, entries }, { ...PREVIOUS, opening, entries }]
      const report = await generateKassaflodesanalysWithStatement(makeClient(fixtures), 'company-1', CURRENT.id, { includePreviousYear: true })
      expect(report.finansierings.utdelningar).toBe(-30_000)
      expect(report.investerings.forvarv_anlaggningar).toBe(0)
      expect(report.reconciliation.is_reconciled).toBe(true)
      expect(report.statement.previous?.amounts.utbetald_utdelning).toBe(-30_000)
      expect(report.statement.previous?.amounts.investering_materiella).toBe(0)
    })

    it('still shows the payments beside them: an uppskriven asset bought, and a loan taken and repaid', async () => {
      const result = await statement([
        ...base, pair('1110', '2085', 140_000), pair('1110', '1930', 70_000), pair('1930', '2350', 25_000), pair('2350', '1930', 10_000),
      ], opening)
      expectConsistent(result.current)
      expect(result.current.amounts).toMatchObject({
        investering_materiella: -70_000, upptagna_lan: 25_000, amortering_lan: -10_000, utbetald_utdelning: -30_000,
      })
    })

    it('reads a verifikat that also moves likvida medel or a working-capital account as booked', async () => {
      const partlyPaid = await statement([lines(['1220', 100_000, 0], ['2350', 0, 80_000], ['1930', 0, 20_000])], opening)
      expect(partlyPaid.current.amounts).toMatchObject({ investering_materiella: -100_000, upptagna_lan: 80_000 })
      const invoiced = await statement([lines(['1220', 100_000, 0], ['2641', 25_000, 0], ['2440', 0, 125_000])], opening)
      expect(invoiced.current.amounts).toMatchObject({ investering_materiella: -100_000, forandring_rorelseskulder: 100_000 })
    })

    it('reads a loan paid in and spent in one verifikat as paid, though the bank lines cancel out', async () => {
      const result = await statement([[...pair('1930', '2350', 100_000), ...pair('1220', '1930', 100_000)]], opening)
      expectConsistent(result.current)
      expect(result.current.amounts).toMatchObject({ upptagna_lan: 100_000, investering_materiella: -100_000 })
    })

    it.each<[string, Entry[], Partial<Record<KassaflodesanalysLineKey, number>>]>([
      ['repaid aktiekapital', [pair('2081', '2898', 50_000), pair('2898', '1930', 50_000)], { nyemission: -50_000, utbetald_utdelning: 0 }],
      ['a repaid tillskott', [pair('2093', '2898', 50_000), pair('2898', '1930', 50_000)], { erhallna_aktieagartillskott: -50_000, utbetald_utdelning: 0 }],
      ['a tillskott claimed before it is paid', [pair('1690', '2093', 50_000), pair('1930', '1690', 50_000)], { erhallna_aktieagartillskott: 50_000, nyemission: 0 }],
      ['a dividend out of the överkursfond', [lines(['2097', 40_000, 0], ['2098', 60_000, 0], ['2091', 0, 40_000], ['2898', 0, 60_000]), pair('2898', '1930', 60_000)], { nyemission: 0, utbetald_utdelning: -60_000 }],
    ])('gives %s its own line, though its debt or claim is booked first', async (_case, entries, expected) => {
      const result = await statement(entries, opening)
      expectConsistent(result.current)
      expect(result.current.amounts).toMatchObject(expected)
    })

    it('reads a payment by the account it was moved to, the same day in any order, and an asset bought on a loan repaid later by the loan', async () => {
      const uttag = await statement([pair('2013', '1930', 50_000), pair('1220', '2013', 50_000)], opening)
      expect(uttag.current.amounts).toMatchObject({ investering_materiella: -50_000, utbetald_utdelning: 0 })
      const loan = await statement([pair('2350', '1930', 50_000), pair('1220', '2350', 50_000)], opening)
      expect(loan.current.amounts).toMatchObject({ investering_materiella: -50_000 })
      const paidInParts = await statement([pair('2013', '1930', 20_000), pair('2013', '1930', 30_000), pair('1220', '2013', 40_000)], opening)
      expect(paidInParts.current.amounts).toMatchObject({ investering_materiella: -40_000, utbetald_utdelning: -10_000 })
      const movedFirst = await statement([pair('1220', '2350', 50_000), pair('2350', '1930', 50_000)], opening)
      expect(movedFirst.current.amounts).toMatchObject({ investering_materiella: -50_000 })
      const movedTwice = await statement([
        pair('2350', '1930', 50_000),
        { lines: pair('2417', '2350', 50_000), date: '2026-02-01' },
        { lines: pair('1220', '2417', 50_000), date: '2026-03-01' },
      ], opening)
      expect(movedTwice.current.amounts).toMatchObject({ investering_materiella: -50_000 })
      const repaid = await statement(
        [pair('1220', '2350', 50_000), { lines: pair('2350', '1930', 50_000), date: '2026-03-01' }], opening,
      )
      expect(repaid.current.amounts).toMatchObject({ investering_materiella: 0, upptagna_lan: 0, amortering_lan: -50_000 })
    })

    it('leaves them out of the parts of a line as well: an apportemission beside a sale', async () => {
      const post = (account: string) => ({ 1310: 'AndelarKoncernforetag', 1350: 'AndraLangfristigaVardepappersinnehav' })[account.slice(0, 4)] ?? null
      const holdings = lines(['1310', 200_000, 0], ['2091', 0, 200_000])
      const sale = lines(['1930', 140_000, 0], ['1310', 0, 100_000], ['8020', 0, 40_000])
      const paidFor = await statement([sale], holdings, { detailsByPost: post })
      const result = await statement([sale, pair('1350', '2081', 60_000)], holdings, { detailsByPost: post })
      expectConsistent(result.current)
      expect(paidFor.current.details).toMatchObject({ avyttring_andelar_koncernforetag: 140_000 })
      expect(result.current.details).toEqual(paidFor.current.details)
    })

    it.each([
      ['1336', '8121', 'another holding fell: the payment may be for it', {}],
      ['1310', '8121', 'another holding fell: the payment may be for it', {}],
      ['1310', '8020', 'the holding the account names fell', { avyttring_andelar_koncernforetag: 25_000 }],
    ])('remembers that %s left the books for a loan when a payment stands on %s alone: %s', async (sold, account, _why, parts) => {
      const post = (of: string) => ({
        1310: 'AndelarKoncernforetag',
        1331: 'AndelarIntresseforetagGemensamtStyrdaForetag',
        1336: 'AgarintressenOvrigaForetag',
      })[of] ?? null
      const holdings = lines(['1310', 200_000, 0], ['1331', 200_000, 0], ['1336', 200_000, 0], ['2091', 0, 600_000])
      const { current } = await statement([pair('2350', sold, 100_000), pair('1930', account, 25_000)], holdings, { detailsByPost: post })
      expectConsistent(current)
      expect(current.amounts).toMatchObject({ investering_finansiella: 0, forsaljning_finansiella: 25_000 })
      const { avyttring_andelar_koncernforetag, avyttring_andelar_intresseforetag } = current.details ?? {}
      expect({ avyttring_andelar_koncernforetag, avyttring_andelar_intresseforetag }).toEqual({
        avyttring_andelar_koncernforetag: undefined,
        avyttring_andelar_intresseforetag: 'avyttring_andelar_koncernforetag' in parts ? 0 : undefined,
        ...parts,
      })
    })

    it('does not count an IB verifikat the period does not point at as a transaction of the year', async () => {
      const entries = [lines(['1310', 50_000, 0], ['2081', 0, 25_000], ['2091', 0, 25_000]), pair('1930', '2350', 40_000), pair('1310', '1930', 30_000)]
      const report = await generateKassaflodesanalysWithStatement(
        makeClient([{ ...CURRENT, entries, unlinkedOpeningEntry: 0 }]), 'company-1', CURRENT.id,
      )
      expectConsistent(report.statement.current)
      expect(report.statement.current.amounts).toMatchObject({
        investering_finansiella: -30_000, upptagna_lan: 40_000, nyemission: 0, utbetald_utdelning: 0,
      })
    })
  })

  it('puts a financial item outside every BAS range in övriga finansiella poster', async () => {
    const opening = lines(['1930', 10_000, 0], ['2091', 0, 10_000])
    const result = await statement([pair('1930', '8710', 400)], opening)

    expectConsistent(result.current)
    expect(result.current.amounts.ovriga_finansiella_poster).toBe(400)
  })

  it('agrees with the summary on koncernbidrag: financing, paid only', async () => {
    const opening = lines(['1930', 100_000, 0], ['2091', 0, 100_000])
    const fixtures: PeriodFixture[] = [{
      ...CURRENT,
      opening,
      entries: [
        lines(['1930', 39_900, 0], ['6570', 100, 0], ['8820', 0, 40_000]),
        pair('8830', '2860', 20_000), // still owed at year end
        pair('8830', '1930', 5_000),
      ],
    }]
    const report = await generateKassaflodesanalysWithStatement(makeClient(fixtures), 'company-1', CURRENT.id)
    const a = report.statement.current.amounts
    expect(report.lopande.koncernbidrag).toBe(0)
    expect(report.finansierings.koncernbidrag).toBe(35_000)
    expect(round(a.erhallna_koncernbidrag + a.lamnade_koncernbidrag)).toBe(35_000)
    expect(report.lopande.delta_kortfristiga_skulder).toBe(0)
    expect(report.lopande.ovriga_poster).toBe(0)
    expect(report.unclassified_accounts).toEqual([])
  })

  it('adds up to the change in likvida medel for any balanced ledger', async () => {
    let seed = 20261026
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const POOL = [
      '1010', '1019', '1110', '1119', '1180', '1220', '1229', '1310', '1318', '1370', '1380', '1389', '1460',
      '1510', '1630', '1640', '1660', '1690', '1740', '1760', '1810', '1910', '1930', '1950', '1960', '1974',
      '1980', '2081', '2091', '2093', '2098', '2099', '2126', '2220', '2240', '2330', '2350', '2417', '2440',
      '2480', '2510', '2512', '2611', '2641', '2841', '2862', '2898', '2960', '3001', '3960', '3973',
      '5010', '6996', '7010', '7732', '7832', '7960', '7973', '8012', '8016', '8020', '8222', '8255',
      '8311', '8331', '8350', '8390', '8410', '8412', '8436', '8480', '8490', '8491', '8811', '8820', '8830',
      '8910', '8940', '8999', '9999',
    ]
    const pick = () => POOL[Math.floor(random() * POOL.length)]
    const amount = () => Math.max(0.01, round(random() * 100_000))

    for (let iteration = 0; iteration < 150; iteration++) {
      const opening: Line[] = []
      for (let i = Math.floor(random() * 6); i > 0; i--) {
        const account = pick()
        if (!/^[12]/.test(account)) continue
        opening.push(random() < 0.5 ? { account, debit: amount(), credit: 0 } : { account, debit: 0, credit: amount() })
      }
      const openingNet = round(opening.reduce((sum, line) => sum + line.debit - line.credit, 0))
      if (openingNet !== 0) {
        opening.push({ account: '2091', debit: openingNet < 0 ? -openingNet : 0, credit: openingNet > 0 ? openingNet : 0 })
      }
      const entries: Entry[] = []
      for (let e = 1 + Math.floor(random() * 20); e > 0; e--) {
        const entry: Line[] = []
        for (let l = 1 + Math.floor(random() * 3); l > 0; l--) {
          entry.push(random() < 0.5 ? { account: pick(), debit: amount(), credit: 0 } : { account: pick(), debit: 0, credit: amount() })
        }
        const net = round(entry.reduce((sum, line) => sum + line.debit - line.credit, 0))
        if (net === 0) continue
        entry.push({ account: pick(), debit: net < 0 ? -net : 0, credit: net > 0 ? net : 0 })
        entries.push(entry)
      }
      const result = await statement(entries, opening, iteration % 2 ? { period: PREVIOUS } : {})
      expectConsistent(result.current)
      // Only an account outside every range; every BAS financial item has its line.
      for (const account of result.current.unclassified_accounts) expect(account).toBe('9999')
      expect(result.current.amounts.ovriga_finansiella_poster).toBe(0)
    }
  })
})

describe('the parts of its lines, on request', () => {
  const detailsByPost = (account: string) => k3BrPostForAccount(account, 'aktiebolag')
  const opening = lines(['1320', 500, 0], ['1930', 1_000, 0], ['2091', 0, 1_500])
  const previous: PeriodFixture = { ...PREVIOUS, entries: [pair('1310', '1930', 40)], opening: pair('1930', '2091', 1_040) }
  /** The verifikat read, by fiscal period: once per page of journal_entries. */
  async function reportOf(entries: Entry[], options: KassaflodesanalysOptions) {
    const client = makeClient([{ ...CURRENT, entries, opening }, previous])
    const { statement } = await generateKassaflodesanalysWithStatement(client, 'company-1', CURRENT.id, options)
    const read = vi.mocked(client.from).mock.calls.filter(([table]) => table === 'journal_entry_lines').length
    return { statement, read }
  }

  it('come with both years, the lines as without them', async () => {
    const entries = [pair('1310', '1930', 70), pair('1510', '3001', 20)]
    const plain = await reportOf(entries, { includePreviousYear: true })
    const split = await reportOf(entries, { includePreviousYear: true, detailsByPost })
    expect(split.statement.current.details).toMatchObject({ forvarv_andelar_koncernforetag: -70, forandring_kundfordringar: -20 })
    expect(split.statement.previous!.details).toMatchObject({ forvarv_andelar_koncernforetag: -40 })
    expect(plain.statement.current).not.toHaveProperty('details')
    expect(plain.statement.previous).not.toHaveProperty('details')
    for (const year of ['current', 'previous'] as const) {
      const { details: _details, ...lineAmounts } = split.statement[year]!
      expect(lineAmounts).toEqual(plain.statement[year])
    }
    // No result on a holding: no verifikat read for the parts.
    expect(split.read).toBe(plain.read)
  })

  it.each(['8230', '8220'])('read the verifikat when only a part needs them, for a result on %s', async (result) => {
    // Neither account names lån till koncernföretag alone; the verifikat does.
    const entries = [lines(['1930', 110, 0], ['1320', 0, 100], [result, 0, 10])]
    const plain = await reportOf(entries, {})
    const split = await reportOf(entries, { detailsByPost })
    expect(split.statement.current.details).toMatchObject({ amorteringar_koncernforetag: 110, avyttring_ovriga_finansiella: 0 })
    expect(split.statement.current.amounts).toEqual(plain.statement.current.amounts)
    expect([plain.read, split.read]).toEqual([0, 1])
  })
})
