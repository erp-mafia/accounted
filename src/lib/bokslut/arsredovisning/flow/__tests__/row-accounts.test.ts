import { describe, expect, it } from 'vitest'
import { roundOre, sumOre } from '@/lib/money'
import {
  K2_BR_MAPPINGS,
  K2_BR_MAPPINGS_EKONOMISK_FORENING,
  mapTrialBalancesToK2,
  type K2LegalForm,
  type TrialBalancePair,
  type TrialBalanceRowLike,
} from '@/lib/bokslut/ixbrl/k2-mapper'
import { toK3Presentation } from '../../k3-presentation'
import { buildBrRows, buildRrRows } from '../../statement-rows'
import type { StatementRow } from '../../types'
import {
  annualReportRowAccounts,
  type AnnualReportRowAccounts,
  type RowAccounts,
  type RowAccountsInput,
  type RowAccountsList,
} from '../row-accounts'

type Row = [account: string, name: string, debit: number, credit: number]

function tb(rows: Row[]): TrialBalanceRowLike[] {
  return rows.map(([account_number, account_name, debit, credit]) => ({
    account_number,
    account_name,
    closing_debit: debit,
    closing_credit: credit,
    period_debit: debit,
    period_credit: credit,
  }))
}

const credit = (rows: readonly TrialBalanceRowLike[]) => sumOre(rows.map((row) => roundOre(row.closing_credit - row.closing_debit)))

/** The balancing Balanserat resultat of a set of rows, so the year's trial balance ties. */
function retained(rows: readonly TrialBalanceRowLike[]): TrialBalanceRowLike[] {
  const net = roundOre(-credit(rows))
  return net === 0 ? [] : tb([['2091', 'Balanserad vinst eller förlust', net < 0 ? -net : 0, net > 0 ? net : 0]])
}

/** A year closed in the books: the result booked on 2099, the result accounts zeroed. */
function closedYear(income: Row[], balances: Row[]): TrialBalancePair {
  const preClosing = tb(income)
  const result = credit(preClosing)
  const rows = [...tb(balances), ...tb([['2099', 'Årets resultat', result < 0 ? -result : 0, result > 0 ? result : 0]])]
  return { preClosing, full: [...rows, ...retained(rows)] }
}

/** A year with no closing entry: the result still on the result accounts, 2099 holding only what it carried in. */
function openYear(income: Row[], balances: Row[], carriedIn = 0): TrialBalancePair {
  const result = tb(income)
  const carried: TrialBalanceRowLike[] = carriedIn
    ? [{ account_number: '2099', account_name: 'Årets resultat', closing_debit: 0, closing_credit: carriedIn, period_debit: 0, period_credit: 0 }]
    : []
  const rows = [...tb(balances), ...carried, ...result]
  const full = [...rows, ...retained(rows)]
  return { preClosing: full, full }
}

const INCOME: Row[] = [
  ['3041', 'Försäljning tjänster 25 %', 0, 1482000.4],
  ['3051', 'Försäljning varor 25 %', 0, 52310.15],
  ['3990', 'Övriga ersättningar och intäkter', 0, 1250],
  ['4010', 'Inköp material och varor', 96400.25, 0],
  ['5010', 'Lokalhyra', 144000, 0],
  ['5420', 'Programvaror', 38600.6, 0],
  ['6110', 'Kontorsmateriel', 12300.45, 0],
  ['6570', 'Bankkostnader', 2900, 0],
  ['7210', 'Löner till tjänstemän', 504000, 0],
  ['7510', 'Arbetsgivaravgifter', 158356.8, 0],
  ['7832', 'Avskrivningar på inventarier', 24000, 0],
  ['8310', 'Ränteintäkter', 0, 3100.15],
  ['8410', 'Räntekostnader', 1200.3, 0],
  ['8910', 'Skatt på årets resultat', 115301.4, 0],
]

