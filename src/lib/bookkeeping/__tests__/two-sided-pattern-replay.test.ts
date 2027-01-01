/**
 * A learned line pattern whose business lines sit on both sides replays to
 * an entry that balances (crm#1746).
 *
 * Ratios are stored normalized over every line whichever side it is on, so
 * tjänstepension (7412) with its särskild löneskatt (7533 against 2514)
 * stores 0.6734 / 0.1633 / 0.1633. Replayed at those ratios the pension took
 * two thirds of the payment and debits never met credits, so the engine
 * refused every booking from such a template. The replay now scales by the
 * net of the larger side over the other.
 */
import { describe, it, expect } from 'vitest'
import {
  buildMappingResultFromCounterpartyTemplate,
  verifikatTemplateShape,
} from '@/lib/bookkeeping/counterparty-templates'
import { generateSlpLines } from '@/lib/bookkeeping/slp-lines'
import { buildTransactionEntryLines } from '@/lib/bookkeeping/transaction-entries'
import { roundOre } from '@/lib/money'
import { makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import type { LinePatternEntry } from '@/types'

/** The pattern production stores for a pension voucher with särskild löneskatt (SIE learner). */
const PENSION: LinePatternEntry[] = [
  { account: '7412', type: 'business', side: 'debit', ratio: 0.6734 },
  { account: '7533', type: 'business', side: 'debit', ratio: 0.1633 },
  { account: '2514', type: 'business', side: 'credit', ratio: 0.1633 },
]

function replay(pattern: LinePatternEntry[], amount: number) {
  const template = makeCategorizationTemplate({
    debit_account: '7412',
    credit_account: '1930',
    vat_treatment: null,
    vat_account: null,
    line_pattern: pattern,
  })
  const tx = makeTransaction({ amount })
  const result = buildMappingResultFromCounterpartyTemplate(
    { template, matchMethod: 'exact_normalized', confidence: 0.9 }, tx, 'aktiebolag',
  )
  const entry = buildTransactionEntryLines(tx, result)
  return {
    lines: entry.map((l) => ({ account: l.account_number, debit: l.debit_amount, credit: l.credit_amount })),
    debits: roundOre(entry.reduce((s, l) => s + l.debit_amount, 0)),
    credits: roundOre(entry.reduce((s, l) => s + l.credit_amount, 0)),
  }
}

describe('two-sided learned pattern replay (crm#1746)', () => {
  it('books the whole payment as pension and the löneskatt beside it, balanced', () => {
    const { lines, debits, credits } = replay(PENSION, -11000)
    expect(debits).toBe(credits)
    expect(lines).toEqual([
      { account: '7412', debit: 11000, credit: 0 },
      { account: '7533', debit: 2668.6, credit: 0 },
      { account: '2514', debit: 0, credit: 2668.6 },
      { account: '1930', debit: 0, credit: 11000 },
    ])
  })

  it('replays the pattern a pension verifikat teaches the same way', () => {
    const shape = verifikatTemplateShape([
      { account: '7412', amount: 10000 },
      { account: '7533', amount: 2426 },
      { account: '2514', amount: -2426 },
      { account: '1930', amount: -10000 },
    ])
    expect(shape?.linePattern).toEqual(PENSION)
    const { debits, credits, lines } = replay(shape!.linePattern!, -10000)
    expect(debits).toBe(credits)
    expect(lines.find((l) => l.account === '7412')).toEqual({ account: '7412', debit: 10000, credit: 0 })
  })

  // The stored shares have four decimals, so the löneskatt came out at 24.25 %
  // of the pension: a verifikat did not even replay to its own amounts.
  it.each([
    [5064, 1228.53],
    [5048, 1224.64],
    [10000, 2426],
    [125000, 30325],
  ])('books the löneskatt of a pension of %d as %d', (pension, tax) => {
    const shape = verifikatTemplateShape([
      { account: '7410', amount: pension },
      { account: '7533', amount: tax },
      { account: '2514', amount: -tax },
      { account: '1930', amount: -pension },
    ])
    const { lines } = replay(shape!.linePattern!, -pension)
    expect(lines).toEqual([
      { account: '7410', debit: pension, credit: 0 },
      { account: '7533', debit: tax, credit: 0 },
      { account: '2514', debit: 0, credit: tax },
      { account: '1930', debit: 0, credit: pension },
    ])
  })

  it('takes the löneskatt of the pension lines only when another cost is paid with them', () => {
    const shape = verifikatTemplateShape([
      { account: '7412', amount: 3000 },
      { account: '7411', amount: 1000 },
      { account: '6570', amount: 50 },
      { account: '7533', amount: 970.4 },
      { account: '2514', amount: -970.4 },
      { account: '1930', amount: -4050 },
    ])
    const { lines, debits, credits } = replay(shape!.linePattern!, -4050)
    expect(debits).toBe(credits)
    const booked = (account: string) => lines.find((l) => l.account === account)!
    const pension = booked('7412').debit + booked('7411').debit
    expect(booked('7533').debit).toBe(generateSlpLines(pension)[0].debit_amount)
    expect(booked('2514').credit).toBe(booked('7533').debit)
  })

  it('books no rounding when the two legs were stored a rounding apart', () => {
    // Six pension lines: the remainder of their rounding lands on 7533.
    const shape = verifikatTemplateShape([
      ...[1000, 1100, 1200, 1300, 1400, 1550].map((amount) => ({ account: '7412', amount })),
      { account: '7533', amount: 1831.63 },
      { account: '2514', amount: -1831.63 },
      { account: '1930', amount: -7550 },
    ])
    const stored = (account: string) => shape!.linePattern!.find((l) => l.account === account)!.ratio
    expect(stored('7533')).not.toBe(stored('2514'))
    const { lines, debits, credits } = replay(shape!.linePattern!, -100000)
    expect(debits).toBe(credits)
    const pension = roundOre(lines.filter((l) => l.account === '7412').reduce((sum, l) => sum + l.debit, 0))
    expect(Math.abs(pension - 100000)).toBeLessThan(0.05)
    expect(lines.find((l) => l.account === '7533')!.debit).toBe(generateSlpLines(pension)[0].debit_amount)
    expect(lines.find((l) => l.account === '3740')?.debit ?? 0).toBeLessThan(0.05)
  })

  it('still books a payment whose pension is too small to have a stored share', () => {
    const shape = verifikatTemplateShape([
      { account: '6570', amount: 99990 },
      { account: '7412', amount: 10 },
      { account: '7533', amount: 2.43 },
      { account: '2514', amount: -2.43 },
      { account: '1930', amount: -100000 },
    ])
    const { debits, credits } = replay(shape!.linePattern!, -100000)
    expect(debits).toBe(credits)
  })

  it('keeps the learned share when the pair is not 24.26 % of the pension', () => {
    const shape = verifikatTemplateShape([
      { account: '7412', amount: 10000 },
      { account: '7533', amount: 2000 },
      { account: '2514', amount: -2000 },
      { account: '1930', amount: -10000 },
    ])
    const { lines } = replay(shape!.linePattern!, -10000)
    const tax = lines.find((l) => l.account === '7533')!.debit
    expect(Math.abs(tax - 2000)).toBeLessThan(2)
    expect(tax).not.toBe(2426)
  })

  it('leaves a one-sided pattern exactly as before', () => {
    const { lines } = replay(
      [
        { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
        { account: '6540', type: 'business', side: 'debit', ratio: 0.6 },
        { account: '5420', type: 'business', side: 'debit', ratio: 0.4 },
      ],
      -1250,
    )
    expect(lines).toEqual([
      { account: '2641', debit: 250, credit: 0 },
      { account: '6540', debit: 600, credit: 0 },
      { account: '5420', debit: 400, credit: 0 },
      { account: '1930', debit: 0, credit: 1250 },
    ])
  })
})
