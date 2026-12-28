import { describe, expect, it } from 'vitest'
import { bankRowAlreadyBookedMessages } from '../match-si-tx-already-booked'

const messages = (details: unknown) => bankRowAlreadyBookedMessages('BANK_ROW_NAMES_OTHER_PAYMENT', details)
const PAYMENT = { payment_order_id: 'o-1', purpose: 'supplier_invoice', supplier_invoice_id: 'si-1', supplier_invoice_number: 'F-1000', payee_name: 'Leverantören AB', amount: 1000, currency: 'SEK', requested_execution_date: '2026-11-20' }

describe('the sentence of BANK_ROW_NAMES_OTHER_PAYMENT', () => {
  it('names the invoice the bank says the row pays', () => {
    const said = messages(PAYMENT)!
    expect(said.message_sv.replace(/\s/g, ' ')).toBe(
      'Enligt banken betalar raden faktura F-1000 från Leverantören AB (1 000,00 kr, 2026-11-20). Matcha den mot den fakturan i stället, annars står den kvar som obetald och kan betalas en gång till.',
    )
    expect(said.message_en).toContain('supplier invoice F-1000 from Leverantören AB')
  })

  it('says what a payment without an invoice is, without a name for a salary', () => {
    const said = messages({ ...PAYMENT, purpose: 'salary', supplier_invoice_id: null, supplier_invoice_number: null, payee_name: null })!
    expect(said.message_sv).toContain('är raden en löneutbetalning (')
    expect(messages({ ...PAYMENT, purpose: 'manual', supplier_invoice_id: null })!.message_sv).toContain('en annan betalning till Leverantören AB')
  })

  it('leaves the registry sentence when no payment is named', () => {
    expect(messages(undefined)).toBeNull()
  })
})
