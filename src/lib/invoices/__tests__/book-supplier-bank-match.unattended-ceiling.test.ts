/**
 * An API key's unattended ceiling on a supplier bank match is priced on the
 * payment verifikat before anything posts (bookSupplierBankMatch). Under
 * kontantmetoden the payment of a never-booked reverse-charge invoice books
 * the purchase with its fiktiv moms, which the builder reads off the
 * company's momskoder (fetchChartVatTreatments): the ceiling must price those
 * same lines, not build them without the momskoder, where the builder refuses
 * to guess and throws. And with the storno of the row's own categorization
 * asked, every account those lines book must resolve before the storno.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { debitTotal } from '@/lib/bookkeeping/unattended-ceiling'
import type { CreateJournalEntryInput, SupplierInvoice, SupplierInvoiceItem } from '@/types'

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

const { createJournalEntry, findFiscalPeriod, cancelOrphanedEntry, reverseEntry } = await import('@/lib/bookkeeping/engine')
const { findUnresolvableAccounts } = await import('@/lib/bookkeeping/account-validation')
const { bookSupplierBankMatch } = await import('../book-supplier-bank-match')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const TX = '00000000-0000-4000-8000-0000000a0001'
const SI = '00000000-0000-4000-8000-000000000001'
const PAYMENT_JE = 'je-payment'
const OWN_JE = '00000000-0000-4000-8000-00000000e0c1'
/** The row's own categorization, booked by a categorize door. */
const OWN_ENTRY = { id: OWN_JE, status: 'posted', source_type: 'bank_transaction', source_id: TX, voucher_series: 'A', voucher_number: 12 }
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

/** A never-booked EU service purchase: omvänd skattskyldighet, booked at payment under kontantmetoden. */
const INVOICE = {
  id: SI,
  company_id: COMPANY,
  supplier_id: 'sup-1',
  arrival_number: 81,
  supplier_invoice_number: 'EU-4001',
  invoice_date: '2026-09-01',
  due_date: '2026-09-30',
  status: 'registered',
  currency: 'SEK',
  exchange_rate: null,
  subtotal: 1000,
  vat_amount: 0,
  total: 1000,
  total_sek: 1000,
  vat_treatment: 'reverse_charge',
  reverse_charge: true,
  paid_amount: 0,
  remaining_amount: 1000,
  paid_at: null,
  payment_journal_entry_id: null,
  transaction_id: null,
  registration_journal_entry_id: null,
  supplier: { id: 'sup-1', name: 'Hosting GmbH', supplier_type: 'eu_business' },
  items: [
    { id: 'item-0', description: 'Hosting', quantity: 1, unit_price: 1000, line_total: 1000, account_number: '6540', vat_rate: 0.25, vat_amount: 0 },
  ] as unknown as SupplierInvoiceItem[],
} as unknown as SupplierInvoice

const ROW = {
  id: TX,
  date: '2026-09-28',
  amount: -1000,
  currency: 'SEK' as const,
  amount_sek: null,
  cash_account_id: null,
  document_id: null,
  description: 'Bank', original_description: null, reference: null, end_to_end_id: null,
  potential_supplier_invoice_id: SI,
  is_business: null,
  journal_entry_id: null,
  reconciliation_method: null,
}

/** 6540 with a reverse-charge momskod reports ruta 21 itself: no basis pair beside it. */
const MOMSKOD_6540 = { data: [{ account_number: '6540', default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25 }] }
/** No momskod set: 6540 takes the 4598 basis pair, so the verifikat is larger. */
const NO_MOMSKOD = { data: [] }

function world(chart: Array<{ data: unknown }> = [NO_MOMSKOD], entries: unknown[] = []) {
  return createTableMockSupabase({
    company_settings: { data: { accounting_method: 'cash', defer_invoice_booking: false } },
    transaction_voucher_links: { data: [] },
    journal_entries: { data: entries },
    // The company's momskoder, one answer per read.
    chart_of_accounts: chart,
    transactions: { data: [{ id: TX }] },
    supplier_invoices: { data: [{ id: SI }] },
    supplier_invoice_payments: { data: { id: 'pay-1' } },
    document_attachments: { data: null },
    business_events: { data: null },
  })
}

function matchAsKey(
  unattendedCommitLimit: number,
  mock = world(),
  opts: { ownCategorization?: boolean } = {},
) {
  const { supabase } = mock
  return runWithActor({ type: 'api_key', label: 'key', userId: USER, unattendedCommitLimit }, () =>
    bookSupplierBankMatch(supabase as never, {
      transaction: opts.ownCategorization ? { ...ROW, journal_entry_id: OWN_JE, is_business: true } : ROW,
      ...(opts.ownCategorization ? { stornoExisting: true } : {}),
      invoice: INVOICE,
      userId: USER,
      companyId: COMPANY,
      log,
      customLines: null,
      match: { action: 'matched', method: 'manual_confirm', confidence: 1 },
      linkBasis: { basis: 'user_confirmed' },
    }),
  )
}