const BALANCES: Row[] = [
  ['1220', 'Inventarier', 120000, 0],
  ['1229', 'Ackumulerade avskrivningar på inventarier', 0, 48000],
  ['1510', 'Kundfordringar', 186250.6, 0],
  ['1630', 'Skattekonto', 2140.35, 0],
  ['1710', 'Förutbetalda hyreskostnader', 12000, 0],
  ['1930', 'Företagskonto', 742300.45, 0],
  ['2081', 'Aktiekapital', 0, 25000],
  ['2440', 'Leverantörsskulder', 0, 41800.2],
  ['2512', 'Beräknad inkomstskatt', 0, 5669],
  ['2650', 'Redovisningskonto för moms', 0, 57300.65],
  ['2710', 'Personalskatt', 0, 12600],
  ['2920', 'Upplupna semesterlöner', 0, 21400.4],
]

/** The same company a year earlier, at a smaller scale. */
function scaled(rows: Row[], factor: number): Row[] {
  return rows.map(([account, name, debit, credit]) => [account, name, roundOre(debit * factor), roundOre(credit * factor)])
}

/** The report as buildArsredovisningReport builds its statements from these trial balances. */
function report(
  current: TrialBalancePair,
  previous: TrialBalancePair | null,
  options: { legalForm?: K2LegalForm; currentYearOpen?: boolean; framework?: 'k2' | 'k3' } = {},
): RowAccountsInput {
  const mapping = mapTrialBalancesToK2(current, previous, { legalForm: options.legalForm, currentYearOpen: options.currentYearOpen })
  const k3 = options.framework === 'k3'
  const presented = k3 ? toK3Presentation(mapping, current, previous) : mapping
  const br = buildBrRows(presented)
  return {
    data: {
      company: {
        name: 'Exempelbolaget',
        org_number: '559123-4567',
        entity_type: options.legalForm === 'ekonomisk_forening' ? 'ekonomisk_forening' : 'aktiebolag',
        registered_office: 'Stockholm',
      },
      resultatrakning: buildRrRows(presented),
      balansrakning: {
        assets: br.assets,
        total_assets: 0,
        total_assets_previous: null,
        equity_liabilities: br.equityLiabilities,
        total_equity_liabilities: 0,
        total_equity_liabilities_previous: null,
      },
      accounting_framework: k3 ? 'k3' : 'k2',
    },
    mapping,
    trialBalances: { current, previous },
  }
}

type Field = 'current' | 'previous'

function lines(entry: RowAccounts, field: Field): number {
  return sumOre([...entry.accounts.map((line) => line[field] ?? 0), entry.income_statement_result?.[field] ?? 0])
}

/**
 * Every post the report prints is the sum of the lines behind it: within the
 * mapper's rounding (each post to whole kronor, plus the krona of residual
 * smoothing it may add; a K3 carve-out rounds once more), and to the öre with
 * the rounding line.
 */
function expectEveryPostTies(input: RowAccountsInput, result: AnnualReportRowAccounts, limit = 1.5) {
  forEachPost(input, result, (row, found) => {
    for (const field of ['current', 'previous'] as const) {
      const printed = row[field]
      if (printed === null) continue
      const sum = lines(found, field)
      expect(Math.abs(printed - sum)).toBeLessThanOrEqual(limit)
      expect(roundOre(sum + (found.rounding[field] ?? 0))).toBe(printed || 0)
    }
    expect(found.ties).toBe(true)
  })
}

/** Each printed row with what row-accounts gives for it: null for a heading or a sum, the post's accounts for a post. */
function forEachPost(input: RowAccountsInput, result: AnnualReportRowAccounts, check: (row: StatementRow, found: RowAccounts) => void) {
  const lists: Array<[RowAccountsList | null, readonly StatementRow[]]> = [
    [result.income_statement, input.data.resultatrakning],
    [result.assets, input.data.balansrakning.assets],
    [result.equity_liabilities, input.data.balansrakning.equity_liabilities],
  ]
  for (const [list, rows] of lists) {
    expect(list).not.toBeNull()
    expect(list).toHaveLength(rows.length)
    rows.forEach((row, index) => {
      const found = list?.[index] ?? null
      if (row.is_heading || row.is_total) {
        expect(found).toBeNull()
        return
      }
      expect(found?.label).toBe(row.label)
      if (found) check(row, found)
    })
  }
}

