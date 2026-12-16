import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/transactions/read-with-vouchers', () => ({ readTransactionWithVouchers: vi.fn() }))
vi.mock('@/lib/modules/capabilities', () => ({ loadCompanyCapabilities: vi.fn() }))
vi.mock('@/lib/transactions/own-transfer', () => ({ loadOwnTransferProposals: vi.fn() }))
vi.mock('../inbox-pairings', () => ({ readInboxPairings: vi.fn() }))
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

import { createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import { readTransactionWithVouchers, type TransactionWithVouchers } from '@/lib/transactions/read-with-vouchers'
import { loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { loadOwnTransferProposals } from '@/lib/transactions/own-transfer'
import { readInboxPairings } from '../inbox-pairings'
import { readRecentRefusals, type RecentRefusal } from '@/lib/pending-operations/recent-refusals'
import { readInboxBankMatch, type BankMatch } from '@/lib/documents/inbox-bank-match'
import { resolveInboxBookedState } from '@/lib/documents/inbox-item-actions'
import { loadAffarContext } from '../affar-context-load'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const TX = '22222222-2222-4222-8222-222222222222'
const ITEM = '33333333-3333-4333-8333-333333333333'
const DOC = '44444444-4444-4444-8444-444444444444'
const YEAR_ID = '55555555-5555-4555-8555-555555555555'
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
    description: 'CLAS OHLSON',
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

const BANK_MATCH: BankMatch = {
  transaction_id: TX,
  date: '2026-11-03',
  amount: -1250,
  currency: 'SEK',
  counterparty: 'Clas Ohlson',
  basis: 'rule_amount_date',
  evidence_level: 'trolig',
}

const YEAR = { id: YEAR_ID, name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }

/** An earlier booking of the counterparty: 5410 against the bank, no moms. */
const EARLIER = {
  transaction_id: 'earlier-row',
  date: '2026-10-01',
  amount: -499,
  journal_entry_id: 'earlier-entry',
  settlement_ledger: '1930',
  lines: [
    { account: '5410', debit: 499, credit: 0 },
    { account: '1930', debit: 0, credit: 499 },
  ],
}

const has = (calls: { method: string; args: unknown[] }[], method: string, column: string, value?: unknown) =>
  calls.some((c) => c.method === method && c.args[0] === column && (value === undefined || c.args[1] === value))

type Answer = TableMockResult | TableMockResolver

/** Every table the loader reads, each chain recorded, so a test can check the company filter on all of them. */
function db(overrides: Record<string, Answer> = {}) {
  const chains: Array<{ table: string; calls: { method: string; args: unknown[] }[] }> = []
  const answers: Record<string, Answer> = {
    invoice_inbox_items: (calls) => {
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
      return { data: { names: Object.fromEntries(names.map((n) => [n, 'clas ohlson'])), bookings: { 'clas ohlson': [EARLIER] } } }
    },
    supplier_invoices: { data: null },
    invoices: { data: null },
    journal_entries: { data: [] },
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
  vi.mocked(readInboxPairings).mockResolvedValue(new Map())
  vi.mocked(readRecentRefusals).mockResolvedValue([])
  vi.mocked(readInboxBankMatch).mockResolvedValue(BANK_MATCH)
  vi.mocked(resolveInboxBookedState).mockImplementation(async (_s, _c, rows) => new Map(rows.map((r) => [r.id, { journalEntryId: null, underlag: null }])))
})

describe('loadAffarContext', () => {
  it("answers null for an id that is not one of the company's records", async () => {
    const { client, tables } = db({ invoice_inbox_items: { data: null } })
    vi.mocked(readTransactionWithVouchers).mockResolvedValue(null)

    expect(await loadAffarContext(client, COMPANY, { transactionId: TX }, { today: TODAY, log })).toBeNull()
    expect(readTransactionWithVouchers).toHaveBeenCalledWith(client, COMPANY, TX)
    expect(await loadAffarContext(client, COMPANY, { inboxItemId: ITEM }, { today: TODAY, log })).toBeNull()

    const before = tables().length
    expect(await loadAffarContext(client, COMPANY, { inboxItemId: 'not-a-uuid' }, { today: TODAY, log })).toBeNull()
    expect(tables().length).toBe(before)
  })

  it('reads a bank row with the receipt that looks paid by it, every read filtered by the company', async () => {
    const { client, chains, tables, findCall } = db()

    const ctx = await loadAffarContext(client, COMPANY, { transactionId: TX }, { today: TODAY, log })

    expect(ctx).not.toBeNull()
    expect(ctx!.transaction_id).toBe(TX)
    expect(ctx!.counterparty).toBe('Clas Ohlson')
    expect(ctx!.date).toBe('2026-11-03')
    expect(ctx!.evidence).toMatchObject({
      status: 'ok',
      bank_row: { transaction_id: TX, amount: -1250, bank_text: 'KORTKÖP CLAS OHLSON' },
      documents: [
        {
          document_id: DOC,
          inbox_item_id: ITEM,
          role: 'proposed',
          kind: 'receipt',
          file_name: 'kvitto.pdf',
          seller: { name: 'Clas Ohlson AB', country: 'SE', region: 'se' },
          total: 1250,
          vat_rates: [{ rate: 25, base: 1000, amount: 250 }],
          lines: ['USB-kabel'],
          bank_match: BANK_MATCH,
          source: { door: 'upload', mail: null },
        },
      ],
    })
    expect(ctx!.company).toMatchObject({
      status: 'ok',
      entity_type: 'aktiebolag',
      legal_form: 'Aktiebolag',
      vat_registered: true,
      moms_period: 'quarterly',
      accounting_method: 'accrual',
      accounting_framework: 'K2',
      fiscal_year: { fiscal_period_id: YEAR_ID, status: 'open', holds_date: true },
    })
    expect(ctx!.how_you_book).toMatchObject({
      status: 'ok',
      as_last_time: { account: '5410', vat_treatment: 'exempt', seen_count: 1 },
      earlier: [{ transaction_id: 'earlier-row', account: '5410', vat_treatment: 'exempt' }],
      saved_account: null,
      facts: [{ fact_id: 'fact-clas' }],
    })
    expect(ctx!.why).toEqual({ status: 'ok', questions: [] })
    expect(ctx!.state).toMatchObject({
      status: 'ok',
      booked: false,
      period: { status: 'open' },
      inkorg: { inbox_item_id: ITEM, question: 'already_paid', actions: ['accept_bank_match', 'match_purchase', 'expense'] },
      to_book: { transaction_id: TX, underlag: 'found', suggestion: null, door: 'screen' },
    })
    expect(ctx!.missing).toEqual(['approval'])
    expect(ctx!.next_step).toEqual({ kind: 'bank_row', transaction_id: TX, door: 'screen', suggestion: null })
    expect(ctx).not.toHaveProperty('refusals')

    // Every read names the company: by company_id, the precedent call by its argument.
    expect(chains.length).toBeGreaterThan(0)
    for (const chain of chains.filter((c) => !c.table.startsWith('rpc:'))) {
      expect(has(chain.calls, 'eq', 'company_id', COMPANY), `${chain.table} without the company filter`).toBe(true)
    }
    expect(findCall('rpc:booking_precedents', 'rpc')?.[0]).toMatchObject({ p_company_id: COMPANY })
    // Every table read is one the test answers (and so checked above), and nothing is written.
    const answered = new Set(chains.map((c) => c.table))
    expect([...new Set(tables())].filter((table) => !answered.has(table))).toEqual([])
    for (const chain of chains) {
      expect(chain.calls.some((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toBe(false)
    }
    // The proposal is read as stored, never computed again.
    expect(readInboxBankMatch).toHaveBeenCalledWith(client, COMPANY, expect.objectContaining({ id: ITEM }))
  })

  it('gives a section that cannot be read as unavailable and keeps the rest', async () => {
    const { client } = db({
      'rpc:booking_precedents': { error: { message: 'statement timeout' } },
      document_attachments: { error: { message: 'connection reset' } },
    })

    const ctx = await loadAffarContext(client, COMPANY, { transactionId: TX }, { today: TODAY, log })

    expect(ctx!.how_you_book).toEqual({ status: 'unavailable' })
    expect(ctx!.evidence).toEqual({ status: 'unavailable' })
    expect(ctx!.company).toMatchObject({ status: 'ok', legal_form: 'Aktiebolag' })
    // Without the documents Att bokföra's row is not judged, and no document is called missing.
    expect(ctx!.state).toMatchObject({ status: 'ok', to_book: null })
    expect(ctx!.missing).not.toContain('document')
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
    })

    const ctx = await loadAffarContext(client, COMPANY, { inboxItemId: ITEM }, { today: TODAY, log })

    expect(readTransactionWithVouchers).not.toHaveBeenCalled()
    expect(ctx!.anchor).toEqual({ inbox_item_id: ITEM })
    expect(ctx!.transaction_id).toBeNull()
    expect(ctx!.date).toBe('2026-11-20')
    expect(ctx!.counterparty).toBe('Clas Ohlson AB')
    expect(ctx!.evidence).toMatchObject({
      status: 'ok',
      bank_row: null,
      documents: [
        {
          role: 'anchor',
          kind: 'supplier_invoice',
          due_date: '2026-12-20',
          invoice_number: 'F-4711',
          ocr: '123456789',
          source: { door: 'intake_email', mail: { sender: 'faktura@clasohlson.se', subject: 'Faktura F-4711', received_at: '2026-11-20T08:00:00Z' } },
        },
      ],
    })
    expect(ctx!.state).toMatchObject({ status: 'ok', booked: false, inkorg: { question: 'invoice_paid' }, to_book: null })
    expect(ctx!.missing).toEqual(['payment'])
    expect(ctx!.next_step).toEqual({
      kind: 'inkorg',
      inbox_item_id: ITEM,
      question: 'invoice_paid',
      action: 'register_invoice',
      other_actions: ['pay_in_bank', 'match_purchase'],
    })
  })

  it('reads the refusals that name the counterparty only when the caller may', async () => {
    const refusal = (title: string, reason: string): RecentRefusal => ({
      operation_type: 'categorize_transaction',
      title,
      category: 'wrong_category',
      reason,
      written_by: 'person',
      refused_on: '2026-11-20',
    })
    vi.mocked(readRecentRefusals).mockResolvedValue([refusal('Bokför Clas Ohlson på 5410', 'Fel konto'), refusal('Bokför Telia', 'Dubblett')])

    const without = await loadAffarContext(db().client, COMPANY, { transactionId: TX }, { today: TODAY, log })
    expect(without).not.toHaveProperty('refusals')
    expect(readRecentRefusals).not.toHaveBeenCalled()

    const withScope = await loadAffarContext(db().client, COMPANY, { transactionId: TX }, { today: TODAY, log, includeRefusals: true })
    expect(withScope!.refusals).toEqual({ status: 'ok', items: [refusal('Bokför Clas Ohlson på 5410', 'Fel konto')] })
    expect(readRecentRefusals).toHaveBeenCalledWith(expect.anything(), COMPANY, TODAY)
  })
})
