import { describe, expect, it } from 'vitest'
import { ALL_STARTABLE, focusDecision, offersRemoval, rowStatus, UNDO_OF } from '../decision'
import { skatteverketLetter } from '../skatteverket-letter'
import { makeItem, reading } from './fixtures'

const TODAY = '2026-12-06'

/** The besked om slutlig skatt as Kivra delivers it and the reading reads it: kvarskatt to pay by 12 March. */
function besked(overrides: Parameters<typeof makeItem>[0] = {}) {
  return makeItem({
    source: 'upload',
    channel_context: { intake_source: 'kivra' } as never,
    email_from: 'Skatteverket',
    email_subject: 'Besked om slutlig skatt',
    extracted_data: reading({
      documentKind: 'government_letter',
      supplier: { name: 'Skatteverket', bankgiro: '5050-1055' },
      invoice: { invoiceDate: '2026-12-05', dueDate: '2027-03-12', paymentReference: '1655601234560' },
      totals: { total: 48210 },
    }),
    ...overrides,
  })
}

describe('skatteverketLetter', () => {
  it('reads the besked om slutlig skatt and what it asks to be paid to the skattekonto, by when', () => {
    expect(skatteverketLetter(besked(), TODAY)).toEqual({
      finalTax: true,
      payment: { amount: 48210, dueDate: '2027-03-12', passed: false, ocr: '1655601234560' },
    })
  })

  it('never reads a besked that gives money back as something to pay: no due date and no giro on it', () => {
    // Seen in readings: the amount back read as a positive total.
    const refund = besked({
      extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket' }, totals: { total: 4210 } }),
    })
    expect(skatteverketLetter(refund, TODAY)).toEqual({ finalTax: true, payment: null })
  })

  it('asks for the payment without an amount when the letter names the sum but the reading found no total', () => {
    const noTotal = besked({
      extracted_data: reading({
        documentKind: 'government_letter',
        supplier: { name: 'Skatteverket', bankgiro: '5050-1055' },
        invoice: { dueDate: '2027-03-12' },
        prominentAmounts: [{ label: 'Slutlig skatt', amount: 112951 }] as never,
      }),
    })
    expect(skatteverketLetter(noTotal, TODAY)?.payment).toEqual({ amount: null, dueDate: '2027-03-12', passed: false, ocr: null })
  })

  it('says an old besked was due, never that it is to be paid now', () => {
    expect(skatteverketLetter(besked(), '2027-03-13')?.payment?.passed).toBe(true)
    expect(skatteverketLetter(besked(), '2027-03-12')?.payment?.passed).toBe(false)
  })

  it('knows the besked by its subject from a mail too, and by the skattekonto bankgiro in any form', () => {
    const mailed = besked({ channel_context: null, source: 'email', email_from: 'jakob@example.se', email_subject: 'Fwd: Slutskattebesked 2025' })
    expect(skatteverketLetter(mailed, TODAY)?.finalTax).toBe(true)
    const padded = besked({
      email_from: null,
      extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'SKV', bankgiro: '0000050501055' }, invoice: { dueDate: '2027-03-12' } }),
    })
    expect(skatteverketLetter(padded, TODAY)).toEqual({ finalTax: true, payment: { amount: null, dueDate: '2027-03-12', passed: false, ocr: null } })
  })

  it('reads another myndighetsbrev naming the skattekonto bankgiro as a letter about the skattekonto', () => {
    const fee = makeItem({
      extracted_data: reading({
        documentKind: 'government_letter',
        supplier: { name: 'Skatteverket', bankgiro: '5050-1055' },
        invoice: { dueDate: '2026-12-26' },
        totals: { total: 625 },
      }),
    })
    expect(skatteverketLetter(fee, TODAY)).toEqual({ finalTax: false, payment: { amount: 625, dueDate: '2026-12-26', passed: false, ocr: null } })
  })

  it('leaves a Skatteverket letter with neither the subject nor the bankgiro as it was (a ROT/RUT payout is linked to its bank row)', () => {
    const payout = makeItem({ extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket' }, totals: { total: 15000 } }) })
    expect(skatteverketLetter(payout, TODAY)).toBeNull()
  })

  it("never takes another payee's bill for one, whatever name the reading put on it (trängselskatt is paid to Transportstyrelsen)", () => {
    const congestion = makeItem({
      email_subject: 'Besked om slutlig skatt',
      extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket', bankgiro: '5051-6905' }, totals: { total: 90 } }),
    })
    expect(skatteverketLetter(congestion, TODAY)).toBeNull()
    const plusgiro = makeItem({
      email_subject: 'Besked om slutlig skatt',
      extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket', plusgiro: '123456-7' } }),
    })
    expect(skatteverketLetter(plusgiro, TODAY)).toBeNull()
  })

  it('never reads a slutlig skatt subject from anyone else as a besked', () => {
    const other = makeItem({ email_from: 'Byrån AB', email_subject: 'Besked om slutlig skatt', extracted_data: reading({ documentKind: 'government_letter' }) })
    expect(skatteverketLetter(other, TODAY)).toBeNull()
  })

  it('keeps what a person typed it as: a receipt, an invoice or a credit note is never a letter', () => {
    for (const kind_hint of ['receipt', 'supplier_invoice']) expect(skatteverketLetter(besked({ kind_hint }), TODAY), kind_hint).toBeNull()
    const credit = besked({ extracted_data: reading({ documentKind: 'credit_note', supplier: { bankgiro: '5050-1055' } }) })
    expect(skatteverketLetter(credit, TODAY)).toBeNull()
  })
})

