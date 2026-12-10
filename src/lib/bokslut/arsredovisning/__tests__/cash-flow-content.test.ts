/**
 * What an included K3 kassaflödesanalys must hold before the document can be
 * locked (cash-flow-content.ts), and the principle paragraph it adds to the
 * redovisningsprinciper. Amounts invented.
 */
import { describe, expect, it } from 'vitest'
import { k3CashFlowInput } from '@/lib/bokslut/ixbrl/k3-adapters'
import { cashFlowKronor } from '@/lib/bokslut/ixbrl/k3-cash-flow-kronor'
import { k3CashFlowOpeningGap } from '@/lib/bokslut/ixbrl/validate/k3-cash-flow-rules'
import { cashFlowYear, makeFullCashFlowStatement } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-fixtures'
import type { KassaflodesanalysStatement } from '@/lib/reports/kassaflodesanalys-layout'
import { cashFlowContentIssues, cashFlowPrinciples } from '../cash-flow-content'
import type { CashFlowOmissionState } from '../types'

const allowed: CashFlowOmissionState = { rule: 'allowed', requested: false, confirmed: false, omitted: false }
const forbidden: CashFlowOmissionState = { rule: 'forbidden', requested: false, confirmed: false, omitted: false }

function report(
  statement: KassaflodesanalysStatement,
  omission = allowed,
  rorelseresultat: Parameters<typeof cashFlowKronor>[1] = null,
) {
  return {
    kassaflodesanalys: {
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      statement,
      kronor: cashFlowKronor(statement, rorelseresultat),
    },
    kassaflodesanalys_omission: omission,
  }
}

describe('cashFlowContentIssues', () => {
  it('finds nothing in a full statement that ties in both years', () => {
    expect(cashFlowContentIssues(report(makeFullCashFlowStatement()))).toEqual([])
  })

  it('reads nothing of a statement left out or a version stored with the earlier summary', () => {
    expect(cashFlowContentIssues({ kassaflodesanalys: undefined, kassaflodesanalys_omission: allowed })).toEqual([])
    const summary = { total_cash_flow: 1, reconciliation: { is_reconciled: false } }
    expect(cashFlowContentIssues({ kassaflodesanalys: summary as never, kassaflodesanalys_omission: allowed })).toEqual([])
  })

  it('blocks a year that does not tie to likvida medel, and says a mindre företag may leave the statement out', () => {
    const statement = makeFullCashFlowStatement()
    statement.previous = cashFlowYear({ start: '2024-01-01', end: '2024-12-31', ib: 150_000, ub: 185_000, lines: { rorelseresultat: 34_000 } })
    const [issue] = cashFlowContentIssues(report(statement))
    expect(issue).toMatchObject({ code: 'AR-K3-CASHFLOW-NOT-RECONCILED', severity: 'error', section: 'statements' })
    expect(issue.message).toContain('jämförelseåret')
    expect(issue.message).toMatch(/med 1\s000 kr\.$/)
    expect(issue.remediation).toContain('kan utelämnas')
    // A större företag cannot leave it out: the remedy does not offer it.
    expect(cashFlowContentIssues(report(statement, forbidden))[0].remediation).not.toContain('utelämnas')
  })

  it('blocks a statement whose printed whole kronor do not tie, as preflight would refuse it', () => {
    const value = report(makeFullCashFlowStatement())
    value.kassaflodesanalys.kronor.current.likvida_medel_ub += 1
    const issues = cashFlowContentIssues(value)
    expect(issues).toEqual([expect.objectContaining({ code: 'AR-K3-CASHFLOW-TIE', severity: 'error', section: 'statements' })])
    expect(issues[0].message).toContain('räkenskapsåret')
    expect(issues[0].remediation).toContain('kan utelämnas')
  })

  it('blocks a comparison year that ends on other likvida medel than the year starts with, as preflight would refuse it', () => {
    const statement = makeFullCashFlowStatement()
    // The comparison year ends on 185 000; the year opens on 190 000.
    statement.current = cashFlowYear({ start: '2025-01-01', end: '2025-12-31', ib: 190_000, lines: { rorelseresultat: 50_000 } })
    const value = report(statement)
    const issues = cashFlowContentIssues(value)
    expect(issues).toEqual([expect.objectContaining({ code: 'AR-K3-CASHFLOW-TIE', severity: 'error', section: 'statements' })])
    // The finding as preflight states it, from the rows the document prints.
    expect(issues[0].message).toBe(k3CashFlowOpeningGap(k3CashFlowInput(value)!))
    expect(issues[0].message).toMatch(/\(185\s000 kr\).*\(190\s000 kr\)/)
    expect(issues[0].remediation).toContain('Korrigera ingående balanser')
    expect(issues[0].remediation).toContain('kan utelämnas')
    expect(cashFlowContentIssues(report(statement, forbidden))[0].remediation).not.toContain('utelämnas')
    // Without a printed comparison year there is nothing to compare.
    expect(cashFlowContentIssues(report({ ...statement, previous: null, previous_status: 'no_activity' }))).toEqual([])
  })

  it('lets a statement lock whose rounding the resultaträkning\'s figure leaves a krona off', () => {
    // Rörelseresultat 100,60 in the books, 102 as the resultaträkning prints it.
    const current = cashFlowYear({ start: '2025-01-01', end: '2025-12-31', ib: 1_000, lines: { rorelseresultat: 100.6 } })
    const statement: KassaflodesanalysStatement = { method: 'indirect', current, previous: null, previous_status: 'no_previous_period' }
    const value = report(statement, allowed, { current: 102, previous: null })
    expect(value.kassaflodesanalys.kronor.current.likvida_medel_ub).toBe(1_101)
    expect(cashFlowContentIssues(value)).toEqual([])
  })

  it('warns of övriga poster, naming the accounts, without blocking', () => {
    const statement = makeFullCashFlowStatement()
    statement.current = cashFlowYear({
      start: '2025-01-01',
      end: '2025-12-31',
      ib: 185_000,
      lines: { rorelseresultat: 50_000, ovriga_poster: 35_000 },
      unclassifiedAccounts: ['9999'],
    })
    const issues = cashFlowContentIssues(report(statement))
    expect(issues).toEqual([expect.objectContaining({ code: 'AR-K3-CASHFLOW-UNCLASSIFIED', severity: 'warning' })])
    expect(issues[0].message).toContain('(konto 9999)')
    expect(issues[0].message).toContain('lämnas otaggad')
  })

  it('warns of a line the K3 taxonomy has no concept for, without blocking', () => {
    const statement = makeFullCashFlowStatement()
    statement.current = cashFlowYear({
      start: '2025-01-01',
      end: '2025-12-31',
      ib: 185_000,
      lines: { rorelseresultat: 80_000, ovriga_finansiella_poster: 5_000 },
    })
    const issues = cashFlowContentIssues(report(statement))
    expect(issues).toEqual([expect.objectContaining({ code: 'AR-K3-CASHFLOW-NO-CONCEPT', severity: 'warning' })])
    expect(issues[0].message).toContain('"Övriga finansiella poster"')
  })

  it('asks for no comparative year: the statement shows one when the year has movements', () => {
    const statement: KassaflodesanalysStatement = { ...makeFullCashFlowStatement(), previous: null, previous_status: 'no_activity' }
    expect(cashFlowContentIssues(report(statement))).toEqual([])
  })

  it('asks for a check of likvida medel accounts that K3 7.4 may not count', () => {
    const statement = makeFullCashFlowStatement()
    statement.current = { ...statement.current, likvida_medel: { ...statement.current.likvida_medel, accounts: ['1930', '1950', '1973'] } }
    const issues = cashFlowContentIssues(report(statement))
    expect(issues).toEqual([
      expect.objectContaining({ code: 'AR-K3-CASHFLOW-LIKVIDA-MEDEL', severity: 'warning', section: 'statements' }),
    ])
    expect(issues[0].message).toMatch(/^Konto 1950, 1973 räknas som likvida medel/)
    const extra = makeFullCashFlowStatement()
    extra.current = {
      ...extra.current,
      likvida_medel: {
        ...extra.current.likvida_medel,
        definition: { ...extra.current.likvida_medel.definition, extra_accounts: ['1810'] },
        accounts: ['1810', '1930'],
      },
    }
    expect(cashFlowContentIssues(report(extra))[0].message).toMatch(/^Konto 1810 /)
  })
})

