import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { samePurchaseItems } from '../same-purchase'
import { focusDecision } from '../decision'
import type { InkorgItem } from '../items'
import { makeItem, reading } from './fixtures'
import { PURCHASE_BASIS_RANK, purchaseSubjectKey, readsAsSamePurchase, type SamePurchaseBasis } from '@/lib/documents/same-purchase-reading'

/**
 * A café receipt forwarded to the inbox address in October and booked, then
 * read again from the connected mailbox in December: the mail text rendered
 * anew, so the bytes differ, and the reading took no number off it.
 */
function receipt(id: string, overrides: Partial<InkorgItem> = {}, read: Parameters<typeof reading>[0] = {}): InkorgItem {
  return makeItem({
    id,
    kind_hint: null,
    created_at: id.startsWith('old') ? '2026-10-26T18:15:00.000Z' : '2026-12-21T15:16:00.000Z',
    email_subject: id.startsWith('old') ? 'Fwd: Receipt from Example Cafe #TRE6' : 'Receipt from Example Cafe #TRE6',
    extracted_data: reading({
      documentKind: 'receipt',
      supplier: { name: 'Example Cafe' },
      invoice: { invoiceDate: '2026-10-05', currency: 'USD' },
      totals: { total: 60.82 },
      ...read,
    }),
    ...overrides,
  })
}

const BOOKED = { created_journal_entry_id: 'je-1' }

describe('purchaseSubjectKey', () => {
  it('takes forward and reply marks off, Swedish and English, any number of them', () => {
    expect(purchaseSubjectKey('Fwd: Fw: VB: Receipt from Example Cafe #TRE6')).toBe('receipt from example cafe #tre6')
    expect(purchaseSubjectKey('SV: Re: Kvitto 1234')).toBe('kvitto 1234')
  })

  it('keeps no subject that names nothing of its own', () => {
    expect(purchaseSubjectKey('Your receipt')).toBeNull()
    expect(purchaseSubjectKey('Fwd: Kvitto')).toBeNull()
    expect(purchaseSubjectKey('   ')).toBeNull()
    expect(purchaseSubjectKey(null)).toBeNull()
  })
})

