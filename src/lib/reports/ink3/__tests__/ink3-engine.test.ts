import { describe, expect, it } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import type { ExistingFond } from '@/lib/bokslut/reserves/periodiseringsfond-service'
import { computeInk3Underlag, type Ink3EngineInput } from '../ink3-engine'
import { INK3_FIELD_TABLES } from '../field-table'
import type { Ink3Inputs } from '../types'

/**
 * The pure INK3 computation on fixture trial balances. A closed calendar
 * year 2026 for an ideell förening:
 *
 *   Balance (closed books): 1930 50 000 D, 2068 20 000 C, 2069 18 000 C,
 *   2440 12 000 C.
 *   Result (before the resultatavslut): 3901 42 000 C (medlemsavgifter),
 *   3010 120 000 C, 3990 10 000 C, 4010 60 000 D, 5010 80 000 D,
 *   6110 14 000 D: årets resultat 18 000.
 */

const table = INK3_FIELD_TABLES['2026P4']

/** Trial balance rows from signed balances (debit positive). */
function tb(balances: Record<string, number>): TrialBalanceRow[] {
  return Object.entries(balances).map(([account, balance]) => ({
    account_number: account,
    account_name: `Konto ${account}`,
    account_class: Number(account.charAt(0)),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: 0,
    period_credit: 0,
    closing_debit: balance > 0 ? balance : 0,
    closing_credit: balance < 0 ? -balance : 0,
  }))
}

const CLOSED = { '1930': 50_000, '2068': -20_000, '2069': -18_000, '2440': -12_000 }
const PRE_CLOSING = {
  '1930': 50_000,
  '2068': -20_000,
  '2440': -12_000,
  '3901': -42_000,
  '3010': -120_000,
  '3990': -10_000,
  '4010': 60_000,
  '5010': 80_000,
  '6110': 14_000,
}

const NO_INPUTS: Ink3Inputs = { allmannyttig: null, accountTreatments: {}, fieldOverrides: {} }

/** The texts with ordinary spaces where an amount has no-break ones. */
const plain = (texts: string[]) => texts.map((text) => text.replace(/\u00a0/g, ' '))
/** The texts that say the declaration does not tie to the books. */
const mismatches = (texts: string[]) =>
  plain(texts).filter((text) => /inte i balans|stämmer inte med det bokförda resultatet/.test(text))

function run(overrides: Partial<Ink3EngineInput> = {}) {
  return computeInk3Underlag({
    table,
    inputs: NO_INPUTS,
    closedRows: tb(CLOSED),
    preClosingRows: tb(PRE_CLOSING),
    closingAccount: '2069',
    fonder: [],
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    isClosed: true,
    hasLinkedClosingEntry: true,
    ...overrides,
  })
}

const CLASSIFIED: Ink3Inputs = {
  allmannyttig: true,
  accountTreatments: { '3010': 'taxable', '3990': 'exempt', '4010': 'taxable', '5010': 'shared' },
  fieldOverrides: {},
}

function field(result: ReturnType<typeof run>, code: string) {
  const f = result.fields.find((x) => x.code === code)
  if (!f) throw new Error(`no field ${code}`)
  return f
}

describe('INK3R from the books', () => {
  it('fills the balance sheet from the closed books and ties it out', () => {
    const r = run()
    expect(field(r, '8730').value).toBe(50_000)
    expect(field(r, '8735').value).toBe(38_000)
    expect(field(r, '8742').value).toBe(12_000)
    expect(field(r, '8735').accounts.map((a) => a.accountNumber)).toEqual(['2068', '2069'])
    expect(r.totals).toMatchObject({ totalAssets: 50_000, totalEquityLiabilities: 50_000 })
    expect(r.warnings.join(' ')).not.toMatch(/inte i balans/)
  })

  it('fills the bookkeeping column from the books before the resultatavslut, 3901 on 6.1', () => {
    const r = run()
    expect(field(r, '8650').value).toBe(42_000)
    expect(field(r, '8653').value).toBe(120_000)
    expect(field(r, '8654').value).toBe(10_000)
    expect(field(r, '8750').value).toBe(60_000)
    expect(field(r, '8751').value).toBe(94_000)
    expect(field(r, '8663').value).toBe(18_000)
    expect(field(r, '8763').value).toBe(0)
    expect(field(r, '8651').source).toBe('books')
    expect(r.totals.bookkeepingResult).toBe(18_000)
    expect(r.warnings.join(' ')).not.toMatch(/stämmer inte med det bokförda resultatet/)
  })

  it('warns when årets resultat on 2069 does not match the income statement', () => {
    const r = run({ closedRows: tb({ ...CLOSED, '2069': -17_000, '2068': -21_000 }) })
    expect(plain(r.warnings).join(' ')).toMatch(/\(18 000,00 kr\) .*konto 2069 \(17 000,00 kr\)\. Differensen är 1 000,00 kr/)
  })
})

