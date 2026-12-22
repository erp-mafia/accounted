/**
 * Whether a reading says the document is no business document at all
 * (lib/intake/nothing-to-book.ts readsAsNoBusinessDocument): "other" with no
 * seller named, never the company's own sale.
 */
import { describe, expect, it } from 'vitest'
import { linksToItsDocument, readsAsNoBusinessDocument } from '../nothing-to-book'

describe('readsAsNoBusinessDocument', () => {
  it('is a mail read as other with no seller: a conversation, a notification, a ticket', () => {
    expect(readsAsNoBusinessDocument({ documentKind: 'other', supplier: { name: null } })).toBe(true)
    expect(readsAsNoBusinessDocument({ documentKind: 'other', supplier: { name: '  ' } })).toBe(true)
    expect(readsAsNoBusinessDocument({ documentKind: 'other' })).toBe(true)
  })

  it('is no other document that names the company it is from', () => {
    expect(readsAsNoBusinessDocument({ documentKind: 'other', supplier: { name: 'Exempel Hyr AB' } })).toBe(false)
  })

  it('is never a receipt, an invoice, a credit note, a letter from an authority or an unread kind', () => {
    for (const documentKind of ['receipt', 'supplier_invoice', 'credit_note', 'government_letter', null, undefined]) {
      expect(readsAsNoBusinessDocument({ documentKind, supplier: { name: null } })).toBe(false)
    }
  })

  it("is never the company's own sale, which reads as other without a seller too", () => {
    expect(readsAsNoBusinessDocument({ documentKind: 'other', sellerIsOwnCompany: true, supplier: { name: null } })).toBe(false)
  })
})

describe('linksToItsDocument', () => {
  it('is a mail whose text is a Stripe invoice link, or a link beside words that say the receipt is behind it', () => {
    expect(linksToItsDocument('https://invoice.stripe.com/i/acct_1/live_abc?s=ap\n\n-- \nAnna')).toBe(true)
    expect(linksToItsDocument('Ladda ner kvittot här: https://kvitto.exempel.se/k/1')).toBe(true)
  })

  it('is no mail without a link, or with a link that names no document', () => {
    expect(linksToItsDocument('Kan du kika på kreditfakturan?')).toBe(false)
    expect(linksToItsDocument('Se vår hemsida https://exempel.se för öppettider.')).toBe(false)
    expect(linksToItsDocument(null)).toBe(false)
  })
})
