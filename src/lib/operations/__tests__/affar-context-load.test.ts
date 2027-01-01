import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/transactions/read-with-vouchers', () => ({ readTransactionWithVouchers: vi.fn() }))
vi.mock('@/lib/modules/capabilities', () => ({ loadCompanyCapabilities: vi.fn() }))
vi.mock('@/lib/transactions/own-transfer', () => ({ loadOwnTransferProposals: vi.fn() }))
vi.mock('../inbox-pairings', () => ({ readInboxPairings: vi.fn() }))
vi.mock('@/lib/inkorg/payment-accounts-read', () => ({ readInkorgPaymentAccounts: vi.fn() }))
vi.mock('@/lib/invoices/open-rot-rut-payout-requests', () => ({ loadOpenRotRutPayoutRequests: vi.fn() }))
vi.mock('@/lib/pending-operations/recent-refusals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pending-operations/recent-refusals')>()),
  readRecentRefusals: vi.fn(),
}))
vi.mock('@/lib/documents/inbox-bank-match', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/inbox-bank-match')>()),
  readInboxBankMatch: vi.fn(),
}))
vi.mock('@/lib/documents/inbox-item-actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/inbox-item-actions')>()),
  resolveInboxBookedState: vi.fn(),
}))
vi.mock('../inbox-purchase-on-entry', () => ({ readPurchaseOnEntry: vi.fn() }))
vi.mock('@/lib/inkorg/same-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inkorg/same-file')>()),
  readSameFileOnEntry: vi.fn(),
}))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  getCompanyEntitlements: vi.fn(),
}))
vi.mock('@/lib/transactions/voucher-bank-leg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/voucher-bank-leg')>()),
  readBankLegHolders: vi.fn(),
}))
vi.mock('@/lib/salary/expense-claim-payout-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/expense-claim-payout-state')>()),
  listExpenseClaimsAwaitingPayout: vi.fn(),
}))
vi.mock('@/lib/transactions/salary-run-payouts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/salary-run-payouts')>()),
  findSalaryRunPayouts: vi.fn(),
}))
vi.mock('@/lib/transactions/migration-coverage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/migration-coverage')>()),
  fetchMigrationCoverageEnd: vi.fn(),
  fetchOpenPreMigrationRows: vi.fn(),
}))
vi.mock('@/lib/invoices/duplicate-payment-detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/duplicate-payment-detection')>()),
  detectExplainingVoucherSets: vi.fn(),
}))

import { createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import { readTransactionWithVouchers, type TransactionWithVouchers } from '@/lib/transactions/read-with-vouchers'
import { loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { loadOwnTransferProposals } from '@/lib/transactions/own-transfer'
import { readInboxPairings } from '../inbox-pairings'
import { readInkorgPaymentAccounts } from '@/lib/inkorg/payment-accounts-read'
import { loadOpenRotRutPayoutRequests } from '@/lib/invoices/open-rot-rut-payout-requests'
import { readRecentRefusals, type RecentRefusal } from '@/lib/pending-operations/recent-refusals'
import { readInboxBankMatch, type BankMatch } from '@/lib/documents/inbox-bank-match'
import { resolveInboxBookedState } from '@/lib/documents/inbox-item-actions'
import { readSameFileOnEntry } from '@/lib/inkorg/same-file'
import { readPurchaseOnEntry } from '../inbox-purchase-on-entry'
import { getCompanyEntitlements } from '@/lib/entitlements/has-capability'
import { readBankLegHolders } from '@/lib/transactions/voucher-bank-leg'
import { listExpenseClaimsAwaitingPayout } from '@/lib/salary/expense-claim-payout-state'
import { findSalaryRunPayouts } from '@/lib/transactions/salary-run-payouts'
import { fetchMigrationCoverageEnd, fetchOpenPreMigrationRows } from '@/lib/transactions/migration-coverage'
import { detectExplainingVoucherSets } from '@/lib/invoices/duplicate-payment-detection'
import { loadAffarContext } from '../affar-context-load'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const TX = '22222222-2222-4222-8222-222222222222'
const ITEM = '33333333-3333-4333-8333-333333333333'
const DOC = '44444444-4444-4444-8444-444444444444'
const YEAR_ID = '55555555-5555-4555-8555-555555555555'
const RECEIPT_ITEM = '66666666-6666-4666-8666-666666666666'
const OTHER_TX = '77777777-7777-4777-8777-777777777777'
const TODAY = '2026-11-30'

const log = { warn: vi.fn() }

const RECEIPT = {
  documentKind: 'receipt',
  merchantCategory: 'other',
  supplier: { name: 'Clas Ohlson AB', orgNumber: '556035-8672', vatNumber: 'SE556035867201', address: null, bankgiro: null, plusgiro: null },
  invoice: { invoiceNumber: null, invoiceDate: '2026-11-03', dueDate: null, paymentReference: null, currency: 'SEK' },
  lineItems: [{ description: 'USB-kabel', quantity: 1, unitPrice: 1000, amount: 1000, vatRate: 25 }],
  totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
  vatBreakdown: [{ rate: 25, base: 1000, amount: 250 }],
  payment: { method: 'card', cardLast4: '3667' },
  confidence: 0.9,
}

const INVOICE = {
  ...RECEIPT,
  documentKind: 'supplier_invoice',
  invoice: { invoiceNumber: 'F-4711', invoiceDate: '2026-11-20', dueDate: '2026-12-20', paymentReference: '123456789', currency: 'SEK' },
  payment: { method: 'invoice', cardLast4: null },
}

function itemRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ITEM,
    status: 'received',
    source: 'upload',
    created_at: '2026-11-03T10:00:00Z',
    document_id: DOC,
    resend_email_id: null,
    channel_context: null,
    kind_hint: null,
    extracted_data: RECEIPT,
    routed_to_arkiv_at: null,
    matched_supplier_id: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    email_from: null,
    email_subject: null,
    email_received_at: null,
    error_message: null,
    bank_match_transaction_id: TX,
    bank_match_basis: 'rule_amount_date',
    bank_match_evidence_level: 'trolig',
    bank_match_source_key: 'key',
    bank_match_no_match_reason: null,
    document_hold: null,
    ...overrides,
  }
}

