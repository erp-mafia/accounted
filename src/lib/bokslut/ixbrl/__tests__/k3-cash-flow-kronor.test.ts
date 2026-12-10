/**
 * The kassaflödesanalys in whole kronor (k3-cash-flow-kronor.ts): the printed
 * lines add up to the printed subtotals, totals and likvida medel, as
 * preflight (ACC-K3-KFA-SUM, ACC-K3-KFA-TIE) asks. Amounts invented.
 */
import { describe, expect, it } from 'vitest'
import { KASSAFLODESANALYS_LAYOUT } from '@/lib/reports/kassaflodesanalys-layout'
import { cashFlowKronor, RESULT_ANCHOR_TOLERANCE } from '../k3-cash-flow-kronor'
import { cashFlowYear, makeFullCashFlowStatement } from './cash-flow-fixtures'

const LINES = KASSAFLODESANALYS_LAYOUT.filter((row) => row.kind === 'line' && row.section !== 'likvida_medel').map((row) => row.key)

/** Lines add up to every subtotal and total, and årets kassaflöde to the change in likvida medel. */
function expectTies(out: Record<string, number>) {
  const sum = (keys: readonly string[]) => keys.reduce((total, key) => total + out[key], 0)
  const section = (name: string) => LINES.filter((key) => KASSAFLODESANALYS_LAYOUT.find((row) => row.key === key)?.section === name)
  expect(out.kassaflode_lopande).toBe(sum(section('lopande')))
  expect(out.kassaflode_investering).toBe(sum(section('investering')))
  expect(out.kassaflode_finansiering).toBe(sum(section('finansiering')))
  expect(out.arets_kassaflode).toBe(out.kassaflode_lopande + out.kassaflode_investering + out.kassaflode_finansiering)
  expect(out.likvida_medel_ub).toBe(out.likvida_medel_ib + out.arets_kassaflode + out.kursdifferens_likvida_medel)
  for (const value of Object.values(out)) expect(Number.isInteger(value)).toBe(true)
}

const year = (lines: Parameters<typeof cashFlowYear>[0]['lines'], ib = 0, extra: Partial<Parameters<typeof cashFlowYear>[0]> = {}) =>
  cashFlowYear({ start: '2025-01-01', end: '2025-12-31', ib, lines, ...extra })

