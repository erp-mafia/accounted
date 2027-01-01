/**
 * A bank row that carries the bank's own id of the payment of another invoice:
 * a person matched it to this one, the payment's own invoice stayed open and
 * showed as overdue, and could be paid a second time. The automatic matching
 * reads the id (carriesIdOf); bookSupplierBankMatch, behind every door that
 * matches one row to one supplier invoice, now asks before it books.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { SupplierInvoice, SupplierInvoiceItem } from '@/types'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({
  unlinkedVerifikatRefusal: vi.fn(async () => null),
  unlinkedVerifikat: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  findFiscalPeriod: vi.fn(),
  createJournalEntry: vi.fn(),
  cancelOrphanedEntry: vi.fn(),
  reverseEntry: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/settlement-account', () => ({
  resolveSettlementAccount: vi.fn(async () => '1930'),
}))
vi.mock('@/lib/bookkeeping/account-validation', () => ({
  findUnresolvableAccounts: vi.fn(async () => []),
}))
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: vi.fn(async () => null),
}))
vi.mock('@/lib/invoices/match-log', () => ({
  logMatchEvent: vi.fn(async () => undefined),
}))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/invoices/paid-events', () => ({
  emitSupplierInvoicePaidIfSettled: vi.fn(async () => undefined),
}))

const { createJournalEntry, findFiscalPeriod, reverseEntry } = await import('@/lib/bookkeeping/engine')
const { bookSupplierBankMatch } = await import('../book-supplier-bank-match')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const TX = '00000000-0000-4000-8000-0000000a0001'
const SI = '00000000-0000-4000-8000-000000000001'
const OWN_JE = '00000000-0000-4000-8000-00000000e0c1'
const PAYMENT_JE = 'je-payment'
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

const INVOICE = {
  id: SI,
  company_id: COMPANY,
  supplier_id: 'sup-1',
  arrival_number: 81,
  supplier_invoice_number: 'F-4001',
  invoice_date: '2026-09-01',
  due_date: '2026-09-30',
  status: 'registered',
  currency: 'SEK',
  exchange_rate: null,
  subtotal: 1200,
  vat_amount: 300,
  total: 1500,
  total_sek: 1500,
  vat_treatment: 'standard_25',
  reverse_charge: false,
  paid_amount: 0,
  remaining_amount: 1500,
  paid_at: null,
  payment_journal_entry_id: null,
  transaction_id: null,
  registration_journal_entry_id: 'je-registration',
  supplier: { id: 'sup-1', name: 'Kontorsbolaget AB', supplier_type: 'swedish_business' },
  items: [
    { id: 'item-0', description: 'Skärmar', quantity: 1, unit_price: 1200, line_total: 1200, account_number: '5410', vat_rate: 0.25, vat_amount: 300 },
  ] as unknown as SupplierInvoiceItem[],
} as unknown as SupplierInvoice

/** The row a categorize door booked: its own verifikat A12 on the pointer. */
const OWN_ENTRY = {
  id: OWN_JE,
  status: 'posted',
  source_type: 'bank_transaction',
  source_id: TX,
  voucher_series: 'A',
  voucher_number: 12,
}

const OTHER_SI = '00000000-0000-4000-8000-000000000002'
const ORDER = '00000000-0000-4000-8000-00000000d001'
const BANK_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'

/** The payment of the other invoice, to the same supplier. */
const OTHER_ORDER = {
  id: ORDER,
  purpose: 'supplier_invoice',
  status: 'executed',
  supplier_invoice_id: OTHER_SI,
  amount: 1500,
  currency: 'SEK',
  requested_execution_date: '2026-09-28',
  payee_name: 'Kontorsbolaget AB',
  end_to_end_id: 'ACC' + '1'.repeat(32),
  provider_payment_id: BANK_ID,
  supplier_invoice: { supplier_invoice_number: 'F-4000', arrival_number: 80 },
}