describe('readsAsSamePurchase', () => {
  it('is one purchase by the same supplier and number, whatever the mail said', () => {
    const a = receipt('old', {}, { invoice: { invoiceNumber: 'D8226FEC-0021', invoiceDate: '2026-10-05', currency: 'USD' } })
    const b = receipt('new', { email_subject: 'Your receipt from Example #2041-9780' }, { invoice: { invoiceNumber: 'd8226fec-0021', invoiceDate: null, currency: 'usd' } })
    expect(readsAsSamePurchase(a, b)).toBe('number')
  })

  it('is one purchase by the same subject and amount when no number was read', () => {
    expect(readsAsSamePurchase(receipt('old'), receipt('new'))).toBe('subject')
  })

  it('is no purchase twice when the amount, the currency or the read date differs', () => {
    expect(readsAsSamePurchase(receipt('old'), receipt('new', {}, { totals: { total: 60.83 } }))).toBeNull()
    expect(readsAsSamePurchase(receipt('old'), receipt('new', {}, { invoice: { invoiceDate: '2026-10-05', currency: 'SEK' } }))).toBeNull()
    expect(readsAsSamePurchase(receipt('old'), receipt('new', {}, { invoice: { invoiceDate: '2026-10-06', currency: 'USD' } }))).toBeNull()
  })

  it('never reads two files of one mail as one purchase by the subject they share', () => {
    const first = receipt('new-1', { email_subject: 'Parkering 1234', resend_email_id: 'mail-1' })
    const second = receipt('new-2', { email_subject: 'Parkering 1234', resend_email_id: 'mail-1' }, { invoice: { invoiceDate: '2026-10-05', currency: 'USD' } })
    expect(readsAsSamePurchase(first, second)).toBe('date')
    expect(readsAsSamePurchase(first, receipt('new-3', { email_subject: 'Parkering 1234', resend_email_id: 'mail-2' }))).toBe('subject')
  })

  it('reads two numbers that differ as two documents, whatever the subject says', () => {
    const a = receipt('old', {}, { invoice: { invoiceNumber: 'A-1', invoiceDate: '2026-10-05', currency: 'USD' } })
    const b = receipt('new', {}, { invoice: { invoiceNumber: 'A-2', invoiceDate: '2026-10-05', currency: 'USD' } })
    expect(readsAsSamePurchase(a, b)).toBeNull()
  })

  it('is one purchase by the same supplier, day and minute when no number or subject says so', () => {
    const a = receipt('old', { email_subject: null }, { purchaseTime: '21:01' })
    const b = receipt('new', { email_subject: 'Kvitto' }, { purchaseTime: '21:01:44' })
    expect(readsAsSamePurchase(a, b)).toBe('time')
    expect(readsAsSamePurchase(a, receipt('new', { email_subject: null }, { purchaseTime: '21:02' }))).toBe('date')
  })

  it('is one purchase by the same supplier, OCR and day when a number was not read on both', () => {
    const invoice = (id: string, read: Record<string, unknown>) =>
      receipt(id, { email_subject: null }, { documentKind: 'supplier_invoice', invoice: { invoiceDate: '2026-10-05', currency: 'SEK', ...read } })
    const booked = invoice('old', { invoiceNumber: '1042', paymentReference: '5551234567' })
    expect(readsAsSamePurchase(booked, invoice('new', { paymentReference: '5551 2345 67' }))).toBe('ocr')
    // One OCR on every invoice of a supplier: another number, another day or no day read is another invoice.
    expect(readsAsSamePurchase(booked, invoice('new', { invoiceNumber: '1043', paymentReference: '5551234567' }))).toBeNull()
    expect(readsAsSamePurchase(booked, invoice('new', { invoiceDate: '2026-11-05', paymentReference: '5551234567' }))).toBeNull()
    expect(readsAsSamePurchase(booked, invoice('new', { invoiceDate: null, paymentReference: '5551234567' }))).toBeNull()
    // The receipt of an invoice carries its OCR: a pair, no second copy.
    const paid = receipt('new', { email_subject: null }, { documentKind: 'receipt', invoice: { invoiceDate: '2026-10-05', currency: 'SEK', paymentReference: '5551234567' } })
    expect(readsAsSamePurchase(booked, paid)).toBeNull()
  })

  it('takes the same supplier on the same day at the same price as likely only, and only for receipts', () => {
    const a = receipt('old', { email_subject: 'Kvitto' })
    const b = receipt('new', { email_subject: null })
    expect(readsAsSamePurchase(a, b)).toBe('date')
    const invoice = receipt('new', { email_subject: null }, { documentKind: 'supplier_invoice' })
    expect(readsAsSamePurchase(a, invoice)).toBeNull()
  })

  it('reads an old reading with no kind as a purchase when it names a supplier, never one that names none', () => {
    expect(readsAsSamePurchase(receipt('old', {}, { documentKind: null }), receipt('new', {}, { documentKind: null }))).toBe('subject')
    const nameless = { documentKind: null, supplier: { name: null } }
    expect(readsAsSamePurchase(receipt('old', {}, nameless), receipt('new', {}, nameless))).toBeNull()
  })

  it('never reads a total of 0, a credit note or a reading with no total as a purchase', () => {
    expect(readsAsSamePurchase(receipt('old', {}, { totals: { total: 0 } }), receipt('new', {}, { totals: { total: 0 } }))).toBeNull()
    expect(readsAsSamePurchase(receipt('old', {}, { totals: { total: null } }), receipt('new', {}, { totals: { total: null } }))).toBeNull()
    expect(readsAsSamePurchase(receipt('old', {}, { documentKind: 'credit_note' }), receipt('new', {}, { documentKind: 'credit_note' }))).toBeNull()
  })
})