describe('INK3R taxable column from the per-account treatment', () => {
  it('counts taxable accounts, drops exempt ones, and waits on shared and unclassified', () => {
    const r = run({ inputs: CLASSIFIED })
    expect(field(r, '8673').value).toBe(120_000)
    expect(field(r, '8674').value).toBe(0)
    expect(field(r, '8674').needsInput).toBe(false)
    expect(field(r, '8770').value).toBe(60_000)
    expect(field(r, '8771')).toMatchObject({ value: 0, needsInput: true, needsInputReason: 'unclassified_account' })
    expect(field(r, '8685').value).toBe(60_000)
    expect(r.totals.taxableResult).toBe(60_000)
    expect(r.complete).toBe(false)
    expect(r.warnings.join(' ')).toMatch(/1 ruta behöver din bedömning/)
  })

  it('marks a ruta fed only by a shared account as shared', () => {
    const r = run({ inputs: { ...CLASSIFIED, accountTreatments: { ...CLASSIFIED.accountTreatments, '6110': 'exempt' } } })
    expect(field(r, '8771')).toMatchObject({ needsInput: true, needsInputReason: 'shared_account' })
  })

  it('lists the accounts to classify, never 6.1 Medlemsavgifter', () => {
    const r = run({ inputs: CLASSIFIED })
    expect(r.accounts.map((a) => [a.accountNumber, a.ruta, a.amount, a.treatment])).toEqual([
      ['3010', '6.4', 120_000, 'taxable'],
      ['3990', '6.5', 10_000, 'exempt'],
      ['4010', '6.6', 60_000, 'taxable'],
      ['5010', '6.7', 80_000, 'shared'],
      ['6110', '6.7', 14_000, null],
    ])
  })

  it("takes the user's figure for a waiting ruta and carries it through 6.21, 7.1 and 7.9", () => {
    const r = run({
      inputs: {
        ...CLASSIFIED,
        accountTreatments: { ...CLASSIFIED.accountTreatments, '6110': 'exempt' },
        fieldOverrides: { '8771': 30_000, '8822': true },
      },
    })
    expect(field(r, '8771')).toMatchObject({ value: 30_000, computed: 0, source: 'override', needsInput: false })
    expect(field(r, '8685').value).toBe(30_000)
    expect(field(r, '8686').value).toBe(30_000)
    expect(field(r, '8695').value).toBe(30_000)
    expect(r.complete).toBe(true)
  })

  it('never overrides a sum, and says so', () => {
    const r = run({ inputs: { ...CLASSIFIED, fieldOverrides: { '8695': 1, '8663': 5 } } })
    expect(field(r, '8695').value).toBe(60_000)
    expect(field(r, '8663').value).toBe(18_000)
    expect(field(r, '8695').overridable).toBe(false)
    expect(r.warnings.join(' ')).toMatch(/8663, 8695 används inte/)
  })

  it('lets an override replace a books figure in the bookkeeping column too', () => {
    const r = run({ inputs: { ...CLASSIFIED, fieldOverrides: { '8654': 9_000 } } })
    expect(field(r, '8654')).toMatchObject({ value: 9_000, computed: 10_000, source: 'override' })
    expect(field(r, '8663').value).toBe(17_000)
  })
})

describe('INK3R net rows', () => {
  it('nets 8810 between 6.16 återföring and 6.17 avsättning', () => {
    const credit = run({ preClosingRows: tb({ ...PRE_CLOSING, '8810': -5_000, '4010': 65_000 }) })
    expect(field(credit, '8659').value).toBe(5_000)
    expect(field(credit, '8760').value).toBe(0)
    const debit = run({ preClosingRows: tb({ ...PRE_CLOSING, '8810': 2_000, '8811': 3_000, '4010': 55_000 }) })
    expect(field(debit, '8659').value).toBe(0)
    expect(field(debit, '8760').value).toBe(5_000)
  })

  it('files a net loss on 6.11 in its minus box, in both columns', () => {
    const r = run({
      inputs: { ...CLASSIFIED, accountTreatments: { ...CLASSIFIED.accountTreatments, '8012': 'taxable', '8020': 'taxable' } },
      preClosingRows: tb({ ...PRE_CLOSING, '8012': -1_000, '8020': 3_000, '4010': 58_000 }),
    })
    expect(field(r, '8655').value).toBe(0)
    expect(field(r, '8755').value).toBe(2_000)
    expect(field(r, '8775').value).toBe(2_000)
    expect(field(r, '8675').value).toBe(0)
  })
})