function bankRow(overrides: Partial<TransactionWithVouchers> = {}): TransactionWithVouchers {
  return {
    transaction_id: TX,
    date: '2026-11-03',
    value_date: null,
    description: 'Clas Ohlson',
    original_description: 'KORTKÖP CLAS OHLSON',
    amount: -1250,
    currency: 'SEK',
    amount_sek: -1250,
    reference: null,
    merchant_name: 'Clas Ohlson',
    counterparty_account: null,
    counterparty_iban: null,
    counterparty_org_number: null,
    billing_country: null,
    card_country: null,
    stripe_managed_payments: false,
    instructed_amount: null,
    instructed_currency: null,
    balance_after: null,
    is_enriched: null,
    is_business: null,
    category: null,
    is_ignored: false,
    external_id: null,
    provider_transaction_id: null,
    end_to_end_id: null,
    import_source: 'bank_feed',
    reconciliation_method: null,
    cash_account_id: 'cash-1',
    invoice_id: null,
    supplier_invoice_id: null,
    potential_invoice_id: null,
    potential_supplier_invoice_id: null,
    potential_journal_entry_id: null,
    potential_match_confidence: null,
    potential_match_method: null,
    exchange_rate: null,
    exchange_rate_date: null,
    transaction_method: null,
    title_edited_at: null,
    journal_entry_id: null,
    document_id: null,
    receipt_id: null,
    created_at: null,
    updated_at: null,
    booked: false,
    verifikat: [],
    documents: [],
    ...overrides,
  }
}

function bankMatch(level: BankMatch['evidence_level'] = 'trolig'): BankMatch {
  return { transaction_id: TX, date: '2026-11-03', amount: -1250, currency: 'SEK', counterparty: 'Clas Ohlson', basis: 'rule_amount_date', evidence_level: level }
}

const YEAR = { id: YEAR_ID, name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }

/** A booking of the counterparty: 5410 against the bank, no moms. */
const booking = (transactionId: string, date: string) => ({
  transaction_id: transactionId,
  date,
  amount: -499,
  journal_entry_id: `${transactionId}-entry`,
  settlement_ledger: '1930',
  lines: [
    { account: '5410', debit: 499, credit: 0 },
    { account: '1930', debit: 0, credit: 499 },
  ],
})

const has = (calls: { method: string; args: unknown[] }[], method: string, column: string, value?: unknown) =>
  calls.some((c) => c.method === method && c.args[0] === column && (value === undefined || c.args[1] === value))

type Answer = TableMockResult | TableMockResolver