describe('cashFlowPrinciples', () => {
  it('gives the paragraph only for a chapter 7 statement the document keeps, with its taxonomy concept', () => {
    expect(cashFlowPrinciples({ kassaflodesanalys: undefined })).toEqual([])
    expect(cashFlowPrinciples({ kassaflodesanalys: { total_cash_flow: 1 } as never })).toEqual([])
    const [principle] = cashFlowPrinciples(report(makeFullCashFlowStatement()))
    expect(principle.concept).toBe('RedovisningsprinciperKassaflodesanalys')
    expect(principle.text).toMatch(/^Kassaflödesanalys: Kassaflödesanalysen är upprättad enligt indirekt metod\./)
    expect(principle.text).not.toContain('koncernkonto')
  })

  it('names the koncernkonto only when it is counted and holds a balance', () => {
    const year = (koncernkonto: { ib: number; ub: number }, start = '2026-01-01') =>
      cashFlowYear({ start, end: start.replace('-01-01', '-12-31'), ib: 100_000, koncernkonto, lines: { rorelseresultat: 10_000 } })
    const statement = (current: ReturnType<typeof year>): KassaflodesanalysStatement => ({
      method: 'indirect',
      current,
      previous: null,
      previous_status: 'no_previous_period',
    })
    expect(cashFlowPrinciples(report(statement(year({ ib: 20_000, ub: 0 }))))[0].text).toMatch(
      / Bolagets andel av medel på koncernkonto redovisas som likvida medel\.$/,
    )
    expect(cashFlowPrinciples(report(statement(year({ ib: 0, ub: 0 }))))[0].text).not.toContain('koncernkonto')
  })
})