describe('INK3S', () => {
  it('sums 7.1-7.8 by their printed sign into 7.9 or 7.10', () => {
    const r = run({ inputs: { ...CLASSIFIED, fieldOverrides: { '8771': 0, '8787': 5_000, '8689': 700, '8789': 200 } } })
    expect(field(r, '8695').value).toBe(60_000 - 5_000 + 700 - 200)
    expect(field(r, '8795').value).toBe(0)
    const loss = run({ inputs: { ...CLASSIFIED, fieldOverrides: { '8771': 0, '8787': 70_000 } } })
    expect(field(loss, '8695').value).toBe(0)
    expect(field(loss, '8795').value).toBe(10_000)
    expect(loss.totals.taxableSurplus).toBe(-10_000)
  })

  it('fills the first page: 1.1/1.2 follow 7.9/7.10, the rest waits for the user', () => {
    const r = run({ inputs: { ...CLASSIFIED, firstPage: { '1.7': 9_287 } } })
    const page = new Map(r.firstPage.map((f) => [f.ruta, f]))
    expect(page.get('1.1')?.value).toBe(field(r, '8695').value)
    expect(page.get('1.2')?.value).toBe(field(r, '8795').value)
    expect(page.get('1.7')).toMatchObject({ value: 9_287, source: 'input' })
    expect(r.filing).not.toHaveProperty('1.7')
  })

  it('computes 7.5a from the periodiseringsfonder at the start of the year', () => {
    const fonder: ExistingFond[] = [
      { account_number: '2125', cohort_year: 2025, balance: 100_000, opening_balance: 100_000, must_return_this_year: false },
      { account_number: '2126', cohort_year: 2026, balance: 40_000, opening_balance: 0, must_return_this_year: false },
    ]
    const r = run({ inputs: CLASSIFIED, fonder })
    // 2026 rate 2,55 % (periodiseringsfond-service) on the 100 000 kr opening balance.
    expect(field(r, '8688')).toMatchObject({ value: 2_550, computed: 2_550, source: 'computed', needsInput: false })
  })

  it.each([
    ['an 18-month first year', '2025-07-01', '2026-12-31', 3_825, /18 månader/],
    ['a 6-month last year', '2026-07-01', '2026-12-31', 1_275, /6 månader/],
    ['a brutet 12-month year', '2025-07-01', '2026-06-30', 2_550, null],
  ])('adjusts 7.5a for %s (IL 30 kap. 6 a § andra stycket)', (_name, periodStart, periodEnd, expected, warning) => {
    const fonder: ExistingFond[] = [
      { account_number: '2125', cohort_year: 2025, balance: 100_000, opening_balance: 100_000, must_return_this_year: false },
    ]
    const r = run({ inputs: CLASSIFIED, fonder, periodStart, periodEnd })
    // 100 000 kr x the rate of the year the räkenskapsår ends in (2026: 2,55 %) x months / 12.
    expect(field(r, '8688')).toMatchObject({ value: expected, source: 'computed', needsInput: false })
    if (warning) expect(r.warnings.join(' ')).toMatch(warning)
    else expect(r.warnings.join(' ')).not.toMatch(/justerad/)
  })

  it('leaves 7.5a to the user for a year that does not start and end on a month boundary', () => {
    const fonder: ExistingFond[] = [
      { account_number: '2125', cohort_year: 2025, balance: 100_000, opening_balance: 100_000, must_return_this_year: false },
    ]
    const r = run({ inputs: CLASSIFIED, fonder, periodStart: '2026-01-15', periodEnd: '2026-12-31' })
    expect(field(r, '8688')).toMatchObject({ value: null, needsInput: true, needsInputReason: 'not_computable' })
    expect(r.warnings.join(' ')).toMatch(/första dagen i en månad/)
  })

  it('asks for 7.5a when the year has no rate, and for 7.5c when a fond was returned', () => {
    const fonder: ExistingFond[] = [
      { account_number: '2120', cohort_year: 2020, balance: 0, opening_balance: 10_000, must_return_this_year: true },
    ]
    const r = run({ fonder, periodStart: '2031-01-01', periodEnd: '2031-12-31' })
    expect(field(r, '8688')).toMatchObject({ value: null, needsInput: true, needsInputReason: 'not_computable' })
    expect(r.warnings.join(' ')).toMatch(/7\.5a/)
    expect(r.warnings.join(' ')).toMatch(/7\.5c/)
  })

  it('takes entered values as inputs, empty until entered', () => {
    const r = run()
    expect(field(r, '8787')).toMatchObject({ value: null, computed: null, source: 'input', needsInput: false })
    expect(field(r, '8040')).toMatchObject({ value: null, source: 'input' })
  })

  it('warns when both boxes of a yes/no pair are ticked', () => {
    const r = run({ inputs: { ...CLASSIFIED, fieldOverrides: { '8040': true, '8041': true } } })
    expect(r.warnings.join(' ')).toMatch(/8040 och 8041/)
  })
})

describe('INK3SUF and the filing map', () => {
  const sufInputs: Ink3Inputs = {
    ...CLASSIFIED,
    fieldOverrides: { '8771': 0, '8822': true, '8620': 'Kulturarv', '8640': 42_000, '8614': 25 },
  }

  it('includes INK3SUF only when the user states the förening is allmännyttig', () => {
    const yes = run({ inputs: sufInputs })
    expect(yes.sufApplicable).toBe(true)
    expect(yes.filing).toMatchObject({ '8822': 'X', '8620': 'Kulturarv', '8640': 42_000, '8614': 25 })

    const no = run({ inputs: { ...sufInputs, allmannyttig: false } })
    expect(no.sufApplicable).toBe(false)
    for (const c of ['8822', '8620', '8640', '8614']) expect(no.filing[c]).toBeUndefined()
  })

  it('files non-zero amounts and leaves zeros out', () => {
    const r = run({ inputs: sufInputs })
    expect(r.filing).toMatchObject({ '8730': 50_000, '8650': 42_000, '8653': 120_000, '8673': 120_000, '8663': 18_000, '8695': 60_000 })
    expect(r.filing['8674']).toBeUndefined()
    expect(r.filing['8763']).toBeUndefined()
  })

  it('asks for the allmännyttig statement until it is made', () => {
    const r = run()
    expect(r.complete).toBe(false)
    expect(r.warnings.join(' ')).toMatch(/Ange om föreningen är allmännyttig/)
  })
})