/** Every table the loader reads, each chain recorded, so a test can check the company filter on all of them. */
function db(overrides: Record<string, Answer> = {}) {
  const chains: Array<{ table: string; calls: { method: string; args: unknown[] }[] }> = []
  const answers: Record<string, Answer> = {
    invoice_inbox_items: (calls) => {
      if (has(calls, 'eq', 'id', RECEIPT_ITEM)) return { data: itemRow({ id: RECEIPT_ITEM, bank_match_transaction_id: null }) }
      if (has(calls, 'eq', 'id')) return { data: itemRow() }
      if (has(calls, 'eq', 'matched_transaction_id')) return { data: [] }
      return { data: [itemRow()] }
    },
    document_attachments: { data: [{ id: DOC, file_name: 'kvitto.pdf', extracted_data: null, upload_source: 'upload' }] },
    company_settings: {
      data: { entity_type: 'aktiebolag', accounting_method: 'accrual', vat_registered: true, moms_period: 'quarterly', bookkeeping_locked_through: null },
    },
    fiscal_periods: (calls) => (calls.some((c) => c.method === 'maybeSingle') ? { data: YEAR } : { data: [YEAR] }),
    fiscal_period_frameworks: { data: { fiscal_period_id: YEAR_ID, framework: 'k2', source: 'election' } },
    agent_memory: {
      data: [
        { id: 'fact-clas', content: 'Clas Ohlson är vår leverantör av kontorsmaterial' },
        { id: 'fact-lunch', content: 'Kundluncher bokas som representation' },
      ],
    },
    'rpc:booking_precedents': (calls) => {
      const names = ((calls[0]?.args[0] as { p_names?: string[] } | undefined)?.p_names ?? []) as string[]
      return {
        data: {
          names: Object.fromEntries(names.map((n) => [n, 'clas ohlson'])),
          bookings: { 'clas ohlson': [booking('later-row', '2026-11-20'), booking('earlier-row', '2026-10-01')] },
        },
      }
    },
    transactions: { data: { id: TX, potential_rot_rut_payout_request_id: null } },
    open_bank_rows: { data: [] },
    supplier_invoices: { data: null },
    invoices: { data: null },
    journal_entries: { data: [] },
    companies: { data: { entity_type: 'aktiebolag', accounting_framework: 'k2' } },
    ...overrides,
  }
  const tracked: Record<string, TableMockResolver> = {}
  for (const [table, answer] of Object.entries(answers)) {
    tracked[table] = (calls) => {
      chains.push({ table, calls: [...calls] })
      return typeof answer === 'function' ? answer(calls) : answer
    }
  }
  const mock = createTableMockSupabase(tracked)
  return { ...mock, chains, client: mock.supabase as unknown as SupabaseClient }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readTransactionWithVouchers).mockResolvedValue(bankRow())
  vi.mocked(loadCompanyCapabilities).mockResolvedValue(null)
  vi.mocked(loadOwnTransferProposals).mockResolvedValue(new Map())
  vi.mocked(readInboxPairings).mockImplementation(async () => new Map())
  vi.mocked(readInkorgPaymentAccounts).mockResolvedValue([])
  vi.mocked(loadOpenRotRutPayoutRequests).mockResolvedValue({ requests: [], error: null })
  vi.mocked(readRecentRefusals).mockResolvedValue([])
  vi.mocked(readInboxBankMatch).mockResolvedValue(bankMatch())
  vi.mocked(resolveInboxBookedState).mockImplementation(async (_s, _c, rows) => new Map(rows.map((r) => [r.id, { journalEntryId: null, underlag: null }])))
  vi.mocked(readSameFileOnEntry).mockResolvedValue(null)
  vi.mocked(readPurchaseOnEntry).mockResolvedValue(null)
  vi.mocked(getCompanyEntitlements).mockResolvedValue({ capabilities: [] } as unknown as Awaited<ReturnType<typeof getCompanyEntitlements>>)
  vi.mocked(readBankLegHolders).mockResolvedValue({ ok: true, holders: new Map() } as Awaited<ReturnType<typeof readBankLegHolders>>)
  vi.mocked(listExpenseClaimsAwaitingPayout).mockResolvedValue([])
  vi.mocked(findSalaryRunPayouts).mockResolvedValue({ links: new Map(), to_book: new Map(), without_run: new Set() })
  vi.mocked(fetchMigrationCoverageEnd).mockResolvedValue(null)
  vi.mocked(fetchOpenPreMigrationRows).mockResolvedValue([])
  vi.mocked(detectExplainingVoucherSets).mockResolvedValue(new Map())
})

const load = (client: SupabaseClient, anchor: Parameters<typeof loadAffarContext>[2], options: Parameters<typeof loadAffarContext>[3] = {}) =>
  loadAffarContext(client, COMPANY, anchor, { today: TODAY, log, ...options })

