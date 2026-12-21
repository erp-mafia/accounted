/**
 * The parts of the kassaflödesanalys lines (K3 7.9 b, 7.11) in the K3
 * document: in whole kronor, which are printed, tagged, and checked before
 * filing. The books are cash-flow-books.ts. Amounts invented.
 */
import { describe, expect, it } from 'vitest'
import { KASSAFLODESANALYS_DETAILS, KASSAFLODESANALYS_LAYOUT, type KassaflodesanalysStatement } from '@/lib/reports/kassaflodesanalys-layout'
import { generateK3IxbrlDocument } from '../document/k3-document'
import { cashFlowRowPrinted, k3CashFlowFromStatement, k3CashFlowInput } from '../k3-adapters'
import { cashFlowKronor } from '../k3-cash-flow-kronor'
import type { K3CashFlowRow } from '../types'
import { runK3PreflightChecks } from '../validate/k3-rules'
import { bookedYear, everyRowStatement, EVERY_ROW_YEAR, YEAR_BEFORE, type Verifikat } from './cash-flow-books'
import { makeK3Input } from './fixtures'

const GROUPS = [...new Set(KASSAFLODESANALYS_DETAILS.map((row) => row.group))]
const printed = (statement: KassaflodesanalysStatement) => k3CashFlowFromStatement(statement).rows.filter(cashFlowRowPrinted)
const only = (entries: Verifikat[], previous: Verifikat[] | null = null): KassaflodesanalysStatement => ({
  method: 'indirect',
  current: bookedYear({ start: '2025-01-01', end: '2025-12-31', entries }),
  previous: previous && bookedYear({ start: '2024-01-01', end: '2024-12-31', entries: previous }),
  previous_status: previous ? 'included' : 'no_previous_period',
})
const amounts = (rows: readonly K3CashFlowRow[], section: K3CashFlowRow['section']) =>
  rows.filter((row) => row.section === section && row.kind !== 'total').map((row) => [row.label, row.current, row.previous])

/** The K3 fixture with the cash flow of a statement. */
function inputWith(statement: KassaflodesanalysStatement) {
  const input = makeK3Input()
  input.k3!.cashFlow = k3CashFlowFromStatement(statement)
  const rr = input.k3!.cashFlow.rows.find((row) => row.key === 'rorelseresultat')!
  input.totals.rorelseresultat = { current: rr.current, previous: rr.previous }
  return input
}
const cashFlowIssues = (input: ReturnType<typeof makeK3Input>) =>
  runK3PreflightChecks(input).filter((issue) => issue.code.startsWith('ACC-K3-KFA'))

describe('the parts in whole kronor', () => {
  it('add up to the printed line in both years, each within a krona of its exact amount', () => {
    const statement = everyRowStatement()
    const kronor = cashFlowKronor(statement)
    for (const [year, exact] of [[kronor.current, statement.current], [kronor.previous!, statement.previous!]] as const) {
      for (const group of GROUPS) {
        const parts = KASSAFLODESANALYS_DETAILS.filter((row) => row.group === group)
        expect(parts.reduce((sum, row) => sum + year[row.key], 0), group).toBe(year[group])
        for (const row of parts) expect(Math.abs(year[row.key] - exact.details![row.key]!)).toBeLessThan(1)
      }
    }
    // 250 000,25 + 90 000,40 + 40 000,40 + 75 000 + 60 000,30: the parts round to one less than the line.
    expect(kronor.current.investering_finansiella).toBe(-515_001)
    expect(kronor.current.forvarv_andelar_intresseforetag).toBe(-90_001)
  })

  it('follow a line the rounding of the statement moved, and never move it', () => {
    let seed = 7
    const next = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    for (let run = 0; run < 200; run++) {
      const line = (debit: string, credit: string): Verifikat => {
        const amount = next(1_000_000) / 100
        return [[debit, amount], [credit, -amount]]
      }
      const statement = only([
        line('1510', '3001'), line('1685', '3001'), line('5010', '2440'), line('5010', '2890'), line('1310', '1930'), line('1331', '1930'),
        line('1320', '1930'), line('1350', '1930'), line('1930', '2350'),
      ])
      const { details, ...lines } = statement.current
      const kronor = cashFlowKronor(statement).current
      const alone = cashFlowKronor({ current: lines, previous: null }).current
      expect(details).toBeDefined()
      for (const row of KASSAFLODESANALYS_LAYOUT) expect(kronor[row.key]).toBe(alone[row.key])
      for (const group of GROUPS) {
        const parts = KASSAFLODESANALYS_DETAILS.filter((row) => row.group === group)
        expect(parts.reduce((sum, row) => sum + kronor[row.key], 0), group).toBe(kronor[group])
      }
    }
  })
})