describe('INK3 checks', () => {
  it('moves a credit skattekonto to 5.18 Skatteskulder', () => {
    const closed = { ...CLOSED, '1630': -4_000, '1930': 54_000 }
    const r = run({ closedRows: tb(closed), preClosingRows: tb({ ...PRE_CLOSING, '1630': -4_000, '1930': 54_000 }) })
    expect(field(r, '8728').value).toBe(0)
    expect(field(r, '8741').value).toBe(4_000)
    expect(r.warnings.join(' ')).toMatch(/redovisats som skatteskuld/)
  })

  it('names accounts BAS gives no INK3R box', () => {
    const r = run({ preClosingRows: tb({ ...PRE_CLOSING, '7700': 1_000, '4010': 59_000 }) })
    expect(r.warnings.join(' ')).toMatch(/7700 \(Konto 7700\)/)
  })

  it('warns when a ruta that takes only non-negative amounts comes out negative', () => {
    const r = run({ preClosingRows: tb({ ...PRE_CLOSING, '8310': 500, '4010': 59_500 }) })
    expect(field(r, '8657').value).toBe(-500)
    expect(r.warnings.join(' ')).toMatch(/Ruta 6\.13 \(fältkod 8657\) blir -500 kr/)
  })

  // Every row of the form drops its own öre. These books tie to the öre, but
  // the rows add up to a result 4 kr and a balance sheet 3 kr from them.
  describe('books with öre in many rows', () => {
    const RESULT = 17_996.4
    const ORE = {
      '1220': 10_000.9, '1510': 5_000.9, '1790': 1_000.9, '1930': 33_993.7, '2068': -20_000, '2440': -12_000,
      '3901': -42_000, '3010': -130_000, '4010': 60_000.9, '5010': 80_000.9, '7010': 4_000.9, '7832': 10_000.9,
    }
    const closed = (changes: Record<string, number> = {}) =>
      tb({ ...Object.fromEntries(Object.entries(ORE).filter(([account]) => account < '3')), '2069': -RESULT, ...changes })

    it('does not warn about a closed year, its rows and sums as before', () => {
      const r = run({ closedRows: closed(), preClosingRows: tb(ORE) })
      expect(mismatches(r.warnings)).toEqual([])
      expect(r.totals).toMatchObject({ totalAssets: 49_993, totalEquityLiabilities: 49_996, bookkeepingResult: 18_000 })
    })

    it('does not warn about an open year, whose result is still on the result accounts', () => {
      const r = run({ closedRows: tb(ORE), preClosingRows: tb(ORE), isClosed: false, hasLinkedClosingEntry: false })
      expect(mismatches(r.warnings)).toEqual([])
      expect(r.totals.totalEquityLiabilities).toBe(50_000)
    })

    it.each([
      ['3 kr less', -3, '17 993,40 kr). Differensen är 3,00 kr'],
      // What the form says in whole kronor: the dropped öre hid this one.
      ['3,60 kr more', 3.6, '18 000,00 kr). Differensen är 3,60 kr'],
    ])('warns when 2069 holds %s than the result, and says by how much', (_difference, difference, booked) => {
      const r = run({ closedRows: closed({ '2069': -(RESULT + difference), '2068': -20_000 + difference }), preClosingRows: tb(ORE) })
      expect(r.totals.bookkeepingResult).toBe(18_000)
      expect(mismatches(r.warnings)).toEqual([
        expect.stringContaining(`(17 996,40 kr) stämmer inte med det bokförda resultatet på konto 2069 (${booked}`),
      ])
    })

    it('warns about a balance sheet that is 3 kr apart', () => {
      const apart = run({ closedRows: closed({ '1930': 33_996.7 }), preClosingRows: tb(ORE) })
      expect(mismatches(apart.warnings)).toEqual([
        'Balansräkningen är inte i balans. Tillgångar: 49 999,40 kr, eget kapital och skulder: 49 996,40 kr. Differensen är 3,00 kr, före avrundning till hela kronor.',
      ])
    })

    it('reads a figure the user entered as the change it makes, not as the öre it leaves out', () => {
      // 5.4, 5.8, 5.10, 5.11 and 6.6 to 6.9 entered by hand, as the form shows them.
      const asShown = { '8723': 10_000, '8727': 5_000, '8729': 1_000, '8730': 33_993, '8750': 60_000, '8751': 80_000, '8752': 4_000, '8753': 10_000 }
      const entered = (changes: Record<string, number>) =>
        run({ closedRows: closed(), preClosingRows: tb(ORE), inputs: { ...NO_INPUTS, fieldOverrides: { ...asShown, ...changes } } })
      const same = entered({})
      expect(mismatches(same.blockers)).toEqual([])
      expect(mismatches(same.warnings)).toEqual([])
      // 300 kr moved from one row to another.
      expect(mismatches(entered({ '8723': 9_700, '8727': 5_300 }).blockers)).toEqual([])
      expect(mismatches(entered({ '8730': 34_993 }).blockers)).toEqual([expect.stringContaining('Differensen är 1 000,00 kr')])
      expect(mismatches(entered({ '8750': 61_000 }).blockers)).toEqual([
        expect.stringContaining('(16 996,40 kr) stämmer inte med det bokförda resultatet på konto 2069 (17 996,40 kr)'),
      ])
    })
  })

  it('warns when a closed year has its result left on the result accounts, as one closed in a previous system can', () => {
    const r = run({ closedRows: tb(PRE_CLOSING), isClosed: true, hasLinkedClosingEntry: false })
    expect(r.totals.totalEquityLiabilities).toBe(50_000)
    expect(plain(r.warnings)).toContainEqual(expect.stringContaining('18 000,00 kr finns kvar på resultatkontona'))
    expect(run().warnings.join(' ')).not.toMatch(/finns kvar på resultatkontona/)
  })

  it('says an open year may still change and ties the balance with the unclosed result', () => {
    const r = run({ closedRows: tb(PRE_CLOSING), isClosed: false, hasLinkedClosingEntry: false })
    expect(r.warnings.join(' ')).toMatch(/inte stängt/)
    expect(r.warnings.join(' ')).not.toMatch(/finns kvar på resultatkontona/)
    expect(r.totals.totalEquityLiabilities).toBe(50_000)
    expect(r.warnings.join(' ')).not.toMatch(/inte i balans/)
  })

  it('counts the result once when one verifikat books the tax and moves the result to 2069', () => {
    // 8910 3 000 and 8999 15 000 against 2510 3 000 and 2069 15 000: the 2510
    // line makes it no result transfer by shape, so both views hold it.
    const rows = tb({ ...PRE_CLOSING, '2069': -15_000, '2510': -3_000, '8910': 3_000, '8999': 15_000 })
    const r = run({ closedRows: rows, preClosingRows: rows, hasLinkedClosingEntry: false })
    expect(r.totals).toMatchObject({ totalAssets: 50_000, totalEquityLiabilities: 50_000, bookkeepingResult: 15_000 })
    expect(r.warnings.join(' ')).not.toMatch(/inte i balans|stämmer inte med det bokförda resultatet/)
  })

  it.each([
    ['part of the result', 10_000],
    ['the result before tax', 18_000],
    ['the result on the wrong side', -15_000],
  ])('still warns when that verifikat moved %s', (_moved, amount) => {
    const rows = tb({ ...PRE_CLOSING, '2069': -amount, '2510': -3_000, '8910': 3_000, '8999': amount })
    const r = run({ closedRows: rows, preClosingRows: rows, hasLinkedClosingEntry: false })
    expect(r.warnings.join(' ')).toMatch(/inte i balans/)
  })
})

