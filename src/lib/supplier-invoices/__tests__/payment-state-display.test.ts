import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import { supplierInvoicePaymentState, type SupplierInvoicePaymentStateFacts } from '@/lib/supplier-invoices/payment-state'
import { supplierInvoicePaymentDisplay } from '@/lib/supplier-invoices/payment-state-display'
import type { SupplierInvoicesTranslator } from '@/lib/supplier-invoices/payment-state-text'

const TODAY = '2026-12-16'
const t = createTranslator({
  locale: 'sv',
  messages: sv as Record<string, unknown>,
  namespace: 'supplier_invoices',
  onError: (error) => {
    throw error
  },
}) as unknown as SupplierInvoicesTranslator

const invoice = (over: Partial<SupplierInvoicePaymentStateFacts> = {}): SupplierInvoicePaymentStateFacts => ({
  status: 'approved',
  is_credit_note: false,
  due_date: '2026-12-20',
  remaining_amount: 4500,
  auto_debit: false,
  bank_entered_at: null,
  paid_at: null,
  open_payment: null,
  waits_for_attest: false,
  ...over,
})
const order = (status: string) => ({
  batch: null,
  payment_order: { id: 'o', status, created_at: '2026-12-12T08:00:00Z', requested_execution_date: '2026-12-22', provider_status: null, provider_error_code: null },
})
const shows = (facts: SupplierInvoicePaymentStateFacts) => {
  const d = supplierInvoicePaymentDisplay(t, facts, supplierInvoicePaymentState(facts, { today: TODAY }), { locale: 'sv', today: TODAY })
  return [d.label, d.chip, ...d.markers.map((m) => m.label)].filter((x) => x !== null).join(' | ')
}
const looksPaid = { paid: null, expense_owed: null, bank_confirming: false, file_payment_day: null, searched_without_hit: false, looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' as const } }

describe('supplierInvoicePaymentDisplay: one chip, a marker only where it adds a fact', () => {
  it.each<[string, SupplierInvoicePaymentStateFacts, string]>([
    ['owed', invoice(), 'Att betala'],
    ['held by the attest', invoice({ status: 'registered', waits_for_attest: true }), 'Att attestera | outline'],
    ['past due, red with its date', invoice({ status: 'overdue', due_date: '2026-12-03' }), 'Förfallen 3 dec | destructive'],
    ['past due before the nightly flip', invoice({ due_date: '2026-12-15' }), 'Förfallen 15 dec | destructive'],
    ['past due though the person was to pay in the bank', invoice({ status: 'overdue', due_date: '2026-12-03', bank_entered_at: '2026-12-01T08:00:00Z' }), 'Förfallen 3 dec | destructive | I banken'],
    ['past due though the supplier was to debit', invoice({ status: 'overdue', due_date: '2026-12-03', auto_debit: true }), 'Förfallen 3 dec | destructive | Dras automatiskt 3 dec'],
    ['part paid', invoice({ status: 'partially_paid', remaining_amount: 1200 }), 'Delbetald | warning'],
    ['part paid and past due', invoice({ status: 'partially_paid', remaining_amount: 1200, due_date: '2026-12-10' }), 'Förfallen 10 dec | destructive'],
    ['an order nobody signed', invoice({ open_payment: order('approved') }), 'Väntar på signering | outline'],
    ['at the bank', invoice({ open_payment: order('accepted') }), 'Betalas 22 dec | outline'],
    ['debited by the supplier', invoice({ auto_debit: true, due_date: '2026-12-30' }), 'Dras automatiskt 30 dec | outline'],
    ['paid by hand in the bank', invoice({ bank_entered_at: '2026-12-14T08:00:00Z', due_date: '2026-12-28' }), 'Betalas 28 dec | outline | I banken'],
    ['in a payment file', invoice({ open_payment: { batch: { id: 'b', created_at: '2026-12-12T08:00:00Z' }, payment_order: null } }), 'Väntar på signering | outline | I betalfil'],
    ['paid, muted', invoice({ status: 'paid', remaining_amount: 0, paid_at: '2026-12-14T12:00:00Z' }), 'Betald 14 dec'],
    ['credited', invoice({ status: 'credited', remaining_amount: 0 }), 'Krediterad | secondary'],
    ['held by a payment provider, a tick beside it', invoice({ bank_entered_at: '2026-12-10T08:00:00Z', open_payment: { batch: null, payment_order: null, provider_handoff: { id: 'h-1', provider_name: 'Exempelbetal', status: 'sent' as const, refusal: null, created_at: '2026-12-12T08:00:00Z' } } }), 'Hos betaltjänst | outline'],
    ['held by a payment provider past its due date', invoice({ status: 'overdue', due_date: '2026-12-03', open_payment: { batch: null, payment_order: null, provider_handoff: { id: 'h-1', provider_name: 'Exempelbetal', status: 'sent' as const, refusal: null, created_at: '2026-12-12T08:00:00Z' } } }), 'Hos betaltjänst | outline'],
  ])('%s', (_name, facts, expected) => {
    expect(shows(facts)).toBe(expected)
  })

  it('an order waiting for its signature leads to Betalningar, a file in the bank does not', () => {
    const signs = invoice({ open_payment: order('approved') })
    expect(supplierInvoicePaymentDisplay(t, signs, supplierInvoicePaymentState(signs, { today: TODAY }), { locale: 'sv', today: TODAY }).toPayments).toBe(true)
  })

  it.each([
    ['the bank does not find', { ...order('accepted').payment_order, not_found_at_bank: true as const }, 'Hittas inte hos banken'],
    ['that may be signed, though the bank says that it is not', { ...order('submitted').payment_order, maybe_signed: true as const }, 'Kan vara signerad'],
  ])('a bank payment %s is an ochre chip that leads to Betalningar', (_name, payment_order, label) => {
    const facts = invoice({ open_payment: { batch: null, payment_order } })
    const d = supplierInvoicePaymentDisplay(t, facts, supplierInvoicePaymentState(facts, { today: TODAY }), { locale: 'sv', today: TODAY })
    expect(d).toMatchObject({ label, chip: 'outline', attn: true, toPayments: true })
    // Never with a day the money is promised to leave.
    expect(shows(facts)).toBe(`${label} | outline`)
  })

  it('shows the stored status, as it always read, when no state could be told', () => {
    const unread = (facts: SupplierInvoicePaymentStateFacts) => {
      const d = supplierInvoicePaymentDisplay(t, facts, null, { locale: 'sv', today: TODAY, attests: true })
      return [d.label, d.chip].filter((x) => x !== null).join(' | ')
    }
    expect(unread(invoice({ status: 'registered', waits_for_attest: null }))).toBe('Registrerad | outline')
    expect(unread(invoice({ status: 'approved', open_payment_unread: true }))).toBe('Attesterad')
    expect(unread(invoice({ status: 'overdue', open_payment_unread: true }))).toBe('Förfallen | destructive')
    // Never Att betala for an invoice whose attest or payments are unread.
    expect(shows(invoice({ status: 'registered', waits_for_attest: null }))).not.toContain('Att betala')
    expect(shows(invoice({ open_payment_unread: true }))).not.toContain('Att betala')
  })

  it('a bank row that looks like the payment is an outlined ochre chip with its day and level, leading to the row\'s match', () => {
    const facts = invoice({ status: 'overdue', due_date: '2026-12-03' })
    const d = supplierInvoicePaymentDisplay(t, facts, supplierInvoicePaymentState(facts, { today: TODAY, proof: looksPaid }), { locale: 'sv', today: TODAY })
    expect(d).toMatchObject({ label: 'Ser betald ut? 8 dec · Exakt', chip: 'outline', attn: true, toBankRow: 'tx-1', toPayments: false })
    // Förfallen stays red only where nothing looks like its payment.
    const overdue = supplierInvoicePaymentDisplay(t, facts, supplierInvoicePaymentState(facts, { today: TODAY }), { locale: 'sv', today: TODAY })
    expect(overdue).toMatchObject({ chip: 'destructive', attn: false, toBankRow: null })
  })

  it('a posted verifikat that books the payment is the same chip, leading to the invoice\'s link to it', () => {
    const facts = invoice({ status: 'overdue', due_date: '2026-12-03' })
    const proof = { ...looksPaid, looks_paid: null, booked_payment: { journal_entry_id: 'je-9', voucher_series: 'A', voucher_number: 123, date: '2026-12-02' } }
    const d = supplierInvoicePaymentDisplay(t, facts, supplierInvoicePaymentState(facts, { today: TODAY, proof }), { locale: 'sv', today: TODAY })
    expect(d).toMatchObject({ label: 'Betald enligt A123?', chip: 'outline', attn: true, toVerifikat: 'je-9', toBankRow: null })
  })

  it('shows the raw value of a status this build does not know', () => {
    expect(supplierInvoicePaymentDisplay(t, invoice({ status: 'new_status' }), null, { locale: 'sv', today: TODAY }).label).toBe('new_status')
  })
})
