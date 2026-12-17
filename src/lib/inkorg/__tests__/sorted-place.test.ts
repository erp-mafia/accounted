/**
 * Inkommande reads the inflow sorter's decision on an item: a reminder or a
 * copy it linked leaves Behöver dig and the counts and is named in its door
 * for the notice window, a task is not listed at all (Att göra's Hantera
 * lists it), a credit note it linked stays. Without the decision on the row
 * (the sorter off) every reading answers as before. And the one line a row
 * says about the decision.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { creditLinkNumber, sortedLine } from '../sorted-line'
import { doorsInUse, needCount, needsYou, queueFor, stillInInbox, ROUTED_AWAY_NOTICE_MS, type InkorgItem } from '../items'
import { makeItem, reading } from './fixtures'

const NOW = Date.parse('2026-12-17T12:00:00Z')
const JUST_NOW = '2026-12-17T11:00:00Z'
const LONG_AGO = new Date(NOW - ROUTED_AWAY_NOTICE_MS - 60_000).toISOString()

const invoiceReading = (number: string | null, creditedInvoiceNumber?: string) =>
  reading({ documentKind: creditedInvoiceNumber ? 'credit_note' : 'supplier_invoice', invoice: { invoiceNumber: number, creditedInvoiceNumber } })

function reminder(overrides: Partial<InkorgItem> = {}): InkorgItem {
  return makeItem({
    id: 'reminder',
    source: 'email',
    extracted_data: invoiceReading('1234'),
    sorted_as: 'link_invoice',
    sort_reason: 'reminder_invoice_number',
    sorted_at: JUST_NOW,
    concerns_supplier_invoice_id: 'si-1',
    ...overrides,
  })
}

const task = (overrides: Partial<InkorgItem> = {}) =>
  makeItem({ id: 'task', source: 'email', extracted_data: reading({ documentKind: 'government_letter' }), sorted_as: 'task', sort_reason: 'authority_letter', sorted_at: JUST_NOW, ...overrides })

const credit = (overrides: Partial<InkorgItem> = {}) =>
  makeItem({
    id: 'credit',
    source: 'email',
    extracted_data: invoiceReading('K-9', '1234'),
    sorted_as: 'link_invoice',
    sort_reason: 'credit_billing_reference',
    sorted_at: JUST_NOW,
    concerns_supplier_invoice_id: 'si-1',
    ...overrides,
  })

describe('the Inkorg with the sorter on', () => {
  it('takes a reminder or a copy the sorter linked out of Behöver dig and the counts', () => {
    const items = [reminder(), reminder({ id: 'copy', sort_reason: 'copy_same_document' }), makeItem({ id: 'plain' })]
    expect(items.map(needsYou)).toEqual([false, false, true])
    expect(needCount(items)).toBe(1)
    expect(stillInInbox(reminder())).toBe(false)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('names a linked reminder in its door for the notice window, never in Behöver dig', () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const recent = reminder()
    const old = reminder({ id: 'old', sorted_at: LONG_AGO })
    const door = { kind: 'door', door: 'intake_email' } as const
    expect(queueFor([recent, old], door).map((i) => i.id)).toEqual(['reminder'])
    expect(queueFor([recent, old], { kind: 'need' })).toEqual([])
    // Counted as waiting in no door.
    expect(doorsInUse([recent])).toEqual([{ door: 'intake_email', waiting: 0 }])
  })

  it('lists a task nowhere in the Inkorg, open or handled', () => {
    for (const item of [task(), task({ handled_at: JUST_NOW })]) {
      expect(needsYou(item)).toBe(false)
      expect(stillInInbox(item)).toBe(false)
      expect(queueFor([item], { kind: 'door', door: 'intake_email' })).toEqual([])
    }
  })

  it('keeps a credit note it linked waiting: it is credited from there', () => {
    expect(needsYou(credit())).toBe(true)
    expect(stillInInbox(credit())).toBe(true)
  })

  it('keeps a reminder that is only proposed, or that a person unlinked, where it was', () => {
    expect(needsYou(reminder({ concerns_supplier_invoice_id: null }))).toBe(true)
    expect(needsYou(reminder({ sorted_as: 'inkommande', sort_reason: 'person_returned', concerns_supplier_invoice_id: null }))).toBe(true)
  })

  it('reads as before without the decision on the row (the sorter off)', () => {
    const plain = makeItem({ id: 'reminder', source: 'email', extracted_data: invoiceReading('1234') })
    expect(needsYou(plain)).toBe(true)
    expect(stillInInbox(plain)).toBe(true)
  })
})

describe('sortedLine: what a row says about the decision', () => {
  it('names a linked reminder or copy, and the invoice it is linked to', () => {
    expect(sortedLine(reminder())).toEqual({ key: 'sorted_reminder_linked', number: '1234' })
    expect(sortedLine(reminder({ sort_reason: 'copy_invoice_number' }))).toEqual({ key: 'sorted_copy_linked', number: '1234' })
    expect(sortedLine(reminder({ extracted_data: invoiceReading(null) }))).toEqual({ key: 'sorted_reminder_linked', number: null })
  })

  it('names a credit note by the invoice it credits, linked or not', () => {
    expect(sortedLine(credit())).toEqual({ key: 'sorted_credit', number: '1234' })
    expect(sortedLine(credit({ concerns_supplier_invoice_id: null, sort_confidence: 'strong' } as Partial<InkorgItem>))).toEqual({ key: 'sorted_credit', number: '1234' })
  })

  it('names a reminder that stays: a fee, no registered invoice, a link only proposed', () => {
    expect(sortedLine(reminder({ sorted_as: 'inkommande', sort_reason: 'reminder_with_fee', concerns_supplier_invoice_id: null }))).toEqual({
      key: 'sorted_reminder_with_fee',
      number: '1234',
    })
    expect(sortedLine(reminder({ sorted_as: 'inkommande', sort_reason: 'reminder_unmatched', concerns_supplier_invoice_id: null }))).toEqual({
      key: 'sorted_reminder',
      number: '1234',
    })
    expect(sortedLine(reminder({ concerns_supplier_invoice_id: null }))).toEqual({ key: 'sorted_reminder', number: '1234' })
  })

  it('names an order confirmation paired with its bank row', () => {
    expect(sortedLine(makeItem({ sorted_as: 'bank_pair', sort_reason: 'order_confirmation' }))).toEqual({ key: 'sorted_order_paired', number: null })
    expect(sortedLine(makeItem({ sorted_as: 'bank_pair', sort_reason: 'booking_confirmation' }))).toEqual({ key: 'sorted_booking_paired', number: null })
  })

  it('says nothing of a plain receipt or invoice, a person unlinked item, or a row with no decision', () => {
    for (const reason of ['purchase', 'person_upload', 'unread', 'unknown', 'bill_seen', 'own_sale', 'person_returned']) {
      expect(sortedLine(makeItem({ sorted_as: 'inkommande', sort_reason: reason }))).toBeNull()
    }
    expect(sortedLine(makeItem({ extracted_data: invoiceReading('1234') }))).toBeNull()
  })

  it("gives the Bokför row's credit chip only for a linked credit note", () => {
    expect(creditLinkNumber(credit())).toEqual({ number: '1234' })
    expect(creditLinkNumber(credit({ concerns_supplier_invoice_id: null }))).toBeNull()
    expect(creditLinkNumber(reminder())).toBeNull()
  })
})
