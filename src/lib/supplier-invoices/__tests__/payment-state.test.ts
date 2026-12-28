import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { isToPayInList, type ListTabInvoice } from '@/lib/supplier-invoices/list-tabs'
import {
  SUPPLIER_INVOICE_PAYMENT_STATES,
  supplierInvoicePaymentState,
  supplierInvoicePaymentStateNeedsProof,
  proofClaimHolds,
  supplierInvoicePaymentTone,
  type SupplierInvoicePaymentProof,
  type SupplierInvoicePaymentStateFacts,
} from '@/lib/supplier-invoices/payment-state'
import { joinStateDetails, supplierInvoicePaymentStateText, type SupplierInvoicesTranslator } from '@/lib/supplier-invoices/payment-state-text'
import { SUPPLIER_INVOICE_STATUSES } from '@/lib/supplier-invoices/status-display'

const TODAY = '2026-12-16'

const translator = (locale: 'sv' | 'en') =>
  createTranslator({
    locale,
    messages: (locale === 'sv' ? sv : en) as Record<string, unknown>,
    namespace: 'supplier_invoices',
    onError: (error) => {
      throw error
    },
  }) as unknown as SupplierInvoicesTranslator

const invoice = (over: Partial<SupplierInvoicePaymentStateFacts> = {}): SupplierInvoicePaymentStateFacts => ({
  status: 'registered',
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
const order = (status: string, day = '2026-12-20') => ({
  batch: null,
  payment_order: {
    id: 'order-1',
    status,
    created_at: '2026-12-12T08:00:00Z',
    requested_execution_date: day,
    provider_status: null,
    provider_error_code: null,
  },
})
/** The bank does not find the order's payment (isNotFoundAtBank). */
const lostOrder = (status: string, day?: string) => {
  const { batch, payment_order } = order(status, day)
  return { batch, payment_order: { ...payment_order, not_found_at_bank: true as const } }
}
/** The bank calls it unsigned, and another payment of its signing was signed (payments/orders/maybe-signed.ts). */
const maybeSignedOrder = () => {
  const { batch, payment_order } = order('submitted')
  return { batch, payment_order: { ...payment_order, maybe_signed: true as const } }
}
const file = { batch: { id: 'file-1', created_at: '2026-12-12T08:00:00Z' }, payment_order: null }
const proof = (over: Partial<SupplierInvoicePaymentProof> = {}): SupplierInvoicePaymentProof => ({
  paid: null,
  expense_owed: null,
  bank_confirming: false,
  file_payment_day: null,
  searched_without_hit: false,
  // The feeds the search read stay fresh past TODAY.
  searched_until: '2026-12-18',
  ...over,
})

const stateOf = (facts: SupplierInvoicePaymentStateFacts, p?: SupplierInvoicePaymentProof) =>
  supplierInvoicePaymentState(facts, { today: TODAY, proof: p })!
/** "Headline · details", as the invoice page shows it in Swedish. */
const says = (facts: SupplierInvoicePaymentStateFacts, p?: SupplierInvoicePaymentProof, options: { locale?: 'sv' | 'en'; dueDateShown?: boolean } = {}) => {
  const locale = options.locale ?? 'sv'
  const { headline, details } = supplierInvoicePaymentStateText(translator(locale), stateOf(facts, p), {
    locale,
    currency: 'SEK',
    today: TODAY,
    dueDateShown: options.dueDateShown,
  })
  // Intl writes a no-break space in amounts.
  return [headline, joinStateDetails(details)].filter(Boolean).join(' · ').replace(/[  ]/g, ' ')
}

describe('supplierInvoicePaymentState: what each invoice says', () => {
  it.each<[string, SupplierInvoicePaymentStateFacts, SupplierInvoicePaymentProof | undefined, string]>([
    ['held by the attest', invoice({ waits_for_attest: true }), undefined, 'Att attestera · förfaller 20 dec'],
    ['held by the attest and past due', invoice({ status: 'overdue', due_date: '2026-12-03', waits_for_attest: true }), undefined, 'Att attestera · förfallen sedan 3 dec'],
    ['owed', invoice(), undefined, 'Att betala · förfaller 20 dec'],
    ['attested and owed', invoice({ status: 'approved' }), undefined, 'Att betala · förfaller 20 dec'],
    ['due today is on time', invoice({ due_date: TODAY }), undefined, 'Att betala · förfaller 16 dec'],
    ['due next year names the year', invoice({ due_date: '2027-01-15' }), undefined, 'Att betala · förfaller 15 jan 2027'],
    ['an order nobody approved', invoice({ open_payment: order('draft') }), undefined, 'Väntar på godkännande · betalningsdag 20 dec'],
    ['an order nobody signed', invoice({ open_payment: order('approved') }), undefined, 'Väntar på signering · betalningsdag 20 dec'],
    ['an unsigned order past due says so too', invoice({ status: 'overdue', due_date: '2026-12-03', open_payment: order('approved') }), undefined, 'Väntar på signering · betalningsdag 20 dec, förfallen sedan 3 dec'],
    ['at the bank and unsigned', invoice({ open_payment: order('submitted') }), undefined, 'Väntar på signering · betalningsdag 20 dec'],
    ['at the bank, unsigned as it says, and signed with the others of its signing: nobody is to sign it', invoice({ open_payment: maybeSignedOrder() }), undefined, 'Kan vara signerad · betalningsdag 20 dec'],
    ['in its signing', invoice({ open_payment: order('awaiting_signature') }), undefined, 'Väntar på signering · betalningsdag 20 dec'],
    ['the other signatory is left', invoice({ open_payment: order('awaiting_second_signer') }), undefined, 'Väntar på signering · andra firmatecknaren, betalningsdag 20 dec'],
    ['signed, the bank is confirming', invoice({ open_payment: order('awaiting_signature') }), proof({ bank_confirming: true }), 'Betalas 20 dec · skickad till banken'],
    ['a payment file', invoice({ open_payment: file }), proof({ file_payment_day: '2026-12-18' }), 'Väntar på signering · i betalfil, betalningsdag 18 dec'],
    ['a payment file, its day unread', invoice({ open_payment: file }), undefined, 'Väntar på signering · i betalfil'],
    ['the bank has it', invoice({ open_payment: order('accepted') }), undefined, 'Betalas 20 dec · skickad till banken'],
    ['the bank had it and does not find it', invoice({ open_payment: lostOrder('accepted') }), undefined, 'Hittas inte hos banken · går troligen ut ändå om den är signerad, betalningsdag 20 dec'],
    ['the bank does not find it after its BankID', invoice({ open_payment: lostOrder('awaiting_signature') }), proof({ bank_confirming: true }), 'Hittas inte hos banken · går troligen ut ändå om den är signerad, betalningsdag 20 dec'],
    ['the bank does not find it and nobody is known to have signed it', invoice({ status: 'overdue', due_date: '2026-12-03', open_payment: lostOrder('submitted', '2026-12-14') }), undefined, 'Hittas inte hos banken · går troligen ut ändå om den är signerad, betalningsdag 14 dec'],
    ['executed after all', invoice({ open_payment: lostOrder('executed', '2026-12-14') }), undefined, 'Betald enligt banken 14 dec · bankraden kommer'],
    ['debited by the supplier', invoice({ auto_debit: true }), undefined, 'Betalas 20 dec · dras automatiskt'],
    ['paid by hand in the bank', invoice({ bank_entered_at: '2026-12-10T08:00:00Z' }), undefined, 'Betalas 20 dec · du betalar i banken'],
    ['executed, the bank row not matched', invoice({ status: 'overdue', due_date: '2026-12-14', open_payment: order('executed', '2026-12-14') }), undefined, 'Betald enligt banken 14 dec · bankraden kommer'],
    ['paid, the account known', invoice({ status: 'paid', remaining_amount: 0, paid_at: '2026-12-15T12:00:00Z' }), proof({ paid: { date: '2026-12-14', account: 'Företagskontot' } }), 'Betald 14 dec · från Företagskontot'],
    ['paid, nothing more known', invoice({ status: 'paid', remaining_amount: 0, paid_at: '2026-12-14T12:00:00Z' }), undefined, 'Betald 14 dec'],
    ['paid, no day stored', invoice({ status: 'paid', remaining_amount: 0 }), undefined, 'Betald'],
    ['paid by a person who is owed for it', invoice({ status: 'paid', remaining_amount: 0, paid_at: '2026-12-14T12:00:00Z' }), proof({ expense_owed: { payer: 'Anna Lind' } }), 'Betald privat 14 dec · utlägg till Anna Lind att betala tillbaka'],
    ['paid by a person without a name', invoice({ status: 'paid', remaining_amount: 0, paid_at: '2026-12-14T12:00:00Z' }), proof({ expense_owed: { payer: null } }), 'Betald privat 14 dec · utlägg att betala tillbaka'],
    ['part paid', invoice({ status: 'partially_paid', remaining_amount: 1200.5 }), undefined, 'Delbetald · 1 200,50 kvar, förfaller 20 dec'],
    ['part paid and past due', invoice({ status: 'partially_paid', remaining_amount: 1200.5, due_date: '2026-12-03' }), undefined, 'Delbetald · 1 200,50 kvar, förfallen sedan 3 dec'],
    ['part paid, the rest at the bank', invoice({ status: 'partially_paid', remaining_amount: 1200.5, open_payment: order('accepted') }), undefined, 'Betalas 20 dec · 1 200,50 kvar, skickad till banken'],
    ['past due, nothing known', invoice({ status: 'overdue', due_date: '2026-12-03' }), undefined, 'Förfallen sedan 3 dec · 13 dagar'],
    ['past due before the nightly flip', invoice({ status: 'approved', due_date: '2026-12-15' }), undefined, 'Förfallen sedan 15 dec · 1 dag'],
    ['past due, the accounts searched', invoice({ status: 'overdue', due_date: '2026-12-03' }), proof({ searched_without_hit: true }), 'Förfallen sedan 3 dec · 13 dagar, ingen betalning hittad i dina konton'],
    ['past due though the person was to pay', invoice({ status: 'overdue', due_date: '2026-12-03', bank_entered_at: '2026-12-01T08:00:00Z' }), proof({ searched_without_hit: true }), 'Förfallen sedan 3 dec · 13 dagar, du skulle betala i banken'],
    ['past due though the supplier was to debit', invoice({ status: 'overdue', due_date: '2026-12-03', auto_debit: true }), undefined, 'Förfallen sedan 3 dec · 13 dagar, skulle dras automatiskt'],
    ['past due in a file that may never have reached the bank', invoice({ status: 'overdue', due_date: '2026-12-03', open_payment: file }), undefined, 'Förfallen sedan 3 dec · 13 dagar, i betalfil'],
    ['past due, a bank row looks like its payment', invoice({ status: 'overdue', due_date: '2026-12-03' }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } }), 'Ser betald ut? · bankrad 8 dec, exakt, förfallen sedan 3 dec'],
    ['past due though the person was to pay, the row came', invoice({ status: 'overdue', due_date: '2026-12-03', bank_entered_at: '2026-12-01T08:00:00Z' }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'trolig' } }), 'Ser betald ut? · bankrad 8 dec, trolig, förfallen sedan 3 dec'],
    ['part paid and past due, a row for the rest', invoice({ status: 'partially_paid', remaining_amount: 1200.5, due_date: '2026-12-03' }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-10', level: 'stark' } }), 'Ser betald ut? · 1 200,50 kvar, bankrad 10 dec, stark, förfallen sedan 3 dec'],
    ['owed, its payment already left: never one to pay again', invoice(), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } }), 'Ser betald ut? · bankrad 8 dec, exakt, förfaller 20 dec'],
    ['to be paid by hand, the row came', invoice({ bank_entered_at: '2026-12-10T08:00:00Z' }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-12', level: 'stark' } }), 'Ser betald ut? · bankrad 12 dec, stark, förfaller 20 dec'],
    ['a bank payment order is followed by the system itself, not by a proposed row', invoice({ open_payment: order('accepted') }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } }), 'Betalas 20 dec · skickad till banken'],
    ['past due, a posted verifikat already books its payment', invoice({ status: 'overdue', due_date: '2026-12-03' }), proof({ booked_payment: { journal_entry_id: 'je-9', voucher_series: 'A', voucher_number: 123, date: '2026-12-02' } }), 'Betald enligt A123? · bankrad 2 dec bokförd mot leverantörsskulder, inte kopplad till fakturan, förfallen sedan 3 dec'],
    ['a booked verifikat goes before a bank row that only looks like it', invoice({ due_date: '2026-12-03', status: 'overdue' }), proof({ booked_payment: { journal_entry_id: 'je-9', voucher_series: 'A', voucher_number: 123, date: '2026-12-02' }, looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } }), 'Betald enligt A123? · bankrad 2 dec bokförd mot leverantörsskulder, inte kopplad till fakturan, förfallen sedan 3 dec'],
    ['the attest comes before a proposed row', invoice({ status: 'overdue', due_date: '2026-12-03', waits_for_attest: true }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } }), 'Att attestera · förfallen sedan 3 dec'],
    ['stored as overdue, its due date since moved', invoice({ status: 'overdue', due_date: '2026-12-20' }), undefined, 'Att betala · förfaller 20 dec'],
    ['disputed', invoice({ status: 'disputed' }), undefined, 'Tvist · förfaller 20 dec'],
    ['credited', invoice({ status: 'credited', remaining_amount: 0 }), undefined, 'Krediterad'],
    ['a credit note', invoice({ status: 'credited', is_credit_note: true }), undefined, 'Krediterad'],
    ['reversed', invoice({ status: 'reversed', remaining_amount: 0 }), undefined, 'Makulerad'],
    ["a supplier's credit to set off", invoice({ remaining_amount: -500 }), undefined, 'Inget att betala'],
  ])('%s', (_name, facts, p, expected) => {
    expect(says(facts, p)).toBe(expected)
  })

  it('says the same in English', () => {
    expect(says(invoice({ status: 'overdue', due_date: '2026-12-03' }), proof({ searched_without_hit: true }), { locale: 'en' })).toBe(
      'Overdue since 3 Dec · 13 days, no payment found in your accounts',
    )
    expect(says(invoice({ auto_debit: true }), undefined, { locale: 'en' })).toBe('To be paid 20 Dec · debited automatically')
    expect(says(invoice({ open_payment: lostOrder('accepted') }), undefined, { locale: 'en' })).toBe(
      'Not found at the bank · will probably go out anyway if it was signed, payment day 20 Dec',
    )
    expect(
      says(invoice({ status: 'overdue', due_date: '2026-12-03' }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'stark' } }), { locale: 'en' }),
    ).toBe('Looks paid? · bank row 8 Dec, strong, overdue since 3 Dec')
  })

  it('a bank row that looks like the payment carries the row and how sure, on the row\'s day', () => {
    const state = stateOf(invoice({ status: 'overdue', due_date: '2026-12-03' }), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } }))
    expect(state).toMatchObject({ code: 'looks_paid', date: '2026-12-08', due_date: '2026-12-03', days_late: 13, bank_row: { transaction_id: 'tx-1', level: 'exakt' } })
    // Red only when nothing looks like its payment.
    expect(supplierInvoicePaymentTone(state.code)).toBe('waits')
    // Before the due date it is not late.
    expect(stateOf(invoice(), proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } }))).toMatchObject({ code: 'looks_paid', days_late: null })
  })

  it('no looks-paid guess while something else is to pay it, or while its attest could not be read', () => {
    const both = proof({
      looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' },
      booked_payment: { journal_entry_id: 'je-9', voucher_series: 'A', voucher_number: 123, date: '2026-12-02' },
    })
    const handoff = { batch: null, payment_order: null, provider_handoff: { id: 'h-1', provider_name: 'Exempelbetal', status: 'sent' as const, refusal: null, created_at: '2026-12-01T08:00:00Z' } }
    // A payment file may still reach the bank; a provider and a bank order pay it themselves.
    expect(stateOf(invoice({ open_payment: file }), both).code).toBe('awaiting_signature')
    expect(stateOf(invoice({ status: 'overdue', due_date: '2026-12-03', open_payment: file }), both).code).toBe('overdue')
    expect(stateOf(invoice({ open_payment: handoff }), both).code).toBe('at_payment_provider')
    expect(stateOf(invoice({ open_payment: order('approved') }), both).code).toBe('awaiting_signature')
    // An unread attest hold: the stored status, as main shows it, never a guess.
    expect(supplierInvoicePaymentState(invoice({ waits_for_attest: null }), { today: TODAY, proof: both })).toBeNull()
    // Nor is the proof asked for: nothing beside a file is said to look paid.
    expect(supplierInvoicePaymentStateNeedsProof(invoice({ status: 'overdue', due_date: '2026-12-03', open_payment: file }), TODAY)).toBe(false)
  })

  it('an invoice that looks paid stays in Att betala: the proposal is not a payment until a person confirms it', () => {
    const facts = invoice({ status: 'approved' })
    expect(stateOf(facts, proof({ looks_paid: { transaction_id: 'tx-1', date: '2026-12-08', level: 'exakt' } })).code).toBe('looks_paid')
    expect(isToPayInList(facts as ListTabInvoice)).toBe(true)
  })

  it('leaves the due date out where a column beside it shows it, never that it has passed', () => {
    expect(says(invoice(), undefined, { dueDateShown: true })).toBe('Att betala')
    expect(says(invoice({ status: 'partially_paid', due_date: '2026-12-03', remaining_amount: 100 }), undefined, { dueDateShown: true })).toBe(
      'Delbetald · 100 kvar, förfallen sedan 3 dec',
    )
  })

  it('marks the part that says an invoice is past due, and nothing else', () => {
    const { details } = supplierInvoicePaymentStateText(
      translator('sv'),
      stateOf(invoice({ status: 'partially_paid', due_date: '2026-12-03', remaining_amount: 100 })),
      { locale: 'sv', currency: 'SEK', today: TODAY },
    )
    expect(details).toEqual([{ text: '100 kvar' }, { text: 'förfallen sedan 3 dec', overdue: true }])
  })
})