/** As SEB writes it on a business account: the bank's id, without its hyphens. */
const ROW = {
  id: TX,
  date: '2026-09-28',
  amount: -1500,
  currency: 'SEK' as const,
  amount_sek: null,
  cash_account_id: null,
  document_id: null,
  potential_supplier_invoice_id: SI,
  is_business: null,
  journal_entry_id: null as string | null,
  reconciliation_method: null,
  description: `EndToEndID: ${BANK_ID.replace(/-/g, '')}`,
  original_description: null,
  reference: null,
  end_to_end_id: null as string | null,
  counterparty_iban: null,
  counterparty_account: null,
  value_date: null,
}

function world(orders: { data?: unknown; error?: unknown }, entries: unknown[] = [], lines: unknown[] = []) {
  return createTableMockSupabase({
    company_settings: { data: { accounting_method: 'accrual' } },
    transaction_voucher_links: { data: [] },
    journal_entries: { data: entries },
    journal_entry_lines: { data: lines },
    transactions: { data: [{ id: TX }] },
    supplier_invoices: { data: [{ id: SI }] },
    supplier_invoice_payments: ((calls) =>
      calls.some((c) => c.method === 'insert') ? { data: { id: 'pay-1' } } : { data: null }) as TableMockResolver,
    document_attachments: { data: null },
    business_events: { data: null },
    payment_orders: orders,
  })
}

type Args = Parameters<typeof bookSupplierBankMatch>[1]