describe('INK3 blockers', () => {
  // Every account classified, no INK3SUF: nothing is left to fill in.
  const FILLED_IN: Ink3Inputs = {
    allmannyttig: false,
    accountTreatments: { '3010': 'taxable', '3990': 'taxable', '4010': 'taxable', '5010': 'taxable', '6110': 'taxable' },
    fieldOverrides: {},
  }
  const filledIn = (fieldOverrides: Ink3Inputs['fieldOverrides'] = {}, overrides: Partial<Ink3EngineInput> = {}) =>
    run({ inputs: { ...FILLED_IN, fieldOverrides }, ...overrides })

  it('has none when the books tie and nothing is left to fill in, the year closed or not', () => {
    expect(filledIn().blockers).toEqual([])
    const open = filledIn({}, { closedRows: tb(PRE_CLOSING), isClosed: false, hasLinkedClosingEntry: false })
    expect(open.blockers).toEqual([])
    // Not a stop of the underlag: sending asks about the year, and refuses a result not yet in equity.
    expect(open.warnings.join(' ')).toMatch(/inte stängt/)
    expect(open.resultNotInEquity).toBe(18_000)
  })

  it('stops what is not filled in, each reason once and before the other warnings', () => {
    const suf = { ...CLASSIFIED, accountTreatments: { '3990': 'exempt' as const } }
    const cases = [
      [run({ closedRows: tb({ ...CLOSED, '1357': 1_000, '1930': 49_000 }) }), [/^\d+ rutor behöver din bedömning/, /^Ange om föreningen är allmännyttig/]],
      [run({ inputs: suf }), [/^\d+ rutor behöver din bedömning/, /^Kryssa i föreningens ändamål/]],
    ] as const
    for (const [r, reasons] of cases) {
      expect(r.complete).toBe(false)
      expect(r.blockers).toEqual(reasons.map((reason) => expect.stringMatching(reason)))
      expect(r.warnings.slice(0, r.blockers.length)).toEqual(r.blockers)
      expect(new Set(r.warnings).size).toBe(r.warnings.length)
    }
    // What the books need beside the underlag is asked about, not refused.
    const [partnership] = cases[0]
    expect(partnership.warnings.join(' ')).toContain('N3B')
    expect(partnership.blockers.join(' ')).not.toContain('N3B')
  })

  it('stops a balance sheet that does not balance, and puts that warning first', () => {
    const r = filledIn({}, { closedRows: tb({ ...CLOSED, '1930': 80_000 }) })
    expect(r.complete).toBe(true)
    expect(plain(r.blockers)).toEqual([
      'Balansräkningen är inte i balans. Tillgångar: 80 000,00 kr, eget kapital och skulder: 50 000,00 kr. Differensen är 30 000,00 kr, före avrundning till hela kronor.',
    ])
    expect(r.warnings[0]).toBe(r.blockers[0])
    expect(r.warnings.filter((warning) => warning === r.blockers[0])).toHaveLength(1)
  })

  it("lets the user's own figure for the missing amount lift the stop, and bring one on", () => {
    expect(filledIn({ '8735': 68_000 }, { closedRows: tb({ ...CLOSED, '1930': 80_000 }) }).blockers).toEqual([])
    expect(plain(filledIn({ '8730': 51_000 }).blockers)).toEqual([
      expect.stringContaining('Tillgångar: 51 000,00 kr, eget kapital och skulder: 50 000,00 kr. Differensen är 1 000,00 kr'),
    ])
  })

  it('stops a 6.20 that is not the booked result, and says it once, with the result as it would be filed', () => {
    const closedRows = tb({ ...CLOSED, '2069': -17_000, '2068': -21_000 })
    const r = filledIn({}, { closedRows })
    expect(plain(r.blockers)).toEqual([
      'Årets resultat enligt resultaträkningen (18 000,00 kr) stämmer inte med det bokförda resultatet på konto 2069 (17 000,00 kr). Differensen är 1 000,00 kr, före avrundning till hela kronor.',
    ])

    // 6.5 entered 5 000 too high: the accounts tie, the declaration does not.
    const entered = filledIn({ '8654': 15_000 })
    expect(entered.totals.bookkeepingResult).toBe(23_000)
    expect(plain(entered.blockers)).toEqual([expect.stringContaining('(23 000,00 kr) stämmer inte med det bokförda resultatet på konto 2069 (18 000,00 kr)')])
    expect(entered.warnings[0]).toBe(entered.blockers[0])

    // Both wrong: one warning, about the 6.20 that would be filed.
    expect(mismatches(filledIn({ '8654': 15_000 }, { closedRows }).warnings)).toEqual([
      expect.stringContaining('(23 000,00 kr) stämmer inte med det bokförda resultatet på konto 2069 (17 000,00 kr)'),
    ])
    // The figure entered puts right what the accounts miss: nothing to say.
    expect(mismatches(filledIn({ '8654': 9_000 }, { closedRows }).warnings)).toEqual([])
  })

  it('has none for a förening that files INK3SUF alone: no balance sheet is filed', () => {
    const exempt: Ink3Inputs = {
      allmannyttig: true,
      accountTreatments: { '3010': 'exempt', '3990': 'exempt', '4010': 'exempt', '5010': 'exempt', '6110': 'exempt' },
      fieldOverrides: { '8822': true },
    }
    const r = run({ inputs: exempt, closedRows: tb({ ...CLOSED, '1930': 80_000 }) })
    expect(r.blanketter).toEqual(['INK3SUF'])
    expect(r.blockers).toEqual([])
    expect(r.warnings.join(' ')).toMatch(/Balansräkningen är inte i balans/)
  })
})

