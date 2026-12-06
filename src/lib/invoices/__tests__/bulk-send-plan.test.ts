import { describe, expect, it } from 'vitest'
import { planBulkSend, type BulkSendCompanyFacts, type BulkSendInvoiceFacts } from '../bulk-send-plan'

const company = (overrides: Partial<BulkSendCompanyFacts> = {}): BulkSendCompanyFacts => ({
  canEmail: true,
  isSandbox: false,
  peppol: null,
  mailboxProviders: [],
  sendOrder: null,
  ...overrides,
})

const business = { customer_type: 'swedish_business', org_number: '556677-8899', email: 'ekonomi@kund.example' }
const person = { customer_type: 'individual', personal_number: 'enc:v1:abc', email: 'anna@example.test' }

function draft(id: string, overrides: Partial<BulkSendInvoiceFacts> = {}): BulkSendInvoiceFacts {
  return {
    id,
    status: 'draft',
    document_type: 'invoice',
    credited_invoice_id: null,
    total: 1250,
    currency: 'SEK',
    customer: { ...business },
    ...overrides,
  }
}

describe('planBulkSend: a draft goes the way the invoice editor would send it', () => {
  it('emails a draft when neither the card nor the company names a way', () => {
    expect(planBulkSend(['a'], [draft('a')], company())).toEqual([{ id: 'a', action: 'issue', way: 'email' }])
  })

  it("sends an e-faktura when the customer card says so and the company sends e-fakturor", () => {
    const steps = planBulkSend(
      ['a'],
      [draft('a', { customer: { ...business, invoice_send_way: 'peppol' } })],
      company({ peppol: { remainingSends: null } }),
    )
    expect(steps).toEqual([{ id: 'a', action: 'issue', way: 'peppol' }])
  })

  it("follows the company's send order when the card names no way", () => {
    const steps = planBulkSend(['a'], [draft('a')], company({ peppol: { remainingSends: null }, sendOrder: ['peppol', 'email'] }))
    expect(steps).toEqual([{ id: 'a', action: 'issue', way: 'peppol' }])
  })

  it("passes over a card's e-faktura the invoice cannot use: a private person, a foreign currency, no access", () => {
    const facts = company({ peppol: { remainingSends: null } })
    expect(
      planBulkSend(['a'], [draft('a', { customer: { ...person, invoice_send_way: 'peppol' } })], facts),
    ).toEqual([{ id: 'a', action: 'issue', way: 'email' }])
    expect(
      planBulkSend(['a'], [draft('a', { currency: 'EUR', customer: { ...business, invoice_send_way: 'peppol' } })], facts),
    ).toEqual([{ id: 'a', action: 'issue', way: 'email' }])
    expect(
      planBulkSend(['a'], [draft('a', { customer: { ...business, invoice_send_way: 'peppol' } })], company()),
    ).toEqual([{ id: 'a', action: 'issue', way: 'email' }])
  })

  it("sends to the customer's mailbox when the card says Kivra and the company sends through Kivra", () => {
    const customer = { ...person, invoice_send_way: 'kivra' }
    expect(planBulkSend(['a'], [draft('a', { customer })], company({ mailboxProviders: ['kivra'] }))).toEqual([
      { id: 'a', action: 'issue', way: 'kivra' },
    ])
    // The company does not send through Kivra: e-post.
    expect(planBulkSend(['a'], [draft('a', { customer })], company({ mailboxProviders: ['billo'] }))).toEqual([
      { id: 'a', action: 'issue', way: 'email' },
    ])
  })

  it('counts this month\'s e-fakturor down: the drafts past the cap go the next way in the order', () => {
    const customer = { ...business, invoice_send_way: 'peppol' }
    const steps = planBulkSend(
      ['a', 'b'],
      [draft('a', { customer }), draft('b', { customer })],
      company({ peppol: { remainingSends: 1 } }),
    )
    expect(steps).toEqual([
      { id: 'a', action: 'issue', way: 'peppol' },
      { id: 'b', action: 'issue', way: 'email' },
    ])
  })

  it('leaves out a draft no way is open for, with that reason', () => {
    const noEmail = { ...business, email: null, invoice_send_way: 'peppol' }
    expect(planBulkSend(['a'], [draft('a', { customer: noEmail })], company())).toEqual([
      { id: 'a', action: 'skip', reason: 'no_way', way: null },
    ])
    // Without the plan's email sending and no other way.
    expect(planBulkSend(['a'], [draft('a')], company({ canEmail: false }))).toEqual([
      { id: 'a', action: 'skip', reason: 'no_way', way: null },
    ])
    // A draft whose customer is gone.
    expect(planBulkSend(['a'], [draft('a', { customer: null })], company())).toEqual([
      { id: 'a', action: 'skip', reason: 'no_way', way: null },
    ])
  })

  it('leaves out what is not a draft of a faktura, and an id the company does not have', () => {
    const steps = planBulkSend(
      ['sent', 'credit', 'quote', 'negative', 'missing'],
      [
        draft('sent', { status: 'sent' }),
        draft('credit', { credited_invoice_id: 'orig-1' }),
        draft('quote', { document_type: 'quote' }),
        draft('negative', { total: -500 }),
      ],
      company(),
    )
    expect(steps).toEqual([
      { id: 'sent', action: 'skip', reason: 'not_sendable', way: null },
      { id: 'credit', action: 'skip', reason: 'not_sendable', way: null },
      { id: 'quote', action: 'skip', reason: 'not_sendable', way: null },
      { id: 'negative', action: 'skip', reason: 'not_sendable', way: null },
      { id: 'missing', action: 'skip', reason: 'not_found', way: null },
    ])
  })

  it('answers in the order the ids were given', () => {
    const steps = planBulkSend(['b', 'a'], [draft('a'), draft('b')], company())
    expect(steps.map((step) => step.id)).toEqual(['b', 'a'])
  })
})
