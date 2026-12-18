/**
 * The tax proposal of each year against the answer key, and in a closed year
 * against the declaration and the årsredovisning: three readings of one result. The stock count and the
 * depreciation are booked as year_end vouchers and stand in the key's result
 * like any other line, so a proposal that left one out cannot agree with it.
 *
 * The non-deductible representation is added back before the cap and the tax
 * (IL 30 kap. 5 §: the cap is 25 % of the överskott before the avsättning).
 *
 * The company books its bolagsskatt by hand on the balansdag and sets nothing
 * aside. The close leaves that tax on 8910, so in a closed year the step reads
 * it back as booked and still offers the avsättning; in the year still open
 * nothing is booked yet, and the step proposes the tax.
 */
import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import { loadSimCompany } from './company'

const { state, plan, key, doors } = loadSimCompany()

const closedYears = plan.events.flatMap((event) => (event.type === 'year_end' ? [event.year] : []))
const taxedYears = plan.events.flatMap((event) => (event.type === 'corporate_tax' ? [event.year] : []))
// A year still open with no profit yet (a build stopped early in it) has nothing to set aside or tax.
const openYears = Object.keys(key.years)
  .map(Number)
  .filter((year) => !taxedYears.includes(year) && key.years[year].resultBeforeTax > 0)

interface Row {
  label: string
  current: number | null
}

interface Disposition {
  kind: string
  amount: number
  signedAmount?: number
}

function expectKronor(actual: number, expected: number): void {
  expect(Math.abs(actual - expected), `${actual} against ${expected}`).toBeLessThanOrEqual(1)
}

/**
 * The avsättning and the tax by the key, next to what the step offers: the
 * överavskrivning and the särskild löneskatt it proposes come off the result
 * first, the avsättning takes 25 % of the överskott, and what is left is taxed
 * on a base floored to a whole ten kronor, the öre of the tax dropped.
 */
function capAndTax(year: number, proposals: Disposition[]) {
  const figures = key.years[year]
  const offered = (kind: string) => proposals.find((item) => item.kind === kind)
  const afterDispositions = figures.resultBeforeTax
    - (offered('overavskrivningar')?.signedAmount ?? 0)
    - (offered('sarskild_loneskatt')?.amount ?? 0)
  const surplus = afterDispositions + figures.nonDeductibleCosts
  const avsattning = Math.floor(Math.floor(surplus) * 0.25)
  return {
    avsattning,
    resultAfterAvsattning: afterDispositions - avsattning,
    tax: Math.trunc(roundOre((Math.floor((surplus - avsattning) / 10) * 10) * 0.206)),
  }
}

const proposalFor = (year: number) =>
  doors.call('gnubok_propose_dispositioner', { fiscal_period_id: state.fiscalPeriods[year] })

describe.each(closedYears)('the tax proposal for %i', (year) => {
  const figures = key.years[year]
  const fiscal_period_id = state.fiscalPeriods[year]
  const proposal = () => proposalFor(year)

  it('starts from the result the key gives', async () => {
    const { netResultBefore } = await proposal()
    expect(netResultBefore).toBe(figures.resultBeforeTax)
  })

  it('agrees with the declaration and the årsredovisning', async () => {
    const [{ netResultBefore }, { ink2s }, { report }] = await Promise.all([
      proposal(),
      doors.call('gnubok_get_ink2_declaration', { period_id: fiscal_period_id }),
      doors.call('gnubok_preview_arsredovisning', { fiscal_period_id }),
    ])
    const beforeTax = (report.resultatrakning as Row[]).find((row) => row.label === 'Resultat före skatt')
    expectKronor(ink2s['7650'] + ink2s['7651'] - ink2s['7750'], netResultBefore)
    expectKronor(beforeTax?.current ?? Number.NaN, netResultBefore)
  })

  it('caps the periodiseringsfond at 25 % of it and taxes what is left', async () => {
    const { proposals, taxAdjustments, taxBasis } = await proposal()
    const expected = capAndTax(year, proposals)
    // The tax with the proposals booked: the booked result and each one's effect on it.
    const pendingEffect = (taxBasis.pending as Array<{ resultEffect: number }>)
      .reduce((total, item) => total + item.resultEffect, 0)
    expect(proposals.find((item: Disposition) => item.kind === 'periodiseringsfond_avsattning')?.amount)
      .toBe(expected.avsattning)
    expect(taxBasis.bookedResultBeforeTax + pendingEffect).toBeCloseTo(expected.resultAfterAvsattning, 2)
    expect(taxAdjustments.nonDeductibleExpenses).toBe(figures.nonDeductibleCosts)
    expect(taxBasis.taxWithProposals).toBe(expected.tax)
  })

  it('reads back the tax the company booked, as the key gives it', async () => {
    const { proposals, completedDispositions, taxBasis } = await proposal()
    const tax = (completedDispositions as Array<{ kind: string; amount: number; status: string }>)
      .find((item) => item.kind === 'bolagsskatt')
    expect(proposals.some((item: Disposition) => item.kind === 'bolagsskatt')).toBe(false)
    expect(tax?.amount).toBe(figures.corporateTax)
    expect(taxBasis.bookedResultBeforeTax).toBe(figures.resultBeforeTax)
    expect(taxBasis.taxAsBooked).toBe(figures.corporateTax)
    // The tax was booked on the whole result, while the step's tax counts the
    // avsättning it still offers: lower, so it marks the booked tax for correction.
    expect(capAndTax(year, proposals).tax).toBeLessThan(figures.corporateTax)
    expect(tax?.status).toBe('needs_correction')
  })
})

describe.each(openYears)('the tax proposal for %i, the year still open', (year) => {
  const figures = key.years[year]
  const proposal = () => proposalFor(year)

  it('starts from the result the key gives', async () => {
    const { netResultBefore } = await proposal()
    expect(netResultBefore).toBe(figures.resultBeforeTax)
  })

  it('caps the periodiseringsfond at 25 % of it and proposes the tax on what is left', async () => {
    const { proposals } = await proposal()
    const expected = capAndTax(year, proposals)
    const find = (kind: string) => proposals.find((item: Disposition) => item.kind === kind)
    const tax = find('bolagsskatt')
    // Not booked yet either: 24,26 % of the year's pension premiums, in whole kronor.
    expect(find('sarskild_loneskatt')?.amount).toBe(Math.round(figures.pensionCosts * 0.2426))
    expect(find('periodiseringsfond_avsattning')?.amount).toBe(expected.avsattning)
    expect(tax?.computation.resultBeforeTax).toBeCloseTo(expected.resultAfterAvsattning, 2)
    expect(tax?.computation.nonDeductibleExpenses).toBe(figures.nonDeductibleCosts)
    expect(tax?.amount).toBe(expected.tax)
  })
})