describe('supplierInvoicePaymentState: an invoice a payment provider holds', () => {
  const handoff = { batch: null, payment_order: null, provider_handoff: { id: 'h-1', provider_name: 'Exempelbetal', status: 'sent' as const, refusal: null, created_at: '2026-12-12T08:00:00Z' } }
  it('reads as on its way there, past its due date and beside a tick too, never Att betala', () => {
    expect(says(invoice({ open_payment: handoff }))).toBe('Hos betaltjänst')
    expect(stateOf(invoice({ open_payment: handoff, status: 'overdue', due_date: '2026-12-03' })).code).toBe('at_payment_provider')
    expect(stateOf(invoice({ open_payment: handoff, bank_entered_at: '2026-12-10T08:00:00Z' }))).toMatchObject({ code: 'at_payment_provider', channel: 'payment_provider' })
    expect(isToPayInList(invoice({ open_payment: handoff }) as ListTabInvoice)).toBe(false)
  })

  it('gives way to a bank payment order, as openPaymentMarker does', () => {
    expect(stateOf(invoice({ open_payment: { ...order('accepted'), provider_handoff: handoff.provider_handoff } })).code).toBe('scheduled')
  })
})

describe('supplierInvoicePaymentState: an unread input never reads as less to do', () => {
  it('tells no state when the attest policy could not be read for an invoice it could hold', () => {
    expect(stateOf(invoice({ waits_for_attest: null }))).toBeNull()
    expect(stateOf(invoice({ waits_for_attest: null, status: 'overdue', due_date: '2026-12-03' }))).toBeNull()
    // What the policy cannot change keeps its state.
    expect(stateOf(invoice({ waits_for_attest: null, status: 'paid', remaining_amount: 0 })).code).toBe('paid')
    expect(stateOf(invoice({ waits_for_attest: null, open_payment: order('accepted') })).code).toBe('scheduled')
  })

  it('tells no state for an unsettled invoice when what covers it could not be read', () => {
    expect(stateOf(invoice({ open_payment_unread: true }))).toBeNull()
    expect(stateOf(invoice({ open_payment_unread: true, status: 'overdue', due_date: '2026-12-03' }))).toBeNull()
    expect(stateOf(invoice({ open_payment_unread: true, status: 'paid', remaining_amount: 0 })).code).toBe('paid')
    expect(stateOf(invoice({ open_payment_unread: true, status: 'credited' })).code).toBe('credited')
  })

  it('drops "ingen betalning hittad" once the bank feeds the search read are no longer fresh', () => {
    const late = invoice({ status: 'overdue', due_date: '2026-12-03' })
    expect(stateOf(late, proof({ searched_without_hit: true, searched_until: '2026-12-16' })).no_payment_found).toBe(true)
    expect(stateOf(late, proof({ searched_without_hit: true, searched_until: '2026-12-15' })).no_payment_found).toBe(false)
    expect(stateOf(late, proof({ searched_without_hit: true, searched_until: null })).no_payment_found).toBe(false)
    expect(proofClaimHolds(proof({ searched_without_hit: false, searched_until: '2026-12-30' }), TODAY)).toBe(false)
  })
})