// A räkenskapsår ending 2026-01-01 to 2026-08-31 files with the 2025P4
// codes. The same books give the same rutor; the edition lacks 2026P4's
// INK3S 8037 (7.15 pensionskostnader).
describe('INK3 on the 2025P4 edition', () => {
  const table2025P4 = INK3_FIELD_TABLES['2025P4']
  const inputs: Ink3Inputs = {
    ...CLASSIFIED,
    fieldOverrides: { '8771': 0, '8822': true, '8614': 25, '8037': 4_000 },
  }

  it('fills the same rutor from the same books as 2026P4, without 8037', () => {
    const r2025 = run({ table: table2025P4, inputs })
    const r2026 = run({ inputs })
    const { '8037': pension, ...filing2026WithoutPension } = r2026.filing
    expect(pension).toBe(4_000)
    expect(r2025.filing).toEqual(filing2026WithoutPension)
    expect(r2025.totals).toEqual(r2026.totals)
    expect(r2025.fields.map((f) => f.code)).not.toContain('8037')
    expect(field(r2025, '8614')).toMatchObject({ value: 25, datatyp: 'Numeriskt_G' })
  })

  it('says a saved 8037 is not used for a 2025P4 period', () => {
    const r = run({ table: table2025P4, inputs })
    expect(r.warnings.join(' ')).toMatch(/fältkod 8037 används inte: koden finns inte för 2025P4/)
    expect(r.filing['8037']).toBeUndefined()
  })

  it('computes 7.5a with the rate of the year the räkenskapsår ends in', () => {
    const fonder: ExistingFond[] = [
      { account_number: '2124', cohort_year: 2024, balance: 100_000, opening_balance: 100_000, must_return_this_year: false },
    ]
    // A räkenskapsår ending in 2025 (2025P4): SLR 2024-11-30 = 1,96 %.
    expect(field(run({ table: table2025P4, inputs, fonder, periodStart: '2025-01-01', periodEnd: '2025-12-31' }), '8688').value).toBe(1_960)
    // One ending in 2026 before September (2026P1-2026P3): 2,55 %.
    expect(field(run({ table: table2025P4, inputs, fonder, periodStart: '2025-07-01', periodEnd: '2026-06-30' }), '8688').value).toBe(2_550)
  })
})