describe('cashFlowKronor', () => {
  it('keeps a statement in whole kronor as it is, both years', () => {
    const statement = makeFullCashFlowStatement()
    const out = cashFlowKronor(statement)
    for (const row of KASSAFLODESANALYS_LAYOUT) {
      expect(out.current[row.key]).toBe(statement.current.amounts[row.key])
      expect(out.previous?.[row.key]).toBe(statement.previous?.amounts[row.key])
    }
    expectTies(out.current)
  })

  it('moves the line furthest from its exact amount when rounding each line leaves the sum a krona off', () => {
    // 100,50 + 100,50 = 201, but each line rounds up to 101: one of them
    // gives back the krona, so the lines reach likvida medel (0,40 → 201,40).
    const out = cashFlowKronor({ current: year({ rorelseresultat: 100.5, justeringar_ej_kassaflode: 100.5 }, 0.4), previous: null })
    expectTies(out.current)
    expect(out.current.likvida_medel_ib).toBe(0)
    expect(out.current.likvida_medel_ub).toBe(201)
    // A tie in distance: the earlier line gives way.
    expect([out.current.rorelseresultat, out.current.justeringar_ej_kassaflode]).toEqual([100, 101])
  })

  it('prints the resultaträkning’s rörelseresultat when it is the same figure rounded, and moves another line instead', () => {
    const statement = { current: year({ rorelseresultat: 100.5, justeringar_ej_kassaflode: 100.5 }), previous: null }
    const out = cashFlowKronor(statement, { current: 101, previous: null })
    expect(out.current.rorelseresultat).toBe(101)
    expect(out.current.justeringar_ej_kassaflode).toBe(100)
    expectTies(out.current)
  })

  it('keeps the statement’s own result when the resultaträkning’s differs by more than rounding', () => {
    const statement = { current: year({ rorelseresultat: 1_000, erlagd_ranta: -200 }), previous: null }
    const out = cashFlowKronor(statement, { current: 1_000 + RESULT_ANCHOR_TOLERANCE + 1, previous: null })
    expect(out.current.rorelseresultat).toBe(1_000)
    expectTies(out.current)
  })

  it('ties when no movement can take the krona: the rest goes to Justeringar för poster som inte ingår i kassaflödet', () => {
    // Rörelseresultat 100,60 in the books and 102 as the resultaträkning
    // prints it, nothing else moving: 1 000 + 102 would print 1 102 against
    // likvida medel of 1 101 at the end.
    const out = cashFlowKronor({ current: year({ rorelseresultat: 100.6 }, 1_000), previous: null }, { current: 102, previous: null })
    expect(out.current.rorelseresultat).toBe(102)
    expect(out.current.justeringar_ej_kassaflode).toBe(-1)
    expect(out.current.arets_kassaflode).toBe(101)
    expect(out.current.likvida_medel_ib).toBe(1_000)
    expect(out.current.likvida_medel_ub).toBe(1_101)
    expectTies(out.current)
  })

  it('never prints an amount on another line that has none', () => {
    // Only the anchored result line has an amount, so Justeringar takes the krona.
    const out = cashFlowKronor({ current: year({ rorelseresultat: 10.2 }, 0.4), previous: null }, { current: 10, previous: null })
    expect(out.current.rorelseresultat).toBe(10)
    expect(out.current.justeringar_ej_kassaflode).toBe(1)
    for (const key of LINES.filter((key) => key !== 'rorelseresultat' && key !== 'justeringar_ej_kassaflode')) {
      expect(out.current[key]).toBe(0)
    }
    expectTies(out.current)
  })

  it('moves a krona only to a movement with öre, and never past a krona from its exact amount', () => {
    // Rörelseresultat in whole kronor keeps its amount; the kursdifferens,
    // furthest from its exact amount, takes the krona.
    const out = cashFlowKronor({
      current: year({ rorelseresultat: 1_000, erhallen_ranta: 10.42 }, 0.1, { kursdifferens: 0.48 }),
      previous: null,
    })
    expect(out.current.rorelseresultat).toBe(1_000)
    expect(out.current.erhallen_ranta).toBe(10)
    expect(out.current.kursdifferens_likvida_medel).toBe(1)
    expect(out.current.likvida_medel_ub).toBe(1_011)
    expectTies(out.current)
  })

  it('leaves a year that does not reconcile unadjusted, so the difference shows', () => {
    const unreconciled = year({ rorelseresultat: 100.5, justeringar_ej_kassaflode: 100.5 }, 0, { ub: 300 })
    expect(unreconciled.reconciliation.is_reconciled).toBe(false)
    const out = cashFlowKronor({ current: unreconciled, previous: null })
    expect([out.current.rorelseresultat, out.current.justeringar_ej_kassaflode]).toEqual([101, 101])
    expect(out.current.arets_kassaflode).toBe(202)
    expect(out.current.likvida_medel_ub).toBe(300)
  })

  it('keeps the statement’s own result in a year that does not reconcile, even within rounding of the resultaträkning’s', () => {
    // Likvida medel grew by 1 003 kr, the lines give 1 000 kr: taking the
    // resultaträkning's 1 003 kr would make the printed statement tie and
    // hide the difference.
    const unreconciled = year({ rorelseresultat: 1_000 }, 0, { ub: 1_003 })
    expect(unreconciled.reconciliation.is_reconciled).toBe(false)
    const out = cashFlowKronor({ current: unreconciled, previous: null }, { current: 1_003, previous: null })
    expect(out.current.rorelseresultat).toBe(1_000)
    expect(out.current.arets_kassaflode).toBe(1_000)
    expect(out.current.likvida_medel_ub).toBe(1_003)
  })

  it('prints a zero, never a negative zero', () => {
    const out = cashFlowKronor({ current: year({ rorelseresultat: -0.4, erlagd_ranta: 0.4 }), previous: null })
    for (const value of Object.values(out.current)) expect(Object.is(value, -0)).toBe(false)
  })
})
