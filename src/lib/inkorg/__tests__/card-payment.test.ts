import { describe, expect, it } from 'vitest'
import { MAX_CARD_PAYMENT_ROWS, cardPaymentDays, pairCardPayments, type CardPaymentDocument, type CardPaymentRow } from '../card-payment'

// Invented fixtures: a seller, a card and amounts no real company has.
const receipt = (overrides: Partial<CardPaymentDocument> = {}): CardPaymentDocument => ({
  id: 'kvitto',
  total: 459,
  currency: 'SEK',
  totalSek: 459,
  date: '2026-11-10',
  names: ['Lindblom Verktyg AB'],
  card: '4821',
  ...overrides,
})

/** A 120 EUR subscription at a rate of 11.00: 1 320 kr. */
const subscription = (overrides: Partial<CardPaymentDocument> = {}): CardPaymentDocument =>
  receipt({ id: 'abonnemang', total: 120, currency: 'EUR', totalSek: 1320, names: ['Molnbolaget Ltd'], ...overrides })

const row = (id: string, amount: number, date: string, extra: Partial<CardPaymentRow> = {}): CardPaymentRow => ({
  id,
  date,
  amount,
  currency: 'SEK',
  merchant_name: null,
  description: 'KORTKOP',
  original_description: null,
  booked: null,
  ...extra,
})

describe('cardPaymentDays', () => {
  it('runs from five days before the purchase to ten after, as a receipt paid by card settles', () => {
    expect(cardPaymentDays('2026-11-10')).toEqual({ from: '2026-11-05', to: '2026-11-20' })
  })
})

describe('pairCardPayments', () => {
  it('proposes the one row with the amount to the öre in kronor', () => {
    const answer = pairCardPayments([receipt()], [row('tx-1', -459, '2026-11-12')]).get('kvitto')
    expect(answer).toEqual({
      kind: 'one',
      card: '4821',
      row: {
        transaction_id: 'tx-1',
        date: '2026-11-12',
        amount: -459,
        currency: 'SEK',
        counterparty: 'KORTKOP',
        journal_entry_id: null,
        voucher: null,
        agrees: true,
        seller_agrees: false,
        card_agrees: false,
      },
    })
  })

  it('proposes a booked row with its verifikat, for the document to go on it', () => {
    const booked = row('tx-b', -459, '2026-11-11', { booked: { journal_entry_id: 'je-7', voucher: 'A7' } })
    const answer = pairCardPayments([receipt()], [booked]).get('kvitto')
    expect(answer?.kind).toBe('one')
    expect(answer?.kind === 'one' && answer.row).toMatchObject({ transaction_id: 'tx-b', journal_entry_id: 'je-7', voucher: 'A7' })
  })

  it('lists every row when two have the amount: the date cannot tell, so the person picks (tie)', () => {
    const answer = pairCardPayments([receipt()], [row('far', -459, '2026-11-18'), row('near', -459, '2026-11-11')]).get('kvitto')
    expect(answer?.kind).toBe('several')
    // The nearest the purchase first.
    expect(answer?.kind === 'several' && answer.rows.map((r) => r.transaction_id)).toEqual(['near', 'far'])
  })

  it('says none when no row has the amount in the days (none)', () => {
    const rows = [row('other-amount', -460, '2026-11-12'), row('too-early', -459, '2026-11-04'), row('too-late', -459, '2026-11-21'), row('money-in', 459, '2026-11-12')]
    expect(pairCardPayments([receipt()], rows).get('kvitto')).toEqual({ kind: 'none', card: '4821' })
  })

  it('never takes a row that prints another card: another card paid it', () => {
    const rows = [row('other-card', -459, '2026-11-12', { description: 'LINDBLOM VERKTYG K9917' })]
    expect(pairCardPayments([receipt()], rows).get('kvitto')?.kind).toBe('none')
  })

  it('marks a row that prints the card or names the seller as agreeing, and those come first', () => {
    const rows = [
      row('plain', -459, '2026-11-10'),
      row('card', -459, '2026-11-14', { description: 'LINDBLOM VERKTYG K4821' }),
    ]
    const answer = pairCardPayments([receipt()], rows).get('kvitto')
    expect(answer?.kind === 'several' && answer.rows.map((r) => [r.transaction_id, r.card_agrees, r.seller_agrees])).toEqual([
      ['card', true, true],
      ['plain', false, false],
    ])
  })

  it('reads a purchase in another currency through kronor, within the converted tolerance (FX within)', () => {
    // 1 320 kr at Riksbanken's rate; the card issuer charged 1 349,50 kr (2.2 % more), and the row names the seller.
    const rows = [row('fx', -1349.5, '2026-11-12', { description: 'MOLNBOLAGET LTD DUBLIN' })]
    const answer = pairCardPayments([subscription()], rows).get('abonnemang')
    expect(answer?.kind).toBe('one')
    expect(answer?.kind === 'one' && answer.row).toMatchObject({ transaction_id: 'fx', agrees: true, seller_agrees: true })
  })

  it('lists a converted amount alone, never proposes it: several charges of one subscription fit the same total', () => {
    const answer = pairCardPayments([subscription()], [row('fx', -1349.5, '2026-11-12')]).get('abonnemang')
    expect(answer?.kind).toBe('several')
    expect(answer?.kind === 'several' && answer.rows).toHaveLength(1)
  })

  it('takes no kronor row outside the converted tolerance (FX outside)', () => {
    // 9 % either side of 1 320 kr: 1 201,20 to 1 438,80.
    const rows = [row('cheap', -1190, '2026-11-12', { description: 'MOLNBOLAGET LTD' }), row('dear', -1450, '2026-11-12', { description: 'MOLNBOLAGET LTD' })]
    expect(pairCardPayments([subscription()], rows).get('abonnemang')?.kind).toBe('none')
  })

  it('compares in the purchase currency when the row carries the amount the purchase was made in', () => {
    const rows = [row('instructed', -1500, '2026-11-12', { instructed_amount: -120, instructed_currency: 'EUR' })]
    const answer = pairCardPayments([subscription({ totalSek: null })], rows).get('abonnemang')
    expect(answer?.kind === 'one' && answer.row.transaction_id).toBe('instructed')
  })

  it('never converts without a rate, and never converts a kronor purchase (SEK unchanged)', () => {
    expect(pairCardPayments([subscription({ totalSek: null })], [row('fx', -1320, '2026-11-12', { description: 'MOLNBOLAGET LTD' })]).get('abonnemang')?.kind).toBe('none')
    expect(pairCardPayments([receipt()], [row('near', -460, '2026-11-12', { description: 'LINDBLOM VERKTYG' })]).get('kvitto')?.kind).toBe('none')
  })

  it('proposes a row to one purchase only: when another has it among its candidates, both are asked', () => {
    const rows = [row('shared', -459, '2026-11-12')]
    const answers = pairCardPayments([receipt({ id: 'a' }), receipt({ id: 'b', date: '2026-11-11' })], rows)
    expect(answers.get('a')?.kind).toBe('several')
    expect(answers.get('b')?.kind).toBe('several')
  })

  it(`lists at most ${MAX_CARD_PAYMENT_ROWS} rows`, () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(`tx-${i}`, -459, `2026-11-${String(10 + i).padStart(2, '0')}`))
    const answer = pairCardPayments([receipt()], rows).get('kvitto')
    expect(answer?.kind === 'several' && answer.rows).toHaveLength(MAX_CARD_PAYMENT_ROWS)
  })
})
