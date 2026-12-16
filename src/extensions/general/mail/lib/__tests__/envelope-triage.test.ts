/**
 * Which mail is opened is decided from the envelope alone: the hunt's
 * pre-filter for its search hits, and the mail reader's choice of business
 * documents among everything a mailbox received.
 */
import { describe, it, expect } from 'vitest'
import { isBusinessDocumentMail, looksLikeReceipt } from '../envelope-triage'

const MAILBOX = 'ekonomi@foretaget.example'

function envelope(over: { from?: string | null; subject?: string | null; attachmentNames?: string[] } = {}) {
  return {
    from: over.from === undefined ? 'Leverantören AB <faktura@leverantoren.example>' : over.from,
    subject: over.subject === undefined ? null : over.subject,
    attachmentNames: over.attachmentNames ?? [],
  }
}

describe('looksLikeReceipt', () => {
  it('keeps plausible receipts', () => {
    expect(looksLikeReceipt('Ditt kvitto från Circle K', 'no-reply@circlek.se')).toBe(true)
    expect(looksLikeReceipt('Your receipt from Anthropic', 'billing@anthropic.com')).toBe(true)
  })

  it('drops the obvious non-receipts before anything expensive reads them', () => {
    expect(looksLikeReceipt('Nyhetsbrev maj', 'news@example.com')).toBe(false)
    expect(looksLikeReceipt('Calendar invite: standup', 'cal@example.com')).toBe(false)
  })
})

describe('isBusinessDocumentMail', () => {
  it('opens a mail whose subject names an invoice, a receipt or a confirmed purchase', () => {
    for (const subject of [
      'Faktura 10023 från Leverantören AB',
      'Fakturan för november',
      'Ditt kvitto från Circle K',
      'Your receipt from Anthropic, PBC',
      'Invoice #A-2041',
      'Orderbekräftelse 55120',
      'Bokningsbekräftelse: Scandic Malmö',
      'Payment confirmation for your subscription',
      'Kreditnota 77',
      'Din räkning för december',
      'Tack för din beställning!',
    ]) {
      expect(isBusinessDocumentMail(envelope({ subject }), MAILBOX), subject).toBe(true)
    }
  })

  it('opens a mail whose attachment is named as a document when the subject says nothing', () => {
    expect(isBusinessDocumentMail(envelope({ subject: 'Hej!', attachmentNames: ['Faktura_10023.pdf'] }), MAILBOX)).toBe(true)
    expect(isBusinessDocumentMail(envelope({ subject: null, attachmentNames: ['logo.png', 'receipt-2041.pdf'] }), MAILBOX)).toBe(true)
  })

  it('leaves a mail that names no document unread, a bare PDF included', () => {
    expect(isBusinessDocumentMail(envelope({ subject: 'Lunch på fredag?' }), MAILBOX)).toBe(false)
    expect(isBusinessDocumentMail(envelope({ subject: 'Fwd: från Lisa', attachmentNames: ['scan0001.pdf'] }), MAILBOX)).toBe(false)
    expect(isBusinessDocumentMail(envelope({ subject: 'Beräkning av budget' }), MAILBOX)).toBe(false)
  })

  it('leaves a newsletter or a calendar notice unread even when it names a document', () => {
    expect(isBusinessDocumentMail(envelope({ subject: 'Nyhetsbrev: nya fakturamallar' }), MAILBOX)).toBe(false)
    expect(isBusinessDocumentMail(envelope({ subject: 'Calendar invite: invoice review' }), MAILBOX)).toBe(false)
  })

  it('leaves a mail the mailbox sent itself unread: its own invoices are not its underlag', () => {
    expect(isBusinessDocumentMail(envelope({ from: 'Företaget <Ekonomi@Foretaget.example>', subject: 'Faktura 1001' }), MAILBOX)).toBe(false)
    expect(isBusinessDocumentMail(envelope({ from: 'ekonomi@foretaget.example', subject: 'Faktura 1001' }), MAILBOX)).toBe(false)
  })

  it('reads a mail without a From header by its subject alone', () => {
    expect(isBusinessDocumentMail(envelope({ from: null, subject: 'Kvitto' }), MAILBOX)).toBe(true)
  })
})