describe('loadAffarContext', () => {
  it("answers null for an id that is not one of the company's records", async () => {
    const { client, tables } = db({ invoice_inbox_items: { data: null } })
    vi.mocked(readTransactionWithVouchers).mockResolvedValue(null)

    expect(await load(client, { transactionId: TX })).toBeNull()
    expect(readTransactionWithVouchers).toHaveBeenCalledWith(client, COMPANY, TX)
    expect(await load(client, { inboxItemId: ITEM })).toBeNull()

    const before = tables().length
    expect(await load(client, { inboxItemId: 'not-a-uuid' })).toBeNull()
    expect(tables().length).toBe(before)
  })

  it('reads a bank row with the receipt that looks paid by it, every read filtered by the company', async () => {
    const { client, chains, tables, findCall } = db()

    const ctx = await load(client, { transactionId: TX })

    expect(ctx).not.toBeNull()
    expect(ctx!.transaction_id).toBe(TX)
    expect(ctx!.date).toBe('2026-11-03')
    expect(ctx!.evidence).toMatchObject({
      status: 'ok',
      bank_row: { transaction_id: TX, amount: -1250, bank_text: 'KORTKÖP CLAS OHLSON', description: 'Clas Ohlson' },
      documents: [
        {
          document_id: DOC,
          inbox_item_id: ITEM,
          role: 'proposed',
          kind: 'receipt',
          seller: { name: 'Clas Ohlson AB', country: 'SE', region: 'se' },
          lines: ['USB-kabel'],
          source: { door: 'upload', mail: null },
        },
      ],
    })
    expect(ctx!.company).toMatchObject({ status: 'ok', legal_form: 'Aktiebolag', accounting_framework: 'K2' })
    expect(ctx!.period).toMatchObject({ status: 'ok', fiscal_year: { fiscal_period_id: YEAR_ID, holds_date: true }, verdict: { status: 'open' } })
    // "Som förra gången" is the app's answer; the list holds only the bookings before the affär's date.
    expect(ctx!.how_you_book).toMatchObject({
      status: 'ok',
      as_last_time: { account: '5410', vat_treatment: 'exempt' },
      earlier: [{ transaction_id: 'earlier-row', account: '5410' }],
    })
    expect(ctx!.saved_facts).toMatchObject({ status: 'ok', saved_account: null, facts: [{ fact_id: 'fact-clas' }] })
    expect(ctx!.state).toMatchObject({
      status: 'ok',
      booked: false,
      set_aside: null,
      undecided: [],
      inkorg: { inbox_item_id: ITEM, question: 'already_paid' },
      to_book: { transaction_id: TX, underlag: 'found', suggestion: null, door: 'screen' },
    })
    expect(ctx!.missing).toEqual(['approval'])
    expect(ctx!.next_step).toEqual({ kind: 'bank_row', transaction_id: TX, door: 'screen', suggestion: null })
    expect(ctx!.left_out).toEqual([])
    expect(ctx).not.toHaveProperty('refusals')

    // Every read names the company: by company_id (the companies row by its id), the precedent call by its argument.
    for (const chain of chains.filter((c) => !c.table.startsWith('rpc:'))) {
      const filter = chain.table === 'companies' ? has(chain.calls, 'eq', 'id', COMPANY) : has(chain.calls, 'eq', 'company_id', COMPANY)
      expect(filter, `${chain.table} without the company filter`).toBe(true)
    }
    expect(findCall('rpc:booking_precedents', 'rpc')?.[0]).toMatchObject({ p_company_id: COMPANY })
    const answered = new Set(chains.map((c) => c.table))
    expect([...new Set(tables())].filter((table) => !answered.has(table))).toEqual([])
    for (const chain of chains) {
      expect(chain.calls.some((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toBe(false)
    }
    // The salary pick is weighed against the other open rows of the same amount, as the list weighs it.
    expect(findCall('open_bank_rows', 'eq')).toBeDefined()
    expect(vi.mocked(findSalaryRunPayouts).mock.calls[0]?.[2][0]).toMatchObject({ id: TX, amount: -1250 })
  })

  describe("Att bokföra's matches on the row", () => {
    it('reads the salary run, the utlägg, the ROT/RUT hint and the imported ledger the way its list does', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)

      vi.mocked(findSalaryRunPayouts).mockResolvedValueOnce({
        links: new Map([[TX, { journal_entry_id: 'je-salary', salary_run_id: 'run', voucher: 'L12', entry_date: '2026-11-03', period: '2026-10' }]]),
        to_book: new Map(),
        without_run: new Set(),
      })
      let ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })
      expect(ctx!.state).toMatchObject({ to_book: { underlag: 'missing', suggestion: { kind: 'salary', journalEntryId: 'je-salary' }, door: 'match_voucher' } })
      expect(ctx!.missing).toEqual(['approval'])

      vi.mocked(listExpenseClaimsAwaitingPayout).mockResolvedValueOnce([
        { id: 'claim', employee_id: 'emp', claimant_name: 'Anna', liability_account: '2820', amount_sek: 1250, expense_date: '2026-10-20' },
      ] as unknown as Awaited<ReturnType<typeof listExpenseClaimsAwaitingPayout>>)
      ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })
      expect(ctx!.state).toMatchObject({ to_book: { suggestion: { kind: 'expense_payout', name: 'Anna' }, door: 'bank_rows' } })
      expect(ctx!.missing).not.toContain('document')

      vi.mocked(fetchMigrationCoverageEnd).mockResolvedValueOnce('2026-12-31')
      vi.mocked(fetchOpenPreMigrationRows).mockResolvedValueOnce([
        { scanAccount: null, rows: [{ id: TX, date: '2026-11-03', amount: -1250, currency: 'SEK', amount_sek: -1250, exchange_rate: null }] },
      ])
      vi.mocked(detectExplainingVoucherSets).mockResolvedValueOnce(new Map([[TX, {} as never]]))
      ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })
      expect(ctx!.state).toMatchObject({ to_book: { suggestion: { kind: 'ledger' }, door: 'match_voucher' } })

      // Money in from Skatteverket's ROT/RUT payout: the row's own hint, its begäran still open.
      vi.mocked(readTransactionWithVouchers).mockResolvedValue(bankRow({ amount: 9000, amount_sek: 9000 }))
      vi.mocked(loadOpenRotRutPayoutRequests).mockResolvedValue({ requests: [{ id: 'req-1' } as never], error: null })
      ctx = await load(db({ invoice_inbox_items: { data: [] }, transactions: { data: { id: TX, potential_rot_rut_payout_request_id: 'req-1' } } }).client, { transactionId: TX })
      expect(ctx!.state).toMatchObject({ to_book: { suggestion: { kind: 'rot_rut' } } })
      expect(ctx!.missing).toEqual(['approval'])
    })

    it('lets an open customer invoice the row is proposed to pay decide before a ROT/RUT set, as the list orders them', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(readTransactionWithVouchers).mockResolvedValue(bankRow({ amount: 9000, amount_sek: 9000, potential_invoice_id: 'inv-1' }))
      vi.mocked(loadOpenRotRutPayoutRequests).mockResolvedValue({ requests: [{ id: 'req-1' } as never], error: null })

      const ctx = await load(
        db({ invoice_inbox_items: { data: [] }, invoices: { data: { id: 'inv-1', invoice_number: '12', status: 'sent', remaining_amount: 9000, currency: 'SEK' } } }).client,
        { transactionId: TX },
      )

      expect(ctx!.state).toMatchObject({ undecided: [], to_book: { suggestion: { kind: 'invoice', number: '12' }, door: 'bank_rows' } })
      expect(ctx!.next_step).toMatchObject({ kind: 'bank_row', suggestion: 'invoice' })
    })

    it('says the next step is unknown, and names nothing missing, for money in a ROT/RUT set may settle', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(readTransactionWithVouchers).mockResolvedValue(bankRow({ amount: 9000, amount_sek: 9000 }))
      vi.mocked(loadOpenRotRutPayoutRequests).mockResolvedValue({ requests: [{ id: 'req-1' } as never], error: null })

      const ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })

      expect(ctx!.next_step).toEqual({ kind: 'unknown', reason: 'rot_rut_set' })
      expect(ctx!.missing).toEqual([])
      expect(ctx!.state).toMatchObject({ to_book: null, undecided: [{ part: 'bank_row', reason: 'rot_rut_set' }] })
    })

    it('says the next step is unknown when a match read fails', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(findSalaryRunPayouts).mockRejectedValueOnce(new Error('timeout'))
      const ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })
      expect(ctx!.next_step).toEqual({ kind: 'unknown', reason: 'read_failed' })
      expect(ctx!.missing).toEqual([])
    })
  })

  it.each([
    ['ignored', { is_ignored: true }],
    ['private', { is_business: false }],
  ] as const)('says a %s row is set aside, names nothing missing and reads no match for it', async (reason, flags) => {
    vi.mocked(readInboxBankMatch).mockResolvedValue(null)
    vi.mocked(readTransactionWithVouchers).mockResolvedValue(bankRow(flags))

    const ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })

    expect(ctx!.next_step).toEqual({ kind: 'set_aside', reason })
    expect(ctx!.missing).toEqual([])
    expect(ctx!.state).toMatchObject({ set_aside: reason, to_book: null })
    expect(findSalaryRunPayouts).not.toHaveBeenCalled()
    expect(loadOwnTransferProposals).not.toHaveBeenCalled()
  })

  it('puts only a proposal at a level that pairs on the bank row on it, and never a companion receipt', async () => {
    vi.mocked(readInboxBankMatch).mockResolvedValue(bankMatch('mojlig'))
    let ctx = await load(db().client, { transactionId: TX })
    expect(ctx!.state).toMatchObject({ to_book: { underlag: 'missing', door: 'screen' } })
    // The document is still shown, as the proposal it is.
    expect(ctx!.evidence).toMatchObject({ documents: [{ role: 'proposed', bank_match: { evidence_level: 'mojlig' } }] })

    vi.mocked(readInboxBankMatch).mockResolvedValue(bankMatch('stark'))
    vi.mocked(readInboxPairings).mockImplementation(async () => new Map([[ITEM, { role: 'receipt' as const, invoice_item_id: 'invoice-item', basis: 'invoice_number' as const }]]))
    ctx = await load(db().client, { transactionId: TX })
    expect(ctx!.state).toMatchObject({ to_book: { underlag: 'missing' } })
  })

  it("follows the Inkorg for an item matched to a booked row whose verifikat lacks its document", async () => {
    vi.mocked(readTransactionWithVouchers).mockResolvedValue(bankRow({ booked: true, journal_entry_id: 'je-1' }))
    vi.mocked(resolveInboxBookedState).mockImplementation(async (_s, _c, rows) => new Map(rows.map((r) => [r.id, { journalEntryId: 'je-1', underlag: 'unlinked' as const }])))
    const { client } = db({ invoice_inbox_items: { data: itemRow({ matched_transaction_id: TX, bank_match_transaction_id: null }) } })

    const ctx = await load(client, { inboxItemId: ITEM })

    expect(ctx!.state).toMatchObject({ booked: true, inkorg: { question: 'underlag_off_entry' } })
    expect(ctx!.next_step).toMatchObject({ kind: 'inkorg', question: 'underlag_off_entry', action: 'open_matched_entry' })
  })

  describe('what the focus view passes the Inkorg decision', () => {
    it('names the verifikat the same file is booked on', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(readSameFileOnEntry).mockResolvedValue({ journal_entry_id: 'je-same', voucher: 'A158' })
      const ctx = await load(db({ invoice_inbox_items: { data: itemRow({ bank_match_transaction_id: null }) } }).client, { inboxItemId: ITEM })
      expect(ctx!.state).toMatchObject({ inkorg: { question: 'same_file_booked', actions: ['not_underlag', 'open_booked_entry'] } })
    })

    it('names the verifikat the purchase looks booked on, and is unknown when that cannot be read', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      const open = { invoice_inbox_items: { data: itemRow({ bank_match_transaction_id: null }) } }
      vi.mocked(readPurchaseOnEntry).mockResolvedValue({ journal_entry_id: 'je-hand', voucher: 'A212', date: '2026-11-25', basis: 'number', text: 'Kvitto 0815', amount_agrees: true, has_underlag: false, attach: 'ok' })
      let ctx = await load(db(open).client, { inboxItemId: ITEM })
      expect(ctx!.state).toMatchObject({
        inkorg: {
          question: 'purchase_on_entry',
          actions: ['attach_to_entry', 'open_booked_entry', 'other_purchase'],
          looks_booked_on: { journal_entry_id: 'je-hand', voucher: 'A212' },
        },
      })

      vi.mocked(readPurchaseOnEntry).mockRejectedValue(new Error('timeout'))
      ctx = await load(db(open).client, { inboxItemId: ITEM })
      expect(ctx!.state).toMatchObject({ inkorg: null, undecided: [{ part: 'inkorg', reason: 'read_failed' }] })
    })

    it('offers the company card no bank feed brings rows in for, first when the receipt was paid with it', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(readInkorgPaymentAccounts).mockResolvedValue([{ id: 'card', name: 'Företagskort', ledger_account: '1931', kind: 'card', card_last4: ['3667'], own_cards_only: true }])
      const ctx = await load(db({ invoice_inbox_items: { data: itemRow({ bank_match_transaction_id: null }) } }).client, { inboxItemId: ITEM })
      expect(ctx!.state).toMatchObject({ inkorg: { question: 'who_paid', actions: ['paid_from_account', 'match_purchase', 'expense'] } })
    })

    it('asks to read a document nobody read where the company can, and is unknown when that cannot be told', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      const unread = { invoice_inbox_items: { data: itemRow({ extracted_data: null, bank_match_transaction_id: null }) } }
      vi.mocked(getCompanyEntitlements).mockResolvedValue({ capabilities: ['ai'] } as unknown as Awaited<ReturnType<typeof getCompanyEntitlements>>)
      let ctx = await load(db(unread).client, { inboxItemId: ITEM })
      expect(ctx!.state).toMatchObject({ inkorg: { question: 'not_read', actions: ['retry_reading', 'match_purchase', 'expense'] } })

      vi.mocked(getCompanyEntitlements).mockRejectedValue(new Error('grants read failed'))
      ctx = await load(db(unread).client, { inboxItemId: ITEM })
      expect(ctx!.next_step).toEqual({ kind: 'unknown', reason: 'read_failed' })
      expect(ctx!.missing).toEqual([])
    })

    it('passes the receipt an invoice came with as its companion', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(readInboxPairings).mockImplementation(async () => new Map([[ITEM, { role: 'invoice' as const, receipt_item_id: RECEIPT_ITEM, basis: 'invoice_number' as const }]]))
      const ctx = await load(db({ invoice_inbox_items: (calls) => (has(calls, 'eq', 'id', RECEIPT_ITEM) ? { data: itemRow({ id: RECEIPT_ITEM }) } : { data: itemRow({ extracted_data: INVOICE, bank_match_transaction_id: null }) }) }).client, { inboxItemId: ITEM })
      // An invoice its receipt says is paid asks who paid, with the receipt's card as the evidence.
      expect(ctx!.state).toMatchObject({ inkorg: { question: 'who_paid' } })
    })
  })

  it("takes a verifikat's documents only when it books this row alone", async () => {
    vi.mocked(readInboxBankMatch).mockResolvedValue(null)
    vi.mocked(readTransactionWithVouchers).mockResolvedValue(
      bankRow({
        booked: true,
        journal_entry_id: 'je-solo',
        documents: [
          { document_id: 'doc-solo', file_name: 'a.pdf', mime_type: null, doc_type: null, page_count: null, journal_entry_id: 'je-solo', pinned_to_transaction: false },
          { document_id: 'doc-shared', file_name: 'b.pdf', mime_type: null, doc_type: null, page_count: null, journal_entry_id: 'je-shared', pinned_to_transaction: false },
        ],
      }),
    )
    vi.mocked(readBankLegHolders).mockResolvedValue({
      ok: true,
      holders: new Map([['je-shared', [{ transactionId: OTHER_TX, amount: -300, currency: 'SEK', cashAccountId: 'cash-1' }]]]),
    } as Awaited<ReturnType<typeof readBankLegHolders>>)

    const ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })

    expect(readBankLegHolders).toHaveBeenCalledWith(expect.anything(), COMPANY, ['je-solo', 'je-shared'], [TX])
    expect(ctx!.evidence).toMatchObject({ documents: [{ document_id: 'doc-solo', role: 'on_verifikat' }] })
    expect((ctx!.evidence as { documents: unknown[] }).documents).toHaveLength(1)
    expect(ctx!.next_step).toEqual({ kind: 'done' })
  })

  it('gives a section that cannot be read as unavailable and keeps the rest', async () => {
    const { client } = db({
      'rpc:booking_precedents': { error: { message: 'statement timeout' } },
      document_attachments: { error: { message: 'connection reset' } },
    })

    const ctx = await load(client, { transactionId: TX })

    expect(ctx!.how_you_book).toEqual({ status: 'unavailable' })
    expect(ctx!.evidence).toEqual({ status: 'unavailable' })
    expect(ctx!.company).toMatchObject({ status: 'ok', legal_form: 'Aktiebolag' })
    // Without the documents Att bokföra's row is not judged: unknown, nothing named missing.
    expect(ctx!.state).toMatchObject({ status: 'ok', to_book: null })
    expect(ctx!.next_step).toEqual({ kind: 'unknown', reason: 'read_failed' })
    expect(ctx!.missing).toEqual([])
    expect(log.warn).toHaveBeenCalled()
  })

  it('reads an inbox item with no bank row, and asks for the payment of its invoice', async () => {
    vi.mocked(readInboxBankMatch).mockResolvedValue(null)
    const { client } = db({
      invoice_inbox_items: {
        data: itemRow({
          source: 'email',
          extracted_data: INVOICE,
          bank_match_transaction_id: null,
          email_from: 'Clas Ohlson <faktura@clasohlson.se>',
          email_subject: 'Faktura F-4711',
          email_received_at: '2026-11-20T08:00:00Z',
        }),
      },
      // The settings row names no legal form: the companies row does, as the Inkorg page reads it.
      company_settings: { data: { entity_type: null, accounting_method: 'accrual', vat_registered: true, moms_period: 'quarterly', bookkeeping_locked_through: null } },
    })

    const ctx = await load(client, { inboxItemId: ITEM })

    expect(readTransactionWithVouchers).not.toHaveBeenCalled()
    expect(ctx!.date).toBe('2026-11-20')
    expect(ctx!.company).toMatchObject({ status: 'ok', legal_form: 'Aktiebolag' })
    expect(ctx!.evidence).toMatchObject({
      status: 'ok',
      bank_row: null,
      documents: [
        {
          role: 'anchor',
          kind: 'supplier_invoice',
          invoice_number: 'F-4711',
          source: { door: 'intake_email', mail: { sender: 'faktura@clasohlson.se', subject: 'Faktura F-4711' } },
        },
      ],
    })
    expect(ctx!.state).toMatchObject({ status: 'ok', booked: false, inkorg: { question: 'invoice_paid' }, to_book: null })
    expect(ctx!.missing).toEqual(['payment'])
    expect(ctx!.next_step).toMatchObject({ kind: 'inkorg', action: 'register_invoice' })
  })

  it('leaves the inbox out for a company without it: no inbox documents, no Inkorg decision', async () => {
    const ctx = await load(db().client, { transactionId: TX }, { readable: { inbox: false } })
    expect(ctx!.left_out).toContainEqual({ part: 'inbox', scope: 'package:receipts-and-documents' })
    expect(ctx!.evidence).toMatchObject({ status: 'ok', documents: [] })
    expect(ctx!.state).toMatchObject({ inkorg: null, undecided: [{ part: 'inkorg', reason: 'inbox_off' }] })
    // Att bokföra's row is still its own: the receipt it holds on the row is counted, unseen.
    expect(ctx!.state).toMatchObject({ to_book: { underlag: 'found', door: 'screen' } })
    expect(ctx!.next_step).toMatchObject({ kind: 'bank_row', door: 'screen' })
    expect(readSameFileOnEntry).not.toHaveBeenCalled()
  })

  it('reads a VAT registration the settings row leaves empty as unknown, never as not registered', async () => {
    const ctx = await load(
      db({ company_settings: { data: { entity_type: 'aktiebolag', accounting_method: 'accrual', vat_registered: null, moms_period: null, bookkeeping_locked_through: null } } }).client,
      { transactionId: TX },
    )
    expect(ctx!.company).toMatchObject({ status: 'ok', vat_registered: null })
  })

  describe("what the caller's key may read", () => {
    it('leaves out the saved facts and the questions without agent:read, and reads neither', async () => {
      const { client, tables } = db()
      const ctx = await load(client, { transactionId: TX }, { readable: { facts: false, questions: false } })
      expect(ctx!.saved_facts).toEqual({ status: 'left_out', scope: 'agent:read' })
      expect(ctx!.why).toEqual({ status: 'left_out', scope: 'agent:read' })
      expect(ctx!.left_out).toEqual([
        { part: 'saved_facts', scope: 'agent:read' },
        { part: 'why', scope: 'agent:read' },
      ])
      expect(tables()).not.toContain('agent_memory')
    })

    it('leaves out a supplier invoice the row points at without suppliers:read, and the next step with it', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(readTransactionWithVouchers).mockResolvedValue(bankRow({ potential_supplier_invoice_id: 'si-1' }))
      const { client, tables } = db({ invoice_inbox_items: { data: [] } })

      const ctx = await load(client, { transactionId: TX }, { readable: { supplierInvoices: false } })

      expect(tables()).not.toContain('supplier_invoices')
      expect(ctx!.state).toMatchObject({ left_out: ['suppliers:read'], supplier_invoice: null, to_book: null })
      expect(ctx!.left_out).toContainEqual({ part: 'state', scope: 'suppliers:read' })
      expect(ctx!.next_step).toEqual({ kind: 'unknown', reason: 'missing_scope' })
      expect(ctx!.missing).toEqual([])
    })

    it('leaves out the company settings without companies:read and the fiscal year without reports:read', async () => {
      const { client } = db()
      const ctx = await load(client, { transactionId: TX }, { readable: { company: false, periods: false } })
      expect(ctx!.company).toEqual({ status: 'left_out', scope: 'companies:read' })
      expect(ctx!.period).toEqual({ status: 'left_out', scope: 'reports:read' })
      expect(ctx!.left_out).toEqual(expect.arrayContaining([
        { part: 'company', scope: 'companies:read' },
        { part: 'period', scope: 'reports:read' },
      ]))
      const json = JSON.stringify(ctx)
      for (const field of ['accounting_method', 'moms_period', 'vat_registered', 'fiscal_period_id', YEAR_ID]) expect(json).not.toContain(field)
      // The decisions still read what they need: the row's next step is its own.
      expect(ctx!.next_step).toMatchObject({ kind: 'bank_row', door: 'screen' })
    })

    it('shows no claimant without suppliers:read and no salary run without payroll:read, and the step they decide is unknown', async () => {
      vi.mocked(readInboxBankMatch).mockResolvedValue(null)
      vi.mocked(listExpenseClaimsAwaitingPayout).mockResolvedValue([
        { id: 'claim', employee_id: 'emp', claimant_name: 'Anna Andersson', liability_account: '2820', amount_sek: 1250, expense_date: '2026-10-20' },
      ] as unknown as Awaited<ReturnType<typeof listExpenseClaimsAwaitingPayout>>)
      let ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX }, { readable: { expenseClaims: false } })
      expect(JSON.stringify(ctx)).not.toContain('Anna')
      expect(ctx!.next_step).toEqual({ kind: 'unknown', reason: 'missing_scope' })
      expect(ctx!.missing).toEqual([])
      expect(ctx!.left_out).toContainEqual({ part: 'state', scope: 'suppliers:read' })

      vi.mocked(listExpenseClaimsAwaitingPayout).mockResolvedValue([])
      vi.mocked(findSalaryRunPayouts).mockResolvedValue({
        links: new Map(),
        to_book: new Map([[TX, { salary_run_id: 'run-4711', period: '2026-10' }]]),
        without_run: new Set(),
      })
      ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX }, { readable: { payroll: false } })
      const json = JSON.stringify(ctx)
      for (const field of ['run-4711', '/salary/runs', '"period":"2026-10"']) expect(json).not.toContain(field)
      expect(ctx!.next_step).toEqual({ kind: 'unknown', reason: 'missing_scope' })
      expect(ctx!.left_out).toContainEqual({ part: 'state', scope: 'payroll:read' })

      // With the scope, the run is the row's match.
      ctx = await load(db({ invoice_inbox_items: { data: [] } }).client, { transactionId: TX })
      expect(ctx!.state).toMatchObject({ to_book: { suggestion: { kind: 'salary_to_book', period: '2026-10' }, door: 'salary_run' } })
    })

    it('reads the refusals that name the counterparty only when it may', async () => {
      const refusal = (title: string, reason: string): RecentRefusal => ({
        operation_type: 'categorize_transaction',
        title,
        category: 'wrong_category',
        reason,
        written_by: 'person',
        refused_on: '2026-11-20',
      })
      vi.mocked(readRecentRefusals).mockResolvedValue([refusal('Bokför Clas Ohlson på 5410', 'Fel konto'), refusal('Bokför Telia', 'Dubblett')])

      const without = await load(db().client, { transactionId: TX })
      expect(without).not.toHaveProperty('refusals')
      expect(readRecentRefusals).not.toHaveBeenCalled()

      const withScope = await load(db().client, { transactionId: TX }, { readable: { refusals: true } })
      expect(withScope!.refusals).toEqual({ status: 'ok', items: [refusal('Bokför Clas Ohlson på 5410', 'Fel konto')] })

      // A payroll proposal's refusal is read only by a caller that may read payroll.
      await load(db().client, { transactionId: TX }, { readable: { refusals: true, payroll: false } })
      expect(vi.mocked(readRecentRefusals).mock.calls.map(([, , reader]) => reader.payroll)).toEqual([true, false])
    })
  })
})