describe('INK3R income rows 6.2 and 6.3', () => {
  // Gåvor och bidrag, a serviceavgift account the förening added itself
  // (3902), and 3988 lönebidrag; the costs grow by the same amount, so
  // årets resultat stays 18 000.
  const BOOKS = {
    ...PRE_CLOSING,
    '3987': -30_000,
    '3993': -8_000,
    '3988': -4_000,
    '3902': -5_000,
    '6110': 14_000 + 30_000 + 8_000 + 4_000 + 5_000,
  }

  it('puts the förening\'s gåvor och bidrag (3980-3989, 3993) on 6.3, not 6.5, all but 3988', () => {
    const r = run({ preClosingRows: tb(BOOKS) })
    expect(field(r, '8652').value).toBe(38_000)
    expect(field(r, '8652').accounts.map((a) => a.accountNumber).sort()).toEqual(['3987', '3993'])
    // 3902 is not BAS's: without a coupling it stays on BAS's 39xx row, and
    // 3988 (bidrag för personal) stays there until its row is settled.
    expect(field(r, '8654').value).toBe(19_000)
    expect(field(r, '8654').accounts.map((a) => a.accountNumber).sort()).toEqual(['3902', '3988', '3990'])
    expect(r.accounts.find((a) => a.accountNumber === '3987')?.ruta).toBe('6.3')
    expect(r.accounts.find((a) => a.accountNumber === '3988')?.ruta).toBe('6.5')
    expect(r.warnings.join(' ')).not.toMatch(/stämmer inte|sparat belopp/)
  })

  it('carries a taxable gåva or bidrag account to the right column of 6.3', () => {
    const r = run({
      preClosingRows: tb(BOOKS),
      inputs: { ...NO_INPUTS, accountTreatments: { '3987': 'taxable', '3993': 'exempt', '3988': 'exempt' } },
    })
    expect(field(r, '8672').value).toBe(30_000)
    expect(field(r, '8672').needsInput).toBe(false)
  })

  it('follows the company\'s own coupling in the chart: 8651 to 6.2, 8652 to 6.3, 8654 back to 6.5', () => {
    const r = run({
      preClosingRows: tb(BOOKS),
      accountSruCodes: new Map([['3902', '8651'], ['3988', '8652'], ['3993', '8654'], ['3010', '7410'], ['5010', '8651']]),
    })
    expect(field(r, '8651').value).toBe(5_000)
    expect(field(r, '8652').value).toBe(34_000)
    expect(field(r, '8652').accounts.map((a) => a.accountNumber).sort()).toEqual(['3987', '3988'])
    expect(field(r, '8654').value).toBe(18_000)
    // An INK2R code on an income account, or an income row on a cost account, changes nothing.
    expect(field(r, '8653').value).toBe(120_000)
    expect(field(r, '8751').accounts.map((a) => a.accountNumber)).toContain('5010')
  })

  it('takes serviceavgifter as taxable in full, whatever treatment was saved, with nothing to classify', () => {
    const r = run({
      preClosingRows: tb(BOOKS),
      accountSruCodes: new Map([['3902', '8651']]),
      inputs: { ...NO_INPUTS, accountTreatments: { '3902': 'exempt' } },
    })
    expect(field(r, '8671').value).toBe(5_000)
    expect(field(r, '8671').needsInput).toBe(false)
    expect(r.accounts.some((a) => a.accountNumber === '3902')).toBe(false)
  })

  // A figure saved on 6.5 before 3987 and 3993 moved to 6.3 may still count
  // them: the override replaces 6.5 while 6.3 computes them again.
  it('warns when a row with a saved figure is where BAS couples an account that now sits elsewhere', () => {
    const r = run({
      preClosingRows: tb(BOOKS),
      inputs: { ...NO_INPUTS, accountTreatments: { '3987': 'taxable' }, fieldOverrides: { '8674': 40_000 } },
    })
    expect(field(r, '8674').value).toBe(40_000)
    expect(field(r, '8672').value).toBe(30_000)
    const warning = r.warnings.find((w) => w.startsWith('Ruta 6.5 har ett sparat belopp'))
    expect(warning).toContain('3987 (ruta 6.3)')
    expect(warning).toContain('3993 (ruta 6.3)')
    expect(warning).toContain('3901 (ruta 6.1)')
    expect(warning).not.toContain('3988')
    expect(warning).not.toContain('3902')
  })

  it('names an account the company coupled away from a row with a saved figure, and is silent without one', () => {
    const coupled = run({
      preClosingRows: tb(BOOKS),
      accountSruCodes: new Map([['3902', '8651']]),
      inputs: { ...NO_INPUTS, fieldOverrides: { '8654': 20_000 } },
    })
    expect(coupled.warnings.find((w) => w.startsWith('Ruta 6.5 har ett sparat belopp'))).toContain('3902 (ruta 6.2)')

    const unrelated = run({ preClosingRows: tb(BOOKS), inputs: { ...NO_INPUTS, fieldOverrides: { '8653': 100_000 } } })
    expect(unrelated.warnings.join(' ')).not.toMatch(/sparat belopp/)
    expect(run({ preClosingRows: tb(BOOKS) }).warnings.join(' ')).not.toMatch(/sparat belopp/)
  })
})