describe('the rows the document prints', () => {
  it('are the parts with an amount in either year, then the line as their sum', () => {
    const rows = printed(everyRowStatement())
    expect(amounts(rows, 'investering')).toEqual([
      ['Investeringar i immateriella anläggningstillgångar', -40_000, 0],
      ['Försäljning av immateriella anläggningstillgångar', 25_000, 0],
      ['Investeringar i materiella anläggningstillgångar', -220_000, 0],
      ['Försäljning av materiella anläggningstillgångar', 70_000, 0],
      ['Förvärv av andelar i koncernföretag', -250_000, -100_000],
      ['Förvärv av andelar i intresseföretag och gemensamt styrda företag', -90_001, 0],
      ['Förvärv av ägarintressen i övriga företag', -40_000, 0],
      ['Lämnade lån till koncernföretag', -75_000, 0],
      ['Förvärv av övriga finansiella anläggningstillgångar', -60_000, 0],
      ['Summa investeringar i finansiella anläggningstillgångar', -515_001, -100_000],
      ['Avyttring av andelar i koncernföretag', 130_000, 0],
      ['Avyttring av andelar i intresseföretag och gemensamt styrda företag', 45_000, 0],
      ['Avyttring av ägarintressen i övriga företag', 20_000, 0],
      ['Erhållna amorteringar från koncernföretag', 25_000, 0],
      ['Avyttring och amortering av övriga finansiella anläggningstillgångar', 33_000, 0],
      ['Summa försäljning och amortering av finansiella anläggningstillgångar', 253_000, 0],
      ['Förändring av kortfristiga placeringar', -10_000, 0],
    ])
  })

  it('are the part instead of the line when the line has one part (K3 7.11 andra stycket)', () => {
    const rows = printed(only([[['1310', 100], ['1930', -100]], [['1510', 50], ['3001', -50]]]))
    expect(amounts(rows, 'investering')).toEqual([['Förvärv av andelar i koncernföretag', -100, null]])
    const labels = rows.map((row) => row.label)
    expect(labels).toContain('Förändring av kundfordringar')
    expect(labels).not.toContain('Förändring av rörelsefordringar')
    // Nothing moved among the debts: the line, always shown.
    expect(labels).toContain('Förändring av rörelseskulder')
  })

  it('are the line alone when its only part is the rest', () => {
    const rows = printed(only([[['1350', 100], ['1930', -100]], [['1685', 50], ['1930', -50]]]))
    expect(amounts(rows, 'investering')).toEqual([['Investeringar i finansiella anläggningstillgångar', -100, null]])
    expect(rows.some((row) => row.kind === 'detail')).toBe(false)
  })

  it('are the line alone when the books cannot split it in one of the years', () => {
    // 2024 trades one holding for another in one verifikat.
    const statement = only([[['1310', 100], ['1930', -100]]], [[['1310', 200], ['1350', -150], ['1930', -50]]])
    expect(statement.current.details?.forvarv_andelar_koncernforetag).toBe(-100)
    expect(statement.previous!.details).not.toHaveProperty('forvarv_andelar_koncernforetag')
    expect(amounts(printed(statement), 'investering')).toEqual([['Investeringar i finansiella anläggningstillgångar', -100, -50]])
  })

  it('are as they were for a version stored before the parts existed', () => {
    const statement = everyRowStatement()
    const stored = {
      ...statement,
      current: bookedYear(EVERY_ROW_YEAR, false),
      previous: bookedYear(YEAR_BEFORE, false),
    }
    const kronor = cashFlowKronor(stored)
    for (const cashFlow of [k3CashFlowInput({ kassaflodesanalys: { statement: stored, kronor } })!, k3CashFlowInput({ kassaflodesanalys: { statement: stored } })!]) {
      // Every line of the layout with its own label, in order, and nothing else.
      expect(cashFlow.rows.map((row) => [row.key, row.label, row.kind, row.current, row.previous])).toEqual(
        KASSAFLODESANALYS_LAYOUT.map((row) => [row.key, row.label, row.kind, kronor.current[row.key], kronor.previous![row.key]]),
      )
      expect(cashFlow.rows.every((row) => !('detailRows' in row))).toBe(true)
    }
  })
})

describe('the K3 document with the parts', () => {
  it('tags every part and the line as their sum, in the order of the taxonomy', () => {
    const input = inputWith(everyRowStatement())
    const { xhtml } = generateK3IxbrlDocument(input)
    const table = xhtml.slice(xhtml.indexOf('Kassaflödesanalys (kr)'))
    const at = (concept: string) => table.indexOf(`:${concept}"`)
    for (const group of GROUPS) {
      const concepts = [
        ...KASSAFLODESANALYS_DETAILS.filter((row) => row.group === group).map((row) => row.concept),
        KASSAFLODESANALYS_LAYOUT.find((row) => row.key === group)!.concept!,
      ]
      for (const concept of concepts) expect(at(concept), concept).toBeGreaterThan(0)
      expect(concepts.map(at)).toEqual(concepts.map(at).sort((a, b) => a - b))
    }
    expect(table).toMatch(/<tr class="subtotal"><th scope="row" class="indent">Summa förändring av rörelsefordringar<\/th>/)
  })

  it('passes preflight, and is refused when a part no longer adds up to its line', () => {
    const input = inputWith(everyRowStatement())
    expect(cashFlowIssues(input)).toEqual([])
    const broken = input.k3!.cashFlow!.rows.find((row) => row.key === 'forvarv_andelar_koncernforetag')!
    broken.current -= 1
    expect(cashFlowIssues(input)).toEqual([
      {
        code: 'ACC-K3-KFA-SUM',
        severity: 'error',
        message: expect.stringMatching(/räkenskapsåret.*delposterna till "Summa investeringar i finansiella anläggningstillgångar" summerar till/),
      },
    ])
    broken.current += 1
    broken.previous = 0
    expect(cashFlowIssues(input).map((issue) => issue.message)).toEqual([expect.stringMatching(/jämförelseåret.*delposterna/)])
  })
})