/** The lines the engine was handed for the payment verifikat. */
function postedLines(): CreateJournalEntryInput['lines'] {
  const input = vi.mocked(createJournalEntry).mock.calls[0]?.[3] as CreateJournalEntryInput | undefined
  return input?.lines ?? []
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.stubEnv('POSTING_EVENTS', '')
  eventBus.clear()
  vi.mocked(findFiscalPeriod).mockResolvedValue('fp-1')
  vi.mocked(createJournalEntry).mockResolvedValue({ id: PAYMENT_JE } as never)
  vi.mocked(cancelOrphanedEntry).mockResolvedValue({ error: null })
  vi.mocked(reverseEntry).mockResolvedValue({ id: 'je-storno' } as never)
  vi.mocked(findUnresolvableAccounts).mockResolvedValue([])
})

describe('bookSupplierBankMatch under an API key ceiling: a kontantmetoden reverse-charge invoice', () => {
  it('books the payment when it is within the ceiling', async () => {
    const result = await matchAsKey(1_000_000)

    expect(result).toMatchObject({ ok: true, journalEntryId: PAYMENT_JE })
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
    // The fiktiv moms is part of what posts: more than the bank amount.
    expect(debitTotal(postedLines())).toBeGreaterThan(1000)
  })

  it('refuses, before anything posts, a payment whose verifikat (fiktiv moms included) is above the ceiling', async () => {
    await matchAsKey(1_000_000)
    const posted = debitTotal(postedLines())
    vi.mocked(createJournalEntry).mockClear()

    const result = await matchAsKey(posted - 0.01)

    expect(result).toMatchObject({ ok: false, code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED' })
    // Priced on the lines the booking posts, not on the bank amount.
    expect((result as { error?: { attempted?: number } }).error?.attempted).toBe(posted)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('prices and posts the lines of one read of the momskoder, even when the kontoplan changes in between', async () => {
    // A second read would see the momskod gone and book the basis pair on top.
    const mock = world([MOMSKOD_6540, NO_MOMSKOD])
    const result = await matchAsKey(1_000_000, mock)

    expect(result).toMatchObject({ ok: true, journalEntryId: PAYMENT_JE })
    expect(mock.findCalls('chart_of_accounts', 'select')).toHaveLength(1)
    // Cost and fiktiv moms on 6540's own sats, no 4598 pair: what the one read says.
    expect(postedLines().some((line) => line.account_number === '4598')).toBe(false)
    expect(debitTotal(postedLines())).toBe(1250)

    // A ceiling just below it refuses on the same figure, before anything posts.
    vi.mocked(createJournalEntry).mockClear()
    const refused = await matchAsKey(1249.99, world([MOMSKOD_6540, NO_MOMSKOD]))
    expect(refused).toMatchObject({ ok: false, code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED' })
    expect((refused as { error?: { attempted?: number } }).error?.attempted).toBe(1250)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('with the storno of the row asked, reverses nothing when an account the generated payment books cannot be resolved', async () => {
    // A deactivated ingående moms account: the engine would refuse the payment after the storno.
    vi.mocked(findUnresolvableAccounts).mockImplementation(async (_supabase, _company, accounts) =>
      accounts.includes('2645') ? ['2645'] : [],
    )
    const mock = world([MOMSKOD_6540], [OWN_ENTRY])
    const result = await matchAsKey(1_000_000, mock, { ownCategorization: true })

    expect(result).toMatchObject({ ok: false, code: 'ACCOUNTS_NOT_IN_CHART' })
    // Every account of the generated verifikat was asked, not only the settlement account.
    expect(findUnresolvableAccounts).toHaveBeenCalledWith(
      mock.supabase,
      COMPANY,
      expect.arrayContaining(['1930', '6540', '2645']),
    )
    expect(reverseEntry).not.toHaveBeenCalled()
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('with the storno of the row asked and every account resolvable, reverses it and books the payment', async () => {
    const mock = world([MOMSKOD_6540], [OWN_ENTRY])
    const result = await matchAsKey(1_000_000, mock, { ownCategorization: true })

    expect(result).toMatchObject({ ok: true, journalEntryId: PAYMENT_JE })
    expect(reverseEntry).toHaveBeenCalledTimes(1)
    expect(debitTotal(postedLines())).toBe(1250)
  })
})