function entry(list: RowAccountsList | null, rows: readonly StatementRow[], label: string): RowAccounts {
  const index = rows.findIndex((row) => row.label === label && !row.is_heading)
  const found = index >= 0 ? list?.[index] : null
  if (!found) throw new Error(`no accounts for ${label}`)
  return found
}

function accountsOf(found: RowAccounts): Array<[string, number | null, number | null, boolean]> {
  return found.accounts.map((line) => [line.account_number, line.current, line.previous, line.reclassified])
}


/** A K3 year's balances: development costs, deferred tax both ways, overpaid tax on 25xx. */
const K3_BALANCES: Row[] = [
  ['1010', 'Utvecklingsutgifter', 50000, 0],
  ['1370', 'Uppskjuten skattefordran', 3090.4, 0],
  ['1510', 'Kundfordringar', 98000.1, 0],
  ['1640', 'Skattefordringar', 12345.67, 0],
  ['1930', 'Företagskonto', 412000.75, 0],
  ['2081', 'Aktiekapital', 0, 25000],
  ['2240', 'Avsättningar för uppskjutna skatter', 0, 7000.2],
  ['2440', 'Leverantörsskulder', 0, 31800.2],
  ['2510', 'Skatteskulder', 0, 30000],
  ['2518', 'Betald F-skatt', 41500.5, 0],
]
describe('annualReportRowAccounts', () => {
  it('sums the accounts of whole-krona books to every printed row, both years', () => {
    const whole = (rows: Row[]): Row[] => rows.map(([account, name, debit, credit]) => [account, name, Math.round(debit), Math.round(credit)])
    const input = report(
      closedYear(whole(INCOME), whole(BALANCES)),
      closedYear(whole(scaled(INCOME, 0.86)), whole(scaled(BALANCES, 0.86))),
    )
    const result = annualReportRowAccounts(input)

    let posts = 0
    forEachPost(input, result, (row, found) => {
      posts += 1
      expect(lines(found, 'current')).toBe(row.current || 0)
      expect(lines(found, 'previous')).toBe(row.previous || 0)
      expect(found.rounding).toEqual({ current: 0, previous: 0 })
    })
    expect(posts).toBeGreaterThan(10)
  })

  it('carries the krona the mapper smooths into a post as its rounding line', () => {
    const input = report(closedYear(INCOME, BALANCES), null)
    const result = annualReportRowAccounts(input)

    // 1 482 000,40 + 52 310,15 = 1 534 310,55: the report prints 1 534 310,
    // the mapper having taken the result's residual krona from its largest post.
    const revenue = entry(result.income_statement, input.data.resultatrakning, 'Nettoomsättning')
    expect(revenue.current).toBe(1534310)
    expect(lines(revenue, 'current')).toBe(1534310.55)
    expect(revenue.rounding.current).toBe(-0.55)
    expect(revenue.ties).toBe(true)
  })

  it('ties every post of a closed K2 year and its comparison year to the accounts behind it', () => {
    const input = report(closedYear(INCOME, BALANCES), closedYear(scaled(INCOME, 0.86), scaled(BALANCES, 0.86)))
    const result = annualReportRowAccounts(input)

    expectEveryPostTies(input, result)
    expect(result.previous_available).toBe(true)
    const rr = input.data.resultatrakning
    // A cost post prints with a minus, and so do its accounts.
    expect(accountsOf(entry(result.income_statement, rr, 'Övriga externa kostnader'))).toEqual([
      ['5010', -144000, -123840, false],
      ['5420', -38600.6, -33196.52, false],
      ['6110', -12300.45, -10578.39, false],
      ['6570', -2900, -2494, false],
    ])
    expect(accountsOf(entry(result.income_statement, rr, 'Nettoomsättning')).map(([account]) => account)).toEqual(['3041', '3051'])
    expect(accountsOf(entry(result.assets, input.data.balansrakning.assets, 'Kassa och bank'))).toEqual([
      ['1930', 742300.45, 638378.39, false],
    ])
    // A closed year's Årets resultat is the booked 2099.
    const yearResult = entry(result.equity_liabilities, input.data.balansrakning.equity_liabilities, 'Årets resultat')
    expect(yearResult.accounts.map((line) => line.account_number)).toEqual(['2099'])
    expect(yearResult.income_statement_result).toBeNull()
  })

  it('lists a tax or VAT account with a deviating balance under the post the report presents it in', () => {
    const balances: Row[] = [
      ['1510', 'Kundfordringar', 98000.1, 0],
      ['1630', 'Skattekonto', 0, 4210.4],
      ['1930', 'Företagskonto', 412000.75, 0],
      ['2081', 'Aktiekapital', 0, 25000],
      ['2440', 'Leverantörsskulder', 0, 31800.2],
      ['2510', 'Skatteskulder', 0, 30000],
      ['2518', 'Betald F-skatt', 41500.5, 0],
      ['2650', 'Redovisningskonto för moms', 18300.75, 0],
      ['2710', 'Personalskatt', 0, 12600],
    ]
    const input = report(closedYear(INCOME, balances), null)
    const result = annualReportRowAccounts(input)

    expectEveryPostTies(input, result)
    const { assets, equity_liabilities } = input.data.balansrakning
    // The credit skattekonto is a skatteskuld (deviating_rows) ...
    expect(accountsOf(entry(result.equity_liabilities, equity_liabilities, 'Skatteskulder'))).toEqual([['1630', 4210.4, null, true]])
    // ... and the 25xx accounts, netting to a debit, and the debit VAT account are fordringar.
    expect(accountsOf(entry(result.assets, assets, 'Övriga fordringar'))).toEqual([
      ['2510', -30000, null, true],
      ['2518', 41500.5, null, true],
      ['2650', 18300.75, null, true],
    ])
    expect(entry(result.assets, assets, 'Övriga fordringar').current).toBe(29801)
    expect(accountsOf(entry(result.equity_liabilities, equity_liabilities, 'Övriga skulder')).map(([account]) => account)).toEqual(['2710'])
  })

  it('shows the income statement result as an open year’s Årets resultat, and the balance 2099 carried in under Balanserat resultat', () => {
    const input = report(openYear(INCOME, BALANCES, 61500), null, { currentYearOpen: true })
    const result = annualReportRowAccounts(input)

    expect(input.mapping.currentYearDerived).toBeDefined()
    expectEveryPostTies(input, result)
    const { equity_liabilities } = input.data.balansrakning
    const yearResult = entry(result.equity_liabilities, equity_liabilities, 'Årets resultat')
    expect(yearResult.accounts).toEqual([])
    expect(yearResult.income_statement_result).toEqual({ current: input.mapping.currentYearDerived?.result, previous: null })
    expect(entry(result.equity_liabilities, equity_liabilities, 'Balanserat resultat').accounts.map((line) => line.account_number)).toEqual([
      '2091',
      '2099',
    ])
  })

  it('reads a comparison year that was never closed the way the mapper reads it', () => {
    const input = report(closedYear(INCOME, BALANCES), openYear(scaled(INCOME, 0.86), scaled(BALANCES, 0.86)))
    const result = annualReportRowAccounts(input)

    expectEveryPostTies(input, result)
    const yearResult = entry(result.equity_liabilities, input.data.balansrakning.equity_liabilities, 'Årets resultat')
    // This year's booked 2099; last year's result straight from its income statement.
    expect(accountsOf(yearResult)).toEqual([['2099', credit(tb(INCOME)), null, false]])
    expect(yearResult.income_statement_result).toEqual({ current: null, previous: credit(tb(scaled(INCOME, 0.86))) })
  })

  it('lists an ekonomisk förening’s member capital under Medlemsinsatser', () => {
    const balances: Row[] = [
      ['1930', 'Företagskonto', 310500.3, 0],
      ['2083', 'Medlemsinsatser', 0, 40000],
      ['2440', 'Leverantörsskulder', 0, 18000.1],
    ]
    const input = report(closedYear(INCOME, balances), null, { legalForm: 'ekonomisk_forening' })
    const result = annualReportRowAccounts(input)

    expectEveryPostTies(input, result)
    expect(accountsOf(entry(result.equity_liabilities, input.data.balansrakning.equity_liabilities, 'Medlemsinsatser'))).toEqual([
      ['2083', 40000, null, false],
    ])
  })

  it('lists a K3 year’s accounts under K3’s own posts, and the 25xx overpaid tax under Aktuell skattefordran', () => {
    const input = report(closedYear(INCOME, K3_BALANCES), closedYear(scaled(INCOME, 0.86), scaled(K3_BALANCES, 0.86)), { framework: 'k3' })
    const result = annualReportRowAccounts(input)

    expectEveryPostTies(input, result, 2)
    const { assets, equity_liabilities } = input.data.balansrakning
    expect(accountsOf(entry(result.assets, assets, 'Balanserade utgifter för utvecklingsarbeten och liknande arbeten'))).toEqual([
      ['1010', 50000, 43000, false],
    ])
    expect(accountsOf(entry(result.assets, assets, 'Uppskjuten skattefordran'))).toEqual([['1370', 3090.4, 2657.74, false]])
    expect(accountsOf(entry(result.assets, assets, 'Aktuell skattefordran'))).toEqual([
      ['1640', 12345.67, 10617.28, false],
      ['2510', -30000, -25800, true],
      ['2518', 41500.5, 35690.43, true],
    ])
    expect(accountsOf(entry(result.equity_liabilities, equity_liabilities, 'Uppskjuten skatteskuld'))).toEqual([
      ['2240', 7000.2, 6020.17, false],
    ])
  })

  it('lists a K3 year’s färdiga varor, handelsvaror, ersättningsfond and its change under their own posts', () => {
    const balances: Row[] = [
      ...K3_BALANCES,
      ['1450', 'Lager av färdiga varor', 20000.4, 0],
      ['1460', 'Lager av handelsvaror', 35500.3, 0],
      ['2161', 'Ersättningsfond maskiner och inventarier', 0, 30000],
      ['2210', 'Avsättningar för pensioner enligt tryggandelagen', 0, 15000],
      ['2350', 'Andra långfristiga skulder till kreditinstitut', 0, 10000.7],
    ]
    const income: Row[] = [...INCOME, ['8861', 'Avsättning till ersättningsfond för inventarier', 30000, 0]]
    const input = report(closedYear(income, balances), closedYear(scaled(income, 0.86), scaled(balances, 0.86)), { framework: 'k3' })
    const result = annualReportRowAccounts(input)

    expectEveryPostTies(input, result, 2)
    const { assets, equity_liabilities } = input.data.balansrakning
    expect(accountsOf(entry(result.assets, assets, 'Färdiga varor'))).toEqual([['1450', 20000.4, 17200.34, false]])
    expect(accountsOf(entry(result.assets, assets, 'Handelsvaror'))).toEqual([['1460', 35500.3, 30530.26, false]])
    expect(accountsOf(entry(result.equity_liabilities, equity_liabilities, 'Ersättningsfonder'))).toEqual([['2161', 30000, 25800, false]])
    expect(accountsOf(entry(result.income_statement, input.data.resultatrakning, 'Förändring av ersättningsfonder'))).toEqual([
      ['8861', -30000, -25800, false],
    ])
    expect(accountsOf(entry(result.equity_liabilities, equity_liabilities, 'Övriga skulder till kreditinstitut'))).toEqual([
      ['2350', 10000.7, 8600.6, false],
    ])
  })

  it('keeps a K3 year’s own accounts when the comparison year’s trial balance cannot be read', () => {
    // The report presents the comparison year's K3 posts from that year's
    // trial balance; without it here, its amounts cannot be redone, but this
    // year's accounts still tie to every printed row.
    const input = report(closedYear(INCOME, K3_BALANCES), closedYear(scaled(INCOME, 0.86), scaled(K3_BALANCES, 0.86)), { framework: 'k3' })
    const result = annualReportRowAccounts({ ...input, trialBalances: { ...input.trialBalances, previous: null } })

    expect(result.previous_available).toBe(false)
    expect(accountsOf(entry(result.assets, input.data.balansrakning.assets, 'Aktuell skattefordran'))).toEqual([
      ['1640', 12345.67, null, false],
      ['2510', -30000, null, true],
      ['2518', 41500.5, null, true],
    ])
    forEachPost(input, result, (row, found) => {
      const sum = lines(found, 'current')
      expect(Math.abs((row.current ?? 0) - sum)).toBeLessThanOrEqual(2)
      expect(roundOre(sum + found.rounding.current)).toBe(row.current || 0)
      expect(found.previous).toBe(row.previous)
      expect(found.rounding.previous).toBeNull()
      expect(found.accounts.every((line) => line.previous === null)).toBe(true)
    })

    // This year is still checked against the report: a row it prints otherwise leaves the list out.
    const assets = input.data.balansrakning.assets.map((row) =>
      row.label === 'Kassa och bank' && !row.is_heading ? { ...row, current: (row.current ?? 0) + 1 } : row,
    )
    const other = { ...input.data, balansrakning: { ...input.data.balansrakning, assets } }
    expect(annualReportRowAccounts({ ...input, data: other, trialBalances: { ...input.trialBalances, previous: null } }).assets).toBeNull()
  })

  it('keeps every post within the krona of rounding the mapper smooths into it', () => {
    const balances: Row[] = [
      ['1220', 'Inventarier', 100000.6, 0],
      ['1460', 'Lager av handelsvaror', 200000.6, 0],
      ['1510', 'Kundfordringar', 300000.6, 0],
      ['1710', 'Förutbetalda hyreskostnader', 4000.6, 0],
      ['1930', 'Företagskonto', 500000.6, 0],
      ['2081', 'Aktiekapital', 0, 25000],
      ['2440', 'Leverantörsskulder', 0, 41800.4],
    ]
    const input = report(closedYear(INCOME, balances), null)
    const result = annualReportRowAccounts(input)

    expectEveryPostTies(input, result, 2)
  })

  it('leaves a list out when its rows are not the report’s, and the comparison year when its trial balance is not', () => {
    const current = closedYear(INCOME, BALANCES)
    const input = report(current, closedYear(scaled(INCOME, 0.86), scaled(BALANCES, 0.86)))

    const renamedRow = { ...input.data, resultatrakning: input.data.resultatrakning.map((row, i) => (i === 1 ? { ...row, label: 'x' } : row)) }
    expect(annualReportRowAccounts({ ...input, data: renamedRow }).income_statement).toBeNull()

    const otherPrevious = closedYear(scaled(INCOME, 0.5), scaled(BALANCES, 0.5))
    const withoutPrevious = annualReportRowAccounts({ ...input, trialBalances: { current, previous: otherPrevious } })
    expect(withoutPrevious.previous_available).toBe(false)
    const cash = entry(withoutPrevious.assets, input.data.balansrakning.assets, 'Kassa och bank')
    expect(accountsOf(cash)).toEqual([['1930', 742300.45, null, false]])
    expect(cash.rounding.previous).toBeNull()

    const otherCurrent = closedYear(scaled(INCOME, 0.5), scaled(BALANCES, 0.5))
    expect(annualReportRowAccounts({ ...input, trialBalances: { current: otherCurrent, previous: null } })).toEqual({
      income_statement: null,
      assets: null,
      equity_liabilities: null,
      previous_available: false,
    })
  })
})

describe('the balance sheet tables row-accounts reads', () => {
  // k2BrPostForAccount gives an account's first post; the mapper sums every
  // post whose ranges hold it. They agree because no two posts share an account.
  it.each([
    ['aktiebolag', K2_BR_MAPPINGS],
    ['ekonomisk förening', K2_BR_MAPPINGS_EKONOMISK_FORENING],
  ])('gives each account at most one %s balance sheet post', (_form, table) => {
    const ranges = table.flatMap((mapping) => mapping.ranges.map((range) => ({ ...range, concept: mapping.concept })))
    for (const a of ranges) {
      for (const b of ranges) {
        if (a === b) continue
        expect(a.end < b.start || b.end < a.start, `${a.concept} ${a.start}-${a.end} / ${b.concept} ${b.start}-${b.end}`).toBe(true)
      }
    }
  })
})