describe('samePurchaseItems', () => {
  it('names the booked purchase an open copy is of, and says nothing on the booked one', () => {
    const result = samePurchaseItems([receipt('old', BOOKED), receipt('new')])
    expect(result.get('new')).toEqual({ item_id: 'old', booked: true, basis: 'subject' })
    expect(result.has('old')).toBe(false)
  })

  it('counts a purchase registered as a supplier invoice as booked', () => {
    const registered = receipt('old', { created_supplier_invoice_id: 'si-1' }, { documentKind: 'supplier_invoice', invoice: { invoiceNumber: 'F-9', invoiceDate: '2026-10-05', currency: 'USD' } })
    const copy = receipt('new', {}, { invoice: { invoiceNumber: 'F-9', invoiceDate: null, currency: 'USD' } })
    expect(samePurchaseItems([registered, copy]).get('new')).toEqual({ item_id: 'old', booked: true, basis: 'number' })
  })

  it('takes the stronger proof, then the older booking, when several booked items fit', () => {
    const byDate = receipt('old-a', { ...BOOKED, email_subject: null, created_at: '2026-09-01T00:00:00.000Z' })
    const bySubject = receipt('old-b', BOOKED)
    expect(samePurchaseItems([byDate, bySubject, receipt('new')]).get('new')).toEqual({ item_id: 'old-b', booked: true, basis: 'subject' })
  })

  it('makes the newer of two open copies the copy of the older, on a number or a subject only', () => {
    const result = samePurchaseItems([receipt('new'), receipt('old')])
    expect(result.get('new')).toEqual({ item_id: 'old', booked: false, basis: 'subject' })
    expect(result.has('old')).toBe(false)
    // The same supplier, price and day: two coffees, maybe. Nothing is said while neither is booked.
    const plain = samePurchaseItems([receipt('old', { email_subject: null }), receipt('new', { email_subject: null })])
    expect(plain.size).toBe(0)
  })

  it('never makes a half of an invoice and its receipt the copy of the other open half', () => {
    const invoice = receipt('old', {}, { documentKind: 'supplier_invoice', invoice: { invoiceNumber: 'F-9', invoiceDate: '2026-10-05', currency: 'USD' } })
    const its = receipt('new', {}, { invoice: { invoiceNumber: 'F-9', invoiceDate: '2026-10-05', currency: 'USD' } })
    expect(samePurchaseItems([invoice, its], { paired: (id) => id === 'old' || id === 'new' }).size).toBe(0)
    // Not read as a pair, two kinds open are still never one another's copy.
    expect(samePurchaseItems([invoice, its]).size).toBe(0)
  })

  it('leaves out what Arkiv took and what is still being read', () => {
    expect(samePurchaseItems([receipt('old', { ...BOOKED, routed_to_arkiv_at: '2026-10-27T00:00:00.000Z' }), receipt('new')]).size).toBe(0)
    expect(samePurchaseItems([receipt('old', BOOKED), receipt('new', { extracted_data: null })]).size).toBe(0)
  })
})

describe('focusDecision on a copy', () => {
  it('asks nothing of a copy of a booked purchase: taking it out is the one answer', () => {
    const copy = receipt('new', { same_purchase: { item_id: 'old', booked: true, basis: 'subject', voucher: 'A123' } })
    const decision = focusDecision(copy)
    expect(decision.question).toBe('same_purchase_booked')
    expect(decision.evidence).toEqual({ kind: 'same_purchase', basis: 'subject', booked: true, voucher: 'A123' })
    expect(decision.actions).toEqual(['not_underlag'])
    expect(decision.editorEscape).toBe(true)
  })

  it('says the older one is the purchase for a copy still open beside it', () => {
    const copy = receipt('new', { same_purchase: { item_id: 'old', booked: false, basis: 'number' } })
    expect(focusDecision(copy).question).toBe('same_purchase_open')
  })

  it('lets the other half of a booked purchase join its booking first', () => {
    const half = receipt('new', {
      same_purchase: { item_id: 'old', booked: true, basis: 'number' },
      pairing: { role: 'booked_companion', booked_item_id: 'old', booked_kind: 'invoice', basis: 'invoice_number', journal_entry_id: 'je-1', voucher: 'A12' },
    })
    expect(focusDecision(half).question).toBe('already_booked_with')
  })
})

describe('the sentence of a copy', () => {
  const translator = (locale: string, messages: typeof sv | typeof en) =>
    createTranslator({ locale, messages, namespace: 'inkorg', onError: (error) => { throw error } })

  it('says booked and where, heading and sentence, once the verifikat of the invoice is known', () => {
    for (const [t, booked, where] of [[translator('sv', sv), /bokförd$/, 'bokfört på verifikat A123:'], [translator('en', en), /booked$/, 'booked on voucher A123:']] as const) {
      expect(t('q_same_invoice_handled', { voucher: 'A123' })).toMatch(booked)
      expect(t('same_invoice_handled', { voucher: 'A123' })).toContain(where)
      expect(t('q_same_invoice_handled', { voucher: 'none' })).toMatch(/registrerad$|registered$/)
      expect(t('same_invoice_handled', { voucher: 'none' })).not.toMatch(/verifikat|voucher|none/)
    }
  })

  // The key is put together from the proof (FocusDecision.tsx): a proof without a sentence would show its key.
  it('exists for every proof in both languages, with and without the verifikat', () => {
    for (const t of [translator('sv', sv), translator('en', en)]) {
      for (const basis of Object.keys(PURCHASE_BASIS_RANK) as SamePurchaseBasis[]) {
        expect(t(`ev_same_purchase_booked_${basis}`, { voucher: 'A123' })).toMatch(/ (verifikat|voucher) A123[.,]/)
        // A supplier invoice registered and not booked yet has none.
        expect(t(`ev_same_purchase_booked_${basis}`, { voucher: 'none' })).toMatch(/ (registrerat eller bokfört|registered or booked)[.,]/)
        expect(t(`ev_same_purchase_open_${basis}`)).toBeTruthy()
      }
    }
  })
})