// The besked om slutlig skatt asked "Vem betalade?" with Företagskontot, Privat som utlägg and "Ingen, fakturan
// är obetald", as if it were a receipt. It is a decision: what it asks for is paid to the skattekonto, and
// nothing is booked until the skattekonto shows it.
describe('focusDecision: a letter from Skatteverket about the skattekonto', () => {
  it('never asks who paid the besked: it is kept in the archive, the skattekonto is one click away, and the editor stays', () => {
    const d = focusDecision(besked(), { today: TODAY })
    expect(d.question).toBe('final_tax')
    expect(d.evidence).toEqual({
      kind: 'tax_account',
      finalTax: true,
      ownTax: false,
      payment: { amount: 48210, dueDate: '2027-03-12', passed: false, ocr: '1655601234560' },
    })
    expect(d.actions).toEqual(['file_letter', 'open_skattekonto'])
    expect(d.quietActions).toEqual([])
    expect(d.editorEscape).toBe(true)
    for (const action of ['match_purchase', 'expense', 'register_invoice', 'owner_paid', 'turn_on_expenses'] as const) {
      expect(d.actions).not.toContain(action)
    }
  })

  it("never takes a bank row for the besked's payment: a payment to the skattekonto is booked against 1630 by itself", () => {
    const bankMatch = { transaction_id: 'tx-1', date: '2026-12-06', amount: -48210, currency: 'SEK', counterparty: 'SKATTEVERKET', basis: 'rule_ocr_reference', evidence_level: 'exakt' } as never
    expect(focusDecision(besked(), { today: TODAY, bankMatch }).question).toBe('final_tax')
    expect(rowStatus(besked(), bankMatch, TODAY)).toEqual({ kind: 'waiting' })
  })

  it('never lists the besked as a bill falling due', () => {
    const asInvoice = besked()
    expect(rowStatus(asInvoice, null, '2027-04-01')).toEqual({ kind: 'waiting' })
  })

  it("says an enskild firma's slutlig skatt is the owner's own, with no skattekonto to open for it here", () => {
    const d = focusDecision(besked(), { today: TODAY, startable: { ...ALL_STARTABLE, soleTrader: true } })
    expect(d.evidence).toMatchObject({ kind: 'tax_account', finalTax: true, ownTax: true })
    expect(d.actions).toEqual(['file_letter'])
  })

  it('asks the same of another skattekonto letter, under its own heading', () => {
    const fee = makeItem({
      extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket', bankgiro: '5050-1055' }, invoice: { dueDate: '2026-12-26' }, totals: { total: 625 } }),
    })
    const d = focusDecision(fee, { today: TODAY, startable: { ...ALL_STARTABLE, soleTrader: true } })
    expect(d.question).toBe('skatteverket_letter')
    expect(d.evidence).toMatchObject({ kind: 'tax_account', finalTax: false, ownTax: false })
    expect(d.actions).toEqual(['file_letter', 'open_skattekonto'])
  })

  it('reads the document first when nothing was read off it, as for any other document', () => {
    const unread = besked({ extracted_data: null })
    expect(focusDecision(unread, { today: TODAY, canRead: true }).question).toBe('not_read')
  })

  it('lets the besked go from the list with the others, and puts it back with Ångra', () => {
    expect(offersRemoval(besked())).toBe(true)
    expect(UNDO_OF.file_letter).toBe('restore')
  })

  it('leaves a booked or matched besked to its own stage', () => {
    expect(focusDecision(besked({ created_journal_entry_id: 'je-1' }), { today: TODAY }).question).toBe('booked')
    expect(focusDecision(besked({ matched_transaction_id: 'tx-1' }), { today: TODAY }).question).toBe('book_purchase')
  })
})