describe('an allmännyttig förening with only tax-exempt activity', () => {
  const ALL_EXEMPT: Ink3Inputs = {
    allmannyttig: true,
    accountTreatments: { '3010': 'exempt', '3990': 'exempt', '4010': 'exempt', '5010': 'exempt', '6110': 'exempt' },
    fieldOverrides: { '8822': true },
  }

  it('files INK3SUF alone, prefilled from the books, and leaves INK3R and INK3S out', () => {
    const r = run({ inputs: ALL_EXEMPT })
    expect(r.blanketter).toEqual(['INK3SUF'])
    expect(r.filing).toEqual({ '8640': 42_000, '8629': 120_000, '8822': 'X' })
    expect(field(r, '8640')).toMatchObject({ value: 42_000, source: 'books', needsInput: false })
    expect(field(r, '8629').accounts.map((a) => a.accountNumber)).toEqual(['3010'])
    // INK3R is still computed for the screen, just not filed.
    expect(field(r, '8650').value).toBe(42_000)
    expect(r.complete).toBe(true)
  })

  it('is not complete until an ändamål is ticked', () => {
    const r = run({ inputs: { ...ALL_EXEMPT, fieldOverrides: {} } })
    expect(r.complete).toBe(false)
    expect(r.warnings).toContain('Kryssa i föreningens ändamål enligt stadgarna på särskild uppgift (INK3SUF).')
  })

  it.each([
    ['a taxable account', { inputs: { ...ALL_EXEMPT, accountTreatments: { ...ALL_EXEMPT.accountTreatments, '3010': 'taxable' as const } } }],
    ['a shared account', { inputs: { ...ALL_EXEMPT, accountTreatments: { ...ALL_EXEMPT.accountTreatments, '5010': 'shared' as const } } }],
    ['an account not yet classified', { inputs: { ...ALL_EXEMPT, accountTreatments: { '3010': 'exempt' as const } } }],
    ['an amount entered on INK3S', { inputs: { ...ALL_EXEMPT, fieldOverrides: { '8822': true, '8689': 1_000 } } }],
    ['a periodiseringsfond', { fonder: [{ opening_balance: 10_000, balance: 10_000 } as unknown as ExistingFond] }],
  ])('files INK3R and INK3S as well with %s', (_name, overrides) => {
    const r = run({ inputs: ALL_EXEMPT, ...overrides } as Partial<Ink3EngineInput>)
    expect(r.blanketter).toEqual(['INK3R', 'INK3S', 'INK3SUF'])
    expect(r.filing['8650']).toBe(42_000)
  })

  it('files INK3R and INK3S when the förening enters serviceavgifter on 6.2: they are always taxed', () => {
    const r = run({ inputs: { ...ALL_EXEMPT, fieldOverrides: { '8822': true, '8651': 1_000 } } })
    expect(r.blanketter).toEqual(['INK3R', 'INK3S', 'INK3SUF'])
    expect(r.filing['8651']).toBe(1_000)
    // Nothing entered, or 0, leaves the exempt-only filing as it is.
    expect(run({ inputs: { ...ALL_EXEMPT, fieldOverrides: { '8822': true, '8651': 0 } } }).blanketter).toEqual(['INK3SUF'])
  })

  it('files INK3R and INK3S without INK3SUF when the förening is not allmännyttig', () => {
    const r = run({ inputs: { ...ALL_EXEMPT, allmannyttig: false } })
    expect(r.blanketter).toEqual(['INK3R', 'INK3S'])
    expect(r.filing['8640']).toBeUndefined()
    expect(r.filing['8822']).toBeUndefined()
    expect(r.complete).toBe(true)
  })
})

describe('INK3SUF amounts from the exempt accounts', () => {
  const BOOKS = { ...PRE_CLOSING, '3987': -30_000, '3993': -8_000, '6110': 14_000 + 38_000 }

  it('takes 4.2 from the exempt gåvor och bidrag only and waits on a shared one', () => {
    const r = run({
      preClosingRows: tb(BOOKS),
      inputs: { allmannyttig: true, accountTreatments: { '3987': 'exempt', '3993': 'taxable', '3010': 'shared' }, fieldOverrides: { '8822': true } },
    })
    expect(field(r, '8641')).toMatchObject({ value: 30_000, source: 'books', needsInput: false })
    expect(field(r, '8629')).toMatchObject({ needsInput: true, needsInputReason: 'shared_account' })
    expect(field(r, '8640').value).toBe(42_000)
  })

  it('waits on an account not yet classified, and lets the user\'s figure replace the prefill', () => {
    const waiting = run({ preClosingRows: tb(BOOKS), inputs: { allmannyttig: true, accountTreatments: {}, fieldOverrides: {} } })
    expect(field(waiting, '8641')).toMatchObject({ needsInput: true, needsInputReason: 'unclassified_account' })
    const entered = run({ preClosingRows: tb(BOOKS), inputs: { allmannyttig: true, accountTreatments: {}, fieldOverrides: { '8641': 25_000 } } })
    expect(field(entered, '8641')).toMatchObject({ value: 25_000, computed: 0, source: 'override', needsInput: false })
  })

  it('sums the exempt accounts before the öre are dropped, as the INK3R ruta does', () => {
    // Two exempt sales of 10,60 kr: 6.4 is 21 kr, and so is 4.5, not 10 + 10.
    const books = { '1930': 50_000, '3010': -10.6, '3020': -10.6 }
    const r = run({ preClosingRows: tb(books), inputs: { allmannyttig: true, accountTreatments: { '3010': 'exempt', '3020': 'exempt' }, fieldOverrides: { '8822': true } } })
    expect(field(r, '8653').value).toBe(21)
    expect(field(r, '8629').value).toBe(21)
  })

  it('never counts a 4.x ruta that waits while INK3SUF is not filed', () => {
    const r = run({ preClosingRows: tb(BOOKS), inputs: { ...CLASSIFIED, allmannyttig: false } })
    expect(field(r, '8641').needsInput).toBe(true)
    const filedWaiting = r.fields.filter((f) => f.needsInput && f.blankett !== 'INK3SUF').length
    expect(filedWaiting).toBeLessThan(r.fields.filter((f) => f.needsInput).length)
    expect(r.warnings).toContain(`${filedWaiting} rutor behöver din bedömning: konton som är delade eller inte klassade, eller ett belopp som inte kan räknas fram.`)
  })
})
