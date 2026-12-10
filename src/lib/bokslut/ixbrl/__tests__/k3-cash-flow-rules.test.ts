/**
 * Preflight for what a K3 chapter 7 kassaflödesanalys holds
 * (validate/k3-cash-flow-rules.ts), run through the whole K3 preflight. The
 * fixture's statement ties in both years and passes. Amounts invented.
 */
import { describe, expect, it } from 'vitest'
import { k3CashFlowFromStatement } from '../k3-adapters'
import { k3CashFlowOpeningGap } from '../validate/k3-cash-flow-rules'
import { runK3PreflightChecks } from '../validate/k3-rules'
import { makeK3Input } from './fixtures'

const codes = (input: ReturnType<typeof makeK3Input>) => runK3PreflightChecks(input).map((issue) => issue.code)

function setRow(input: ReturnType<typeof makeK3Input>, key: string, amount: number) {
  const row = input.k3!.cashFlow!.rows.find((candidate) => candidate.key === key)!
  row.current = amount
}

describe('kassaflödesanalys content in the K3 preflight', () => {
  it('passes a statement that ties in both years with every line tagged', () => {
    expect(codes(makeK3Input())).toEqual([])
  })

  it('warns of övriga poster, printed untagged, without blocking', () => {
    const input = makeK3Input()
    setRow(input, 'ovriga_poster', 5_000)
    setRow(input, 'forandring_rorelsefordringar', -55_000)
    const issues = runK3PreflightChecks(input)
    expect(issues.map((issue) => [issue.code, issue.severity])).toEqual([['ACC-K3-KFA-UNCLASSIFIED', 'warn']])
  })

  it('warns of a line the K3 taxonomy has no concept for, without blocking', () => {
    const input = makeK3Input()
    setRow(input, 'ovriga_finansiella_poster', 5_000)
    setRow(input, 'erhallen_ranta', -4_000)
    const issues = runK3PreflightChecks(input)
    expect(issues.map((issue) => [issue.code, issue.severity])).toEqual([['ACC-K3-KFA-CONCEPT', 'warn']])
    expect(issues[0].message).toContain('"Övriga finansiella poster"')
  })

  it('passes a statement without a comparative year: the analysis needs none (ÅRL 3 kap. 5 §)', () => {
    const input = makeK3Input()
    const current = Object.fromEntries(input.k3!.cashFlow!.rows.map((row) => [row.key, row.current]))
    input.k3!.cashFlow = k3CashFlowFromStatement({ current: { amounts: current, reconciliation: { is_reconciled: true } }, previous: null })
    expect(codes(input)).toEqual([])
  })

  it('reads nothing more of the summary, which is refused as such', () => {
    const input = makeK3Input()
    setRow(input, 'ovriga_poster', 5_000)
    setRow(input, 'forandring_rorelsefordringar', -55_000)
    input.k3!.cashFlow = { ...input.k3!.cashFlow!, source: 'summary' }
    expect(codes(input)).toEqual(['ACC-K3-KFA-SOURCE'])
  })
})

describe('k3CashFlowOpeningGap', () => {
  it('says when the printed comparison year ends on other likvida medel than the year starts with', () => {
    const cashFlow = makeK3Input().k3!.cashFlow!
    const row = (key: string) => cashFlow.rows.find((candidate) => candidate.key === key)!
    expect(k3CashFlowOpeningGap(cashFlow)).toBeNull()
    row('likvida_medel_ub').previous = 184_000
    expect(k3CashFlowOpeningGap(cashFlow)).toMatch(
      /^Likvida medel vid jämförelseårets slut \(184\s000 kr\) skiljer sig från likvida medel vid årets början \(185\s000 kr\)\.$/,
    )
    // A comparison year that is not printed has nothing to compare.
    for (const candidate of cashFlow.rows) candidate.previous = null
    expect(k3CashFlowOpeningGap(cashFlow)).toBeNull()
  })
})