describe('supplierInvoicePaymentState: the rules it composes', () => {
  it('answers every stored status and null for one it does not know', () => {
    for (const status of SUPPLIER_INVOICE_STATUSES) expect(stateOf(invoice({ status })), status).not.toBeNull()
    expect(supplierInvoicePaymentState(invoice({ status: 'something_new' }), { today: TODAY })).toBeNull()
  })

  it('a bank payment order wins over the tick, and the tick over nothing once the due date has passed', () => {
    const ticked = invoice({ bank_entered_at: '2026-12-01T08:00:00Z' })
    expect(stateOf({ ...ticked, open_payment: order('approved') }).code).toBe('awaiting_signature')
    expect(stateOf(ticked).code).toBe('scheduled')
    expect(stateOf({ ...ticked, due_date: '2026-12-15' }).code).toBe('overdue')
  })

  it('whatever waits in Att betala never reads as on its way or paid, and the other way round', () => {
    const rows: ListTabInvoice[] = [
      invoice(),
      invoice({ status: 'approved' }),
      invoice({ status: 'partially_paid' }),
      invoice({ due_date: '2020-01-01', status: 'overdue' }),
      invoice({ due_date: '2020-01-01', status: 'overdue', bank_entered_at: '2019-12-01T08:00:00Z' }),
      invoice({ waits_for_attest: true }),
      invoice({ auto_debit: true, due_date: '2099-01-01' }),
      invoice({ bank_entered_at: '2026-12-01T08:00:00Z', due_date: '2099-01-01' }),
      invoice({ open_payment: order('draft') }),
      invoice({ open_payment: order('accepted') }),
      invoice({ open_payment: lostOrder('accepted') }),
      invoice({ open_payment: lostOrder('submitted') }),
      invoice({ status: 'paid', remaining_amount: 0 }),
      invoice({ status: 'credited', remaining_amount: 0 }),
      invoice({ remaining_amount: 0 }),
    ]
    const owed = new Set(['to_pay', 'partially_paid', 'overdue'])
    for (const row of rows) {
      // isToPayInList reads today itself, so the dates above are far from it.
      const state = supplierInvoicePaymentState(row as SupplierInvoicePaymentStateFacts)!
      expect(owed.has(state.code), `${JSON.stringify(row)} reads ${state.code}`).toBe(isToPayInList(row))
    }
  })

  it('asks for the proof only where it can add something', () => {
    const asks = (facts: SupplierInvoicePaymentStateFacts) => supplierInvoicePaymentStateNeedsProof(facts, TODAY)
    expect(asks(invoice({ status: 'paid' }))).toBe(true)
    expect(asks(invoice({ status: 'overdue', due_date: '2026-12-03' }))).toBe(true)
    expect(asks(invoice({ open_payment: file }))).toBe(true)
    expect(asks(invoice({ open_payment: order('awaiting_signature') }))).toBe(true)
    // Owed: a bank row proposed as its payment says it looks paid.
    expect(asks(invoice())).toBe(true)
    expect(asks(invoice({ bank_entered_at: '2026-12-10T08:00:00Z' }))).toBe(true)
    expect(asks(invoice({ waits_for_attest: true }))).toBe(false)
    expect(asks(invoice({ open_payment: order('approved') }))).toBe(false)
    // Past due, whatever was to pay it: a bank row proposed as its payment says it looks paid.
    expect(asks(invoice({ status: 'overdue', due_date: '2026-12-03', auto_debit: true }))).toBe(true)
    expect(asks(invoice({ status: 'partially_paid', due_date: '2026-12-03', remaining_amount: 100 }))).toBe(true)
    expect(asks(invoice({ status: 'partially_paid', remaining_amount: 100 }))).toBe(true)
    expect(asks(invoice({ status: 'credited' }))).toBe(false)
  })

  it('tones every state: red only for overdue, the green check only for settled', () => {
    const tones = Object.fromEntries(SUPPLIER_INVOICE_PAYMENT_STATES.map((code) => [code, supplierInvoicePaymentTone(code)]))
    expect(Object.entries(tones).filter(([, tone]) => tone === 'overdue').map(([code]) => code)).toEqual(['overdue'])
    expect(Object.entries(tones).filter(([, tone]) => tone === 'settled').map(([code]) => code)).toEqual(['paid_privately', 'paid'])
  })
})