function match(supabase: unknown, row: Partial<typeof ROW> = {}, opts: Partial<Args> = {}) {
  return bookSupplierBankMatch(supabase as never, {
    transaction: { ...ROW, ...row },
    invoice: INVOICE,
    userId: USER,
    companyId: COMPANY,
    log,
    match: { action: 'matched', method: 'manual_confirm', confidence: 1 },
    linkBasis: { basis: 'user_confirmed' },
    ...opts,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.stubEnv('POSTING_EVENTS', '')
  eventBus.clear()
  vi.mocked(findFiscalPeriod).mockResolvedValue('fp-1')
  vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-payment' } as never)
  vi.mocked(reverseEntry).mockResolvedValue({ id: 'je-storno' } as never)
})

describe('bookSupplierBankMatch on a row the bank names as another payment', () => {
  it("asks before it books: the row carries the bank's id of the other invoice's payment", async () => {
    const { supabase, calls } = world({ data: [OTHER_ORDER] })
    expect(await match(supabase)).toEqual({
      ok: false,
      code: 'BANK_ROW_NAMES_OTHER_PAYMENT',
      details: {
        payment_order_id: ORDER,
        purpose: 'supplier_invoice',
        supplier_invoice_id: OTHER_SI,
        supplier_invoice_number: 'F-4000',
        payee_name: 'Kontorsbolaget AB',
        amount: 1500,
        currency: 'SEK',
        requested_execution_date: '2026-09-28',
      },
    })
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(calls.filter((c) => c.method === 'update' || c.method === 'insert')).toEqual([])
  })

  it('asks on our own end-to-end id too, in capitals, and for a payment without an invoice', async () => {
    const salary = { ...OTHER_ORDER, purpose: 'salary', supplier_invoice_id: null, supplier_invoice: null }
    const { supabase } = world({ data: [salary] })
    expect(await match(supabase, { description: 'Betalning', end_to_end_id: OTHER_ORDER.end_to_end_id.toUpperCase() })).toMatchObject({
      ok: false,
      code: 'BANK_ROW_NAMES_OTHER_PAYMENT',
      details: { payment_order_id: ORDER, purpose: 'salary', supplier_invoice_id: null, supplier_invoice_number: null },
    })
  })

  it("asks before the row's own categorization is reversed", async () => {
    const own = { id: 'je-own', status: 'posted', source_type: 'bank_transaction', source_id: TX, voucher_series: 'A', voucher_number: 12 }
    const { supabase } = world({ data: [OTHER_ORDER] }, [own])
    expect(await match(supabase, { journal_entry_id: 'je-own' }, { stornoExisting: true })).toMatchObject({
      ok: false,
      code: 'BANK_ROW_NAMES_OTHER_PAYMENT',
    })
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  it('books when the person answers with the payment it was asked about', async () => {
    const { supabase } = world({ data: [OTHER_ORDER] })
    expect(await match(supabase, {}, { expectedPaymentOrderId: ORDER })).toMatchObject({ ok: true })
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
  })

  it('asks again when the answer names another payment than the row does', async () => {
    const { supabase } = world({ data: [OTHER_ORDER] })
    expect(await match(supabase, {}, { expectedPaymentOrderId: SI })).toMatchObject({ ok: false, code: 'BANK_ROW_NAMES_OTHER_PAYMENT' })
  })

  it('force for a duplicate verifikat does not answer for the payment', async () => {
    const { supabase } = world({ data: [OTHER_ORDER] })
    expect(await match(supabase, {}, { force: true, expectedJournalEntryId: 'je-1' })).toMatchObject({
      ok: false,
      code: 'BANK_ROW_NAMES_OTHER_PAYMENT',
    })
  })

  it("books the payment's own debit on its own invoice without asking", async () => {
    const { supabase } = world({ data: [{ ...OTHER_ORDER, supplier_invoice_id: SI }] })
    expect(await match(supabase)).toMatchObject({ ok: true })
  })

  it('reads no orders for a row that carries no payment id', async () => {
    const { supabase, tables } = world({ error: { message: 'never read' } })
    expect(await match(supabase, { description: 'BG 5050-1055 Kontorsbolaget' })).toMatchObject({ ok: true })
    expect(tables()).not.toContain('payment_orders')
  })

  it('books nothing when the orders could not be read, and says try again', async () => {
    const { supabase } = world({ error: { message: 'timeout' } })
    expect(await match(supabase)).toMatchObject({ ok: false, code: 'BANK_ROW_READ_FAILED', details: { read: 'payment_orders' } })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})

describe('bookSupplierBankMatch and a verifikat its caller has already asked about', () => {
  const HAND = { id: 'je-hand', status: 'posted', source_type: 'manual', source_id: null, entry_date: '2026-09-28', description: null, voucher_series: 'A', voucher_number: 31 }
  const LEG = { id: 'line-hand', journal_entry_id: 'je-hand', account_number: '1930', debit_amount: 0, credit_amount: 1500, journal_entry: HAND }
  const inTheBooks = () => world({ data: [] }, [HAND], [LEG]).supabase
  const plain = { description: 'Betalning' }

  it('asks about it, unless the person has answered for exactly that one', async () => {
    expect(await match(inTheBooks(), plain)).toMatchObject({
      ok: false,
      code: 'MATCH_SI_POSSIBLE_DUPLICATE',
      details: { candidate: { journal_entry_id: 'je-hand' } },
    })
    expect(await match(inTheBooks(), plain, { answeredDuplicateId: 'je-other' })).toMatchObject({ ok: false, code: 'MATCH_SI_POSSIBLE_DUPLICATE' })
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(await match(inTheBooks(), plain, { answeredDuplicateId: 'je-hand' })).toMatchObject({ ok: true })
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
  })

  it('still asks about another one when the person has answered for the first', async () => {
    const second = { ...HAND, id: 'je-second', voucher_number: 32 }
    const { supabase } = world({ data: [] }, [HAND, second], [LEG, { ...LEG, id: 'line-second', journal_entry_id: 'je-second', journal_entry: second }])
    expect(await match(supabase, plain, { answeredDuplicateId: 'je-hand' })).toMatchObject({
      ok: false,
      code: 'MATCH_SI_POSSIBLE_DUPLICATE',
      details: { candidate: { journal_entry_id: 'je-second' } },
    })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})