describe('focusDecision with nothing to book', () => {
  it('asks no one who paid for a mail read with no amount on it', () => {
    const item = receipt('new', {}, { documentKind: 'other', supplier: { name: null }, totals: { total: null } })
    const decision = focusDecision(item, { canRead: true })
    expect(decision.question).toBe('nothing_to_book')
    expect(decision.evidence).toEqual({ kind: 'nothing_to_book', zeroTotal: false, behindLink: false, noDocument: false })
    expect(decision.actions).toEqual(['not_underlag', 'retry_reading'])
  })

  it('says so for an order confirmed at 0 kr', () => {
    const item = receipt('new', {}, { totals: { total: 0 } })
    expect(focusDecision(item).evidence).toEqual({ kind: 'nothing_to_book', zeroTotal: true, behindLink: false, noDocument: false })
    expect(focusDecision(item).actions).toEqual(['not_underlag'])
  })

  it('says the receipt is behind a link when the mail only links to it', () => {
    const read = { documentKind: 'other' as const, supplier: { name: null }, totals: { total: null } }
    const stripe = receipt('new', { email_body_text: 'https://invoice.stripe.com/i/acct_1/live_abc?s=ap' }, read)
    expect(focusDecision(stripe).evidence).toMatchObject({ kind: 'nothing_to_book', behindLink: true })
    const words = receipt('new', { email_body_text: 'Thank you! To download your receipt click HERE (https://u1.ct.example/ls/click?upn=x)' }, read)
    expect(focusDecision(words).evidence).toMatchObject({ behindLink: true })
    const swedish = receipt('new', { email_body_text: 'Öppna kvittot i appen: https://kvitto.exempel.se/k/123' }, read)
    expect(focusDecision(swedish).evidence).toMatchObject({ behindLink: true })
    const plain = receipt('new', { email_body_text: 'Hej, se vår hemsida https://exempel.se för öppettider.' }, read)
    expect(focusDecision(plain).evidence).toMatchObject({ behindLink: false })
  })

  it('asks no one who paid for a mailbox mail that reads as no business document, whatever sums its text names', () => {
    const fromMailbox = { source: 'mail_hunt' as const, channel_context: { intake_source: 'mailbox' as const } }
    // An invented ticket from a colleague about a customer's credit invoice: the reading finds sums, no seller.
    const read = { documentKind: 'other' as const, supplier: { name: null }, totals: { total: 2388 }, prominentAmounts: [{ label: null, amount: 4390 }] }
    const ticket = receipt('new', fromMailbox, read)
    expect(focusDecision(ticket).question).toBe('nothing_to_book')
    expect(focusDecision(ticket).evidence).toMatchObject({ kind: 'nothing_to_book', noDocument: true })
    // What a person uploaded keeps its question: an agency's invoice read as other is registered (crm#1799).
    expect(focusDecision(receipt('new', { source: 'upload', channel_context: { intake_source: 'upload' } }, read)).question).toBe('who_paid')
    // A contract or a statement names the company it is from: its sums are still asked about.
    const contract = receipt('new', fromMailbox, { documentKind: 'other', supplier: { name: 'Exempel Hyr AB' }, totals: { total: null }, prominentAmounts: [{ label: 'Månadspris', amount: 499 }] })
    expect(focusDecision(contract).question).not.toBe('nothing_to_book')
  })

  it('still asks about an invoice with a due date or an OCR, even when its amount was not read', () => {
    const item = receipt('new', {}, { documentKind: 'supplier_invoice', totals: { total: null }, invoice: { dueDate: '2026-11-01', currency: 'SEK' } })
    expect(focusDecision(item).question).not.toBe('nothing_to_book')
  })

  it('reads a document nothing was read off again first', () => {
    const item = makeItem({ extracted_data: reading({}) })
    expect(focusDecision(item, { canRead: true }).question).toBe('not_read')
  })
})
