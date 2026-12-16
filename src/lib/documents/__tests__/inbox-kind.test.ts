import { describe, expect, it } from 'vitest'
import {
  inboxKindLabelKey,
  isOwnIssuedInvoice,
  ownInvoiceIsCredit,
  ownInvoiceIsSale,
  ownSalesReading,
  resolveInboxKind,
} from '@/lib/documents/inbox-kind'

describe('resolveInboxKind', () => {
  it.each(['receipt', 'supplier_invoice', 'credit_note', 'government_letter', 'other'] as const)(
    'returns the AI documentKind %s when there is no sender hint',
    (kind) => {
      expect(resolveInboxKind({ extracted_data: { documentKind: kind } })).toBe(kind)
      expect(resolveInboxKind({ kind_hint: null, extracted_data: { documentKind: kind } })).toBe(kind)
    },
  )

  it('returns null when nothing is classified', () => {
    expect(resolveInboxKind({})).toBeNull()
    expect(resolveInboxKind({ extracted_data: null })).toBeNull()
    expect(resolveInboxKind({ extracted_data: {} })).toBeNull()
    expect(resolveInboxKind({ extracted_data: { documentKind: null } })).toBeNull()
  })

  it('returns null for a documentKind outside the vocabulary', () => {
    expect(resolveInboxKind({ extracted_data: { documentKind: 'parking_ticket' } })).toBeNull()
    expect(resolveInboxKind({ kind_hint: 'invoice' })).toBeNull()
  })

  it('lets the sender hint win over the AI classification', () => {
    expect(
      resolveInboxKind({ kind_hint: 'supplier_invoice', extracted_data: { documentKind: 'receipt' } }),
    ).toBe('supplier_invoice')
    expect(
      resolveInboxKind({ kind_hint: 'receipt', extracted_data: { documentKind: 'supplier_invoice' } }),
    ).toBe('receipt')
  })

  it('uses the sender hint even before extraction has landed', () => {
    expect(resolveInboxKind({ kind_hint: 'receipt', extracted_data: null })).toBe('receipt')
  })
})

describe('resolveInboxKind: credit notes (issue #2980)', () => {
  it('lets a credit-note reading refine a +lev supplier hint, never a +ver receipt hint', () => {
    expect(resolveInboxKind({ kind_hint: 'supplier_invoice', extracted_data: { documentKind: 'credit_note' } })).toBe('credit_note')
    expect(resolveInboxKind({ kind_hint: 'receipt', extracted_data: { documentKind: 'credit_note' } })).toBe('receipt')
  })

  it('reads a supplier invoice with a negative total, net or VAT as a credit note', () => {
    expect(
      resolveInboxKind({ extracted_data: { documentKind: 'supplier_invoice', totals: { total: -1250, subtotal: -1000, vatAmount: -250 } } }),
    ).toBe('credit_note')
    // The reported case: a positive total over a negative net and VAT.
    expect(
      resolveInboxKind({ extracted_data: { documentKind: 'supplier_invoice', totals: { total: 1250, subtotal: -1000, vatAmount: -250 } } }),
    ).toBe('credit_note')
    expect(
      resolveInboxKind({ kind_hint: 'supplier_invoice', extracted_data: { totals: { total: -1250 } } }),
    ).toBe('credit_note')
  })

  it('reads an unlabelled reading as a credit note only on a negative net or VAT', () => {
    expect(resolveInboxKind({ extracted_data: { totals: { subtotal: -1000, vatAmount: -250, total: -1250 } } })).toBe('credit_note')
    // A lone negative total is as often a bank statement's balance.
    expect(resolveInboxKind({ extracted_data: { totals: { total: -1250 } } })).toBeNull()
  })

  it('leaves receipts, letters and other documents with negative amounts alone', () => {
    expect(resolveInboxKind({ extracted_data: { documentKind: 'receipt', totals: { total: -99, subtotal: -79.2 } } })).toBe('receipt')
    expect(resolveInboxKind({ extracted_data: { documentKind: 'other', totals: { total: -5000 } } })).toBe('other')
  })

  it('keeps a positive supplier invoice a supplier invoice', () => {
    expect(
      resolveInboxKind({ extracted_data: { documentKind: 'supplier_invoice', totals: { total: 1250, subtotal: 1000, vatAmount: 250 } } }),
    ).toBe('supplier_invoice')
  })
})

