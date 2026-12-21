/**
 * The kassaflödesanalys as the Balansräkning step shows it: the rows the
 * document prints, under the heading of each part. Amounts invented.
 */
import { describe, expect, it } from 'vitest'
import { k3CashFlowFromStatement } from '@/lib/bokslut/ixbrl/k3-adapters'
import { everyRowStatement } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-books'
import { makeFullCashFlowStatement } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-fixtures'
import { cashFlowHasPreviousYear, cashFlowStatementRows } from '../cash-flow'

describe('cashFlowStatementRows', () => {
  const statement = makeFullCashFlowStatement()
  const rows = cashFlowStatementRows(k3CashFlowFromStatement(statement))

  it('shows the rows the document prints, each part under its heading', () => {
    expect(rows.filter((row) => row.is_heading).map((row) => row.label)).toEqual([
      'Den löpande verksamheten',
      'Investeringsverksamheten',
      'Finansieringsverksamheten',
    ])
    const labels = rows.map((row) => row.label)
    // Gross loans (K3 7.11) and koncernbidrag by direction in finansieringsverksamheten.
    expect(labels.slice(labels.indexOf('Finansieringsverksamheten'))).toEqual([
      'Finansieringsverksamheten',
      'Upptagna lån',
      'Amortering av lån',
      'Erhållna koncernbidrag',
      'Lämnade koncernbidrag',
      'Utbetald utdelning',
      'Kassaflöde från finansieringsverksamheten',
      'Årets kassaflöde',
      'Likvida medel vid årets början',
      'Likvida medel vid årets slut',
    ])
    // Lines with no amount in either year are not printed.
    expect(labels).not.toContain('Nyemission')
    expect(labels).not.toContain('Övriga poster')
  })

  it('carries both years and marks the subtotals and the totals', () => {
    expect(rows.find((row) => row.label === 'Upptagna lån')).toEqual({
      label: 'Upptagna lån',
      current: 100_000,
      previous: 0,
      indent: 1,
    })
    expect(rows.find((row) => row.label === 'Kassaflöde från den löpande verksamheten före förändringar av rörelsekapital')).toMatchObject({
      is_total: true,
      indent: 1,
    })
    expect(rows.find((row) => row.label === 'Årets kassaflöde')).toMatchObject({ is_total: true, indent: 0, current: 85_000, previous: 35_000 })
    expect(rows.find((row) => row.label === 'Likvida medel vid årets slut')).toMatchObject({ is_total: true, indent: 0, current: 270_000, previous: 185_000 })
  })

  it('shows the parts of a line as posts, the line under them as their sum', () => {
    const split = cashFlowStatementRows(k3CashFlowFromStatement(everyRowStatement()))
    expect(split.find((row) => row.label === 'Förändring av kundfordringar')).toEqual({
      label: 'Förändring av kundfordringar',
      // 45 000,40, with the krona 12 000,35 beside it leaves of the line's 57 000,75.
      current: -45_001,
      previous: -120_000,
      indent: 1,
    })
    expect(split.find((row) => row.label === 'Summa förändring av rörelsefordringar')).toMatchObject({ is_total: true, indent: 1 })
  })

  it('knows whether the statement has the comparative year', () => {
    expect(cashFlowHasPreviousYear(k3CashFlowFromStatement(statement))).toBe(true)
    expect(cashFlowHasPreviousYear(k3CashFlowFromStatement({ ...statement, previous: null }))).toBe(false)
  })
})
