import { describe, expect, it } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import { computeInk3FirstPage } from '../first-page'
import type { Ink3Field } from '../types'

function rows(balances: Record<string, number>): TrialBalanceRow[] {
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

function surplus(code: string, value: number): Ink3Field {
  return { code, value } as Ink3Field
}

function run(opts: { edition?: string; books?: Record<string, number>; entered?: Record<string, number>; profit?: number; loss?: number } = {}) {
  return computeInk3FirstPage({
    edition: opts.edition ?? '2026P4',
    surplus: { profit: surplus('8695', opts.profit ?? 0), loss: surplus('8795', opts.loss ?? 0) },
    preClosingRows: rows(opts.books ?? {}),
    entered: opts.entered ?? {},
  })
}

const ruta = (r: ReturnType<typeof run>, n: string) => r.fields.find((f) => f.ruta === n)!

describe('INK3 first page', () => {
  it('carries 7.9 and 7.10 to 1.1 and 1.2, not to be changed there', () => {
    const r = run({ profit: 9_000 })
    expect(ruta(r, '1.1')).toMatchObject({ value: 9_000, source: 'computed', overridable: false })
    expect(ruta(r, '1.2')).toMatchObject({ value: 0, source: 'computed' })
    expect(ruta(run({ loss: 4_000 }), '1.2').value).toBe(4_000)
  })

  it('reads 1.3 from the pension premiums on 7410-7419, whole kronor, with the booked särskild löneskatt agreeing', () => {
    // 48 000,60 kr premiums; 24,26 % of 48 000,60 = 11 644,95 kr booked on 7530.
    const r = run({ books: { '7411': 48_000.6, '7530': 11_644.95 } })
    expect(ruta(r, '1.3')).toMatchObject({ value: 48_000, computed: 48_000, source: 'books', overridable: true })
    expect(ruta(r, '1.4').value).toBe(0)
    expect(r.warnings).toEqual([])
  })

  it('puts a negative pension base on 1.4', () => {
    const r = run({ books: { '7411': -2_000 } })
    expect(ruta(r, '1.3').value).toBe(0)
    expect(ruta(r, '1.4').value).toBe(2_000)
  })

  it('warns when other pension accounts carry a balance, until the user enters 1.3', () => {
    const books = { '7411': 10_000, '7530': 2_426, '7420': 5_000 }
    expect(run({ books }).warnings.join(' ')).toMatch(/tjänstepensionsförsäkringsbolaget/)
    const entered = run({ books, entered: { '1.3': 15_000 } })
    expect(ruta(entered, '1.3')).toMatchObject({ value: 15_000, computed: 10_000, source: 'override' })
    expect(entered.warnings).toEqual([])
  })

  it('leaves 1.7 to 1.15 to the user', () => {
    const r = run({ entered: { '1.7': 9_287, '1.15': 20_000 } })
    expect(ruta(r, '1.7')).toMatchObject({ value: 9_287, source: 'input', group: 'fastighetsavgift' })
    expect(ruta(r, '1.11')).toMatchObject({ value: null, source: 'input', group: 'fastighetsskatt' })
    expect(r.fields.map((f) => f.ruta)).not.toContain('1.5')
  })

  it('names 1.15 by the edition: gåva in 2026P4, förnybar el in kWh in 2025P4', () => {
    expect(ruta(run(), '1.15')).toMatchObject({ label: 'Gåva', unit: 'kr' })
    expect(ruta(run({ edition: '2025P4' }), '1.15')).toMatchObject({ label: 'Förnybar el (kilowattimmar)', unit: 'kWh' })
  })
})