describe("the company's own invoice (crm#1830)", () => {
  const own = { documentKind: 'other', sellerIsOwnCompany: true, supplier: { name: null } }

  it('is the reading the own-company guard stamped: other, seller the company, no seller named', () => {
    expect(isOwnIssuedInvoice(own)).toBe(true)
    expect(isOwnIssuedInvoice({ ...own, supplier: null })).toBe(true)
    expect(isOwnIssuedInvoice({ documentKind: 'other', supplier: { name: null } })).toBe(false)
    expect(isOwnIssuedInvoice({ documentKind: 'supplier_invoice', supplier: { name: null } })).toBe(false)
    expect(isOwnIssuedInvoice(null)).toBe(false)
    expect(isOwnIssuedInvoice(undefined)).toBe(false)
  })

  it('stops counting once a person names a seller or types the document', () => {
    expect(isOwnIssuedInvoice({ ...own, supplier: { name: 'Leverantören AB' } })).toBe(false)
    expect(isOwnIssuedInvoice({ ...own, supplier: { name: '  ' } })).toBe(true)
    expect(isOwnIssuedInvoice({ ...own, documentKind: 'supplier_invoice' })).toBe(false)
    expect(resolveInboxKind({ kind_hint: 'supplier_invoice', extracted_data: { ...own, documentKind: 'supplier_invoice' } })).toBe('supplier_invoice')
  })

  it("is never a supplier's document, whatever address it was mailed to", () => {
    expect(resolveInboxKind({ extracted_data: own })).toBe('other')
    expect(resolveInboxKind({ kind_hint: 'supplier_invoice', extracted_data: own })).toBe('other')
    expect(resolveInboxKind({ kind_hint: 'receipt', extracted_data: own })).toBe('other')
    // Not even with a credit's amounts: it credits nothing the company owes.
    expect(resolveInboxKind({ kind_hint: 'supplier_invoice', extracted_data: { ...own, totals: { subtotal: -100, vatAmount: -25, total: -125 } } })).toBe('other')
  })

  it('stays a credit note once it is the company\'s own, until it is read or typed as something else', () => {
    const credit = ownSalesReading({ documentKind: 'credit_note', supplier: { name: 'Kunden AB' } })
    expect(isOwnIssuedInvoice(credit)).toBe(true)
    expect(credit.ownCreditNote).toBe(true)
    expect(ownInvoiceIsCredit(credit)).toBe(true)
    // Marked again as the company's own: still the credit note.
    expect(ownInvoiceIsCredit(ownSalesReading(credit))).toBe(true)
    // Typed as a supplier invoice, then marked as the company's own: an invoice.
    const retyped = ownSalesReading({ ...credit, documentKind: 'supplier_invoice' })
    expect(retyped.ownCreditNote).toBe(false)
    expect(ownInvoiceIsCredit(retyped)).toBe(false)
    expect(ownInvoiceIsCredit(ownSalesReading({ documentKind: 'supplier_invoice', supplier: { name: 'Kunden AB' } }))).toBe(false)
  })

  it('is a sale only when it is known to be no credit note, also after it is marked again', () => {
    const invoice = ownSalesReading({ documentKind: 'supplier_invoice', supplier: { name: 'Kunden AB' } })
    expect(invoice.ownCreditNote).toBe(false)
    expect(ownInvoiceIsSale(invoice)).toBe(true)
    expect(ownInvoiceIsSale(ownSalesReading(invoice))).toBe(true)
    expect(ownInvoiceIsSale(ownSalesReading({ documentKind: 'credit_note', supplier: { name: 'Kunden AB' } }))).toBe(false)
    // Known to be no credit note, but its amounts or a credited number say credit.
    expect(ownInvoiceIsSale({ ...invoice, invoice: { creditedInvoiceNumber: '550' } })).toBe(false)
    expect(ownInvoiceIsSale({ ...invoice, totals: { subtotal: -100, vatAmount: -25, total: -125 } })).toBe(false)
    // Made the company's own before the marker was written: not known, so no sale, and marking it again from 'other' knows no more.
    const before = { documentKind: 'other', sellerIsOwnCompany: true, supplier: { name: null } }
    expect(ownInvoiceIsSale(before)).toBe(false)
    expect('ownCreditNote' in ownSalesReading(before)).toBe(false)
    expect(ownInvoiceIsSale(ownSalesReading(before))).toBe(false)
    // Made the company's own now from a reading with no kind, or 'other', shown under a supplier invoice: read as no credit note.
    for (const documentKind of [undefined, null, 'other']) {
      expect(ownInvoiceIsSale(ownSalesReading({ documentKind, supplier: { name: 'Kunden AB' } })), String(documentKind)).toBe(true)
    }
    // A known credit note marked again, after a person named a seller on it: still a credit note.
    const credit = ownSalesReading({ documentKind: 'credit_note', supplier: { name: 'Kunden AB' } })
    expect(ownInvoiceIsSale(ownSalesReading({ ...credit, supplier: { name: 'Kunden AB' } }))).toBe(false)
  })

  it('is labelled as the own invoice; everything else by its kind', () => {
    expect(inboxKindLabelKey('other', own)).toBe('doc_kind_own_invoice')
    expect(inboxKindLabelKey('other', { documentKind: 'other' })).toBe('doc_kind_other')
    expect(inboxKindLabelKey('supplier_invoice', { documentKind: 'supplier_invoice' })).toBe('doc_kind_supplier_invoice')
    expect(inboxKindLabelKey(null, null)).toBeNull()
  })
})
