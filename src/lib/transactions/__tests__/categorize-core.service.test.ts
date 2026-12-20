/**
 * categorizeTransaction: the rules every categorize door now shares.
 *
 * Each door used to decide these on its own: whether a dry run runs the
 * guards, what a row a verifikat already books gets, whether a stale pointer
 * at a reversed verifikat blocks a new booking, how the inbox item a booking
 * started from is completed, and whether a reverse-charge booking may land on
 * an invoice where the seller charged moms.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeCategorizationTemplate, type TableMockResolver } from '@/tests/helpers'

const { createTxJE, propagate, saveRule, intercept, lock, covered, linkOther } = vi.hoisted(() => ({
  createTxJE: vi.fn(),
  propagate: vi.fn(),
  saveRule: vi.fn(),
  intercept: vi.fn(),
  lock: vi.fn(),
  covered: vi.fn(),
  linkOther: vi.fn(),
}))

vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({ linkOtherAccountRows: linkOther }))

vi.mock('@/lib/bookkeeping/ledger-coverage', () => ({ ledgerCoverage: covered }))

vi.mock('@/lib/bookkeeping/transaction-entries', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/transaction-entries')>()),
  createTransactionJournalEntry: createTxJE,
}))
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/suggestion-log/record', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async (_s: unknown, companyId: string) => ({ companyId, byTransaction: new Map() })),
  recordDecisions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: lock }))
vi.mock('@/lib/transactions/inbox-underlag', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/inbox-underlag')>()),
  propagateUnderlagForBookedTransaction: propagate,
}))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  upsertCounterpartyTemplate: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/bookkeeping/mapping-engine', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/mapping-engine')>()),
  saveUserMappingRule: saveRule,
}))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  reverseOrphanedJournalEntry: vi.fn().mockResolvedValue('reversed'),
}))
vi.mock('@/lib/invoices/invoice-match-suggestion', () => ({
  findInvoiceMatchSuggestion: intercept,
}))

import { categorizeTransaction, type CategorizeOptions } from '../categorize-core'
import { upsertCounterpartyTemplate } from '@/lib/bookkeeping/counterparty-templates'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'
import { recordDecisions, snapshotSuggestions } from '@/lib/suggestion-log/record'

const COMPANY_ID = 'company-1'
const TX_ID = 'tx-1'

const row = (over: Record<string, unknown> = {}) => ({
  id: TX_ID,
  company_id: COMPANY_ID,
  date: '2026-05-12',
  amount: -1250,
  currency: 'SEK',
  amount_sek: -1250,
  exchange_rate: 1,
  description: 'KONTORSBOLAGET',
  merchant_name: 'Kontorsbolaget',
  cash_account_id: null,
  document_id: null,
  journal_entry_id: null,
  transaction_voucher_links: [],
  ...over,
})

function ledger(tables: Parameters<typeof createTableMockSupabase>[0] = {}) {
  return createTableMockSupabase({
    transactions: [{ data: row(), error: null }, { data: [row({ journal_entry_id: 'je-1' })], error: null }],
    company_settings: { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1, vat_registered: true }, error: null },
    cash_accounts: { data: [], error: null },
    fiscal_periods: { data: [{ id: 'fp-1' }], error: null },
    ...tables,
  })
}

const business = { is_business: true, category: 'expense_office' } as const
const live: CategorizeOptions = { onBooked: 'update_flags' }

beforeEach(() => {
  vi.clearAllMocks()
  createTxJE.mockResolvedValue({ id: 'je-1', lines: [] })
  propagate.mockResolvedValue(undefined)
  linkOther.mockResolvedValue({ linked: 0, suggested: 0 })
  saveRule.mockResolvedValue(undefined)
  intercept.mockResolvedValue(null)
  lock.mockResolvedValue({ locked: false })
  covered.mockResolvedValue(null)
})

describe('categorizeTransaction: dry run', () => {
  it('answers with the lines the booking posts and writes nothing', async () => {
    const { supabase, payloads } = ledger()

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      ...live,
      dryRun: true,
    })

    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview.would_create_journal_entry).toBe(true)
    const lines = outcome.preview.lines
    const debit = lines.reduce((sum, l) => sum + l.debit_amount, 0)
    const credit = lines.reduce((sum, l) => sum + l.credit_amount, 0)
    expect(Math.round(debit * 100)).toBe(Math.round(credit * 100))
    expect(lines).toContainEqual(expect.objectContaining({ account_number: '1930', credit_amount: 1250 }))
    expect(createTxJE).not.toHaveBeenCalled()
    expect(payloads('transactions', 'update')).toEqual([])
    expect(payloads('fiscal_periods', 'upsert')).toEqual([])
  })

  // Leasing or hiring a personbil: half the moms is ingående moms, the rest a
  // cost (ML 2023:200 13 kap. 22 §), also when the underlag's moms replaces
  // the rate's.
  it.each([
    ['the rate\'s moms', {}, 125, 1125],
    ['the underlag\'s moms', { vat_amount: 240 }, 120, 1130],
  ])('books half of %s on a Billeasing row and the rest on 5615', async (_case, extra, inputVat, cost) => {
    const { supabase } = ledger()

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, {
      is_business: true,
      template_id: 'vehicle_leasing',
      ...extra,
    }, { ...live, dryRun: true })

    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    const lines = outcome.preview.lines
    expect(lines).toContainEqual(expect.objectContaining({ account_number: '2641', debit_amount: inputVat }))
    expect(lines).toContainEqual(expect.objectContaining({ account_number: '5615', debit_amount: cost }))
    expect(lines).toContainEqual(expect.objectContaining({ account_number: '1930', credit_amount: 1250 }))
  })

  // crm#1962: the preview shows the document the row holds; it says whether
  // that document's total is the row's sum.
  it.each([
    ['the row\'s own sum', { totals: { total: 1250 }, invoice: { currency: 'SEK' } }, true],
    ['another sum in the same currency', { totals: { total: 1280 }, invoice: { currency: 'SEK' } }, false],
    ['no currency read, taken as kronor', { totals: { total: 1250 } }, true],
    ['another currency', { totals: { total: 110 }, invoice: { currency: 'EUR' } }, null],
    ['no total', { totals: {}, invoice: { currency: 'SEK' } }, null],
  ])('says whether the row\'s underlag shows %s', async (_case, extracted, matches) => {
    const { supabase } = ledger({
      transactions: { data: row({ document_id: 'doc-1' }), error: null },
      document_attachments: { data: { id: 'doc-1', extracted_data: extracted }, error: null },
    })

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      ...live,
      dryRun: true,
    })

    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview.underlag).toMatchObject({ document_id: 'doc-1', matches_row_amount: matches })
  })

  // An agent's categorize with document_id: the approval pins that document
  // before it books, so the preview reads it as the row's underlag.
  it('reads the document the approval pins first as the row\'s underlag', async () => {
    const { supabase, findCall } = ledger({
      transactions: { data: row({ document_id: null }), error: null },
      document_attachments: { data: { id: 'doc-2', extracted_data: { totals: { total: 1250 }, invoice: { currency: 'SEK' } } }, error: null },
    })

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      ...live,
      dryRun: true,
      pinDocumentId: 'doc-2',
    })

    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview.underlag).toMatchObject({ document_id: 'doc-2', total: 1250, matches_row_amount: true })
    expect(findCall('document_attachments', 'eq')).toEqual(['id', 'doc-2'])
  })

  it('refuses a Stripe feed row on a day the ledger already covers, in the dry run too, naming the day and what holds it', async () => {
    covered.mockResolvedValue({ through: '2026-05-12', source: 'migrated_ledger' })
    const stripeRow = row({ import_source: 'stripe' })
    const { supabase, payloads } = ledger({
      transactions: [{ data: stripeRow, error: null }, { data: [{ ...stripeRow, journal_entry_id: 'je-1' }], error: null }],
    })

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      ...live,
      dryRun: true,
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'TX_CATEGORIZE_LEDGER_DAY_COVERED',
      details: { covered_through: '2026-05-12', settlement_account: '1930', covered_by: 'migrated_ledger' },
    })
    // The day and its source reach the person and the agent (crm#1901).
    if (outcome.ok) throw new Error('expected a refusal')
    expect(outcome.message?.sv).toContain('Bokföringen du importerade från ditt förra program når till och med 2026-05-12')
    expect(outcome.message?.sv).toContain('Det gäller den här raden.')
    expect(outcome.message?.en).toContain('reaches 2026-05-12 (its last imported verifikat, on any account)')
    expect(covered).toHaveBeenCalledWith(supabase, COMPANY_ID, ['1930'], '2026-05-12')
    expect(createTxJE).not.toHaveBeenCalled()
    expect(payloads('transactions', 'update')).toEqual([])
  })

  it('never reads coverage for a bank row: a manual verifikat on 1930 says nothing about which days are booked', async () => {
    covered.mockResolvedValue({ through: '2026-12-31', source: 'manual_voucher' })
    const { supabase } = ledger()

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      ...live,
      dryRun: true,
    })

    expect(outcome.ok).toBe(true)
    expect(covered).not.toHaveBeenCalled()
  })

  it('runs the period lock and the invoice-match intercept like the booking', async () => {
    lock.mockResolvedValue({ locked: true, reason: 'period_locked_at_set', fiscal_period_id: 'fp-1' })

    const locked = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      ...live,
      dryRun: true,
    })
    expect(locked).toMatchObject({ ok: false, code: 'PERIOD_LOCKED', details: { reason: 'period_locked_at_set' } })

    lock.mockResolvedValue({ locked: false })
    intercept.mockResolvedValue({ code: 'TX_CATEGORIZE_SUGGEST_SI_MATCH', details: { candidates: [] } })
    const matched = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      ...live,
      dryRun: true,
    })
    expect(matched).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_SUGGEST_SI_MATCH' })
  })

  it('creates no year for a booking the lock refuses', async () => {
    lock.mockResolvedValue({ locked: true, reason: 'company_lock_date_covers' })
    const { supabase, payloads } = ledger({ fiscal_periods: { data: [], error: null } })

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(outcome).toMatchObject({ ok: false, code: 'PERIOD_LOCKED', details: { reason: 'company_lock_date_covers' } })
    expect(payloads('fiscal_periods', 'insert')).toEqual([])
  })

  it('hands the invoice-match intercept the row, the mapping\'s accounts and the override, and refuses with its code and details', async () => {
    const candidates = [{ supplier_invoice_id: 'si-1' }]
    intercept.mockResolvedValue({ code: 'TX_CATEGORIZE_SUGGEST_SI_MATCH', details: { candidates } })
    const { supabase } = ledger()

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...business, confirm_no_match: false }, {
      ...live,
      dryRun: true,
    })

    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_SUGGEST_SI_MATCH', details: { candidates } })
    expect(intercept).toHaveBeenCalledTimes(1)
    const [client, companyId, input, log] = intercept.mock.calls[0]!
    expect(client).toBe(supabase)
    expect(companyId).toBe(COMPANY_ID)
    expect(input).toEqual({
      transaction: expect.objectContaining({ id: TX_ID, amount: -1250, merchant_name: 'Kontorsbolaget' }),
      debitAccount: '6110',
      creditAccount: '1930',
      isBusiness: true,
      confirmNoMatch: false,
    })
    expect(typeof (log as { warn?: unknown }).warn).toBe('function')
  })

  it('leaves the invoice-match intercept to the doors that keep it', async () => {
    intercept.mockResolvedValue({ code: 'TX_CATEGORIZE_SUGGEST_SI_MATCH', details: { candidates: [] } })

    const outcome = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      onBooked: 'refuse',
      dryRun: true,
      invoiceMatchIntercept: false,
    })

    expect(outcome.ok).toBe(true)
    expect(intercept).not.toHaveBeenCalled()
  })
})

describe('categorizeTransaction: a row a verifikat already books', () => {
  const booked = () =>
    ledger({
      transactions: { data: row({ journal_entry_id: 'je-old' }), error: null },
      journal_entries: { data: [{ id: 'je-old', status: 'posted' }], error: null },
    })

  it('updates the flags only on the dashboard and v1 doors', async () => {
    const { supabase, payloads } = booked()

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: false,
      booked: { journal_entry_created: false, journal_entry_id: 'je-old', already_had_journal_entry: true },
    })
    expect(payloads('transactions', 'update')).toEqual([
      { is_business: true, category: 'expense_office', is_ignored: false },
    ])
    expect(createTxJE).not.toHaveBeenCalled()
  })

  it('refuses on the approval doors, which must not report a booking that did not happen', async () => {
    const { supabase, payloads } = booked()

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, {
      onBooked: 'refuse',
    })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'TRANSACTION_ALREADY_CATEGORIZED',
      details: { journal_entry_id: 'je-old', via: 'pointer' },
    })
    expect(payloads('transactions', 'update')).toEqual([])
  })

  it('books a row whose pointer names a reversed verifikat, compare-and-set on that pointer', async () => {
    const { supabase, findCalls } = ledger({
      transactions: [
        { data: row({ journal_entry_id: 'je-reversed' }), error: null },
        { data: [row({ journal_entry_id: 'je-1' })], error: null },
      ],
      journal_entries: { data: [{ id: 'je-reversed', status: 'reversed' }], error: null },
    })

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(outcome).toMatchObject({ ok: true, booked: { journal_entry_created: true, journal_entry_id: 'je-1' } })
    expect(findCalls('transactions', 'eq')).toContainEqual(['journal_entry_id', 'je-reversed'])
  })
})

describe('categorizeTransaction: after the booking', () => {
  it('matches the inbox item the booking started from, then propagates its underlag', async () => {
    const { supabase, findCalls, payloads } = ledger()

    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...business, inbox_item_id: 'inbox-1' },
      live,
    )

    expect(outcome.ok).toBe(true)
    expect(payloads('invoice_inbox_items', 'update')).toEqual([{ matched_transaction_id: TX_ID }])
    // Only an item nothing has consumed yet joins the row.
    expect(findCalls('invoice_inbox_items', 'is')).toEqual([
      ['created_journal_entry_id', null],
      ['created_supplier_invoice_id', null],
    ])
    expect(propagate).toHaveBeenCalledWith(supabase, COMPANY_ID, TX_ID, 'je-1')
  })

  it("asks the bank matcher about the verifikat's other bank-fed accounts, the row's own left out", async () => {
    const { supabase } = ledger()

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(outcome.ok).toBe(true)
    expect(linkOther).toHaveBeenCalledTimes(1)
    expect(linkOther).toHaveBeenCalledWith(
      supabase, COMPANY_ID, 'user-1', expect.objectContaining({ journalEntryId: 'je-1', lines: [] }), ['1930'], expect.anything(),
    )
  })

  it('asks nothing for a booking that lost its write', async () => {
    const { supabase } = ledger({ transactions: [{ data: row(), error: null }, { data: [], error: null }] })

    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_RACE' })
    expect(linkOther).not.toHaveBeenCalled()
  })

  it('learns the merchant rule only from a booking that won its write', async () => {
    const won = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)
    expect(won.ok).toBe(true)
    expect(saveRule).toHaveBeenCalledTimes(1)

    vi.clearAllMocks()
    createTxJE.mockResolvedValue({ id: 'je-1', lines: [] })
    const { supabase } = ledger({ transactions: [{ data: row(), error: null }, { data: [], error: null }] })
    const lost = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)
    expect(lost).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_RACE' })
    expect(saveRule).not.toHaveBeenCalled()
  })

  it('names the counterpart template the row was booked on to the learner (accounted#36)', async () => {
    const template = makeCategorizationTemplate({
      id: 'tmpl-1',
      company_id: COMPANY_ID,
      debit_account: '5410',
      credit_account: '1930',
      vat_treatment: null,
      vat_account: null,
    })
    const { supabase } = ledger({ categorization_templates: { data: template, error: null } })

    const booked = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { is_business: true, counterparty_template_id: 'tmpl-1' },
      live,
    )

    expect(booked.ok).toBe(true)
    expect(upsertCounterpartyTemplate).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      expect.objectContaining({ id: TX_ID }),
      expect.objectContaining({ debit_account: '5410' }),
      'user_approved',
      // The company's registration rides along: a booking without moms
      // corrects a rated template only for a VAT-registered company.
      { bookedOnTemplateId: 'tmpl-1', vatRegistered: true },
    )
  })

  it('refuses to book a template whose moms is unknown as the template: its replay has no moms line for it', async () => {
    const template = makeCategorizationTemplate({
      id: 'tmpl-1',
      company_id: COMPANY_ID,
      debit_account: '5410',
      credit_account: '1930',
      vat_treatment: 'unknown',
      vat_account: '2641',
    })
    const { supabase } = ledger({ categorization_templates: { data: template, error: null } })

    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { is_business: true, counterparty_template_id: 'tmpl-1' },
      live,
    )

    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_TEMPLATE_VAT_UNKNOWN' })
    expect(createTxJE).not.toHaveBeenCalled()
  })

  it('names no template to the learner for a category booking', async () => {
    const booked = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(booked.ok).toBe(true)
    expect(vi.mocked(upsertCounterpartyTemplate).mock.calls[0]?.[5]).toEqual({ bookedOnTemplateId: undefined, vatRegistered: true })
  })
})

describe('categorizeTransaction: refusals every door shares', () => {
  it('refuses reverse charge when the pinned underlag shows the seller charged moms', async () => {
    const { supabase } = ledger({
      transactions: { data: row({ document_id: 'doc-1' }), error: null },
      document_attachments: {
        data: { id: 'doc-1', extracted_data: { totals: { total: 1250, vatAmount: 250 }, invoice: { currency: 'EUR' } } },
        error: null,
      },
    })

    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...business, vat_treatment: 'reverse_charge' },
      { onBooked: 'refuse' },
    )

    expect(outcome).toMatchObject({
      ok: false,
      code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT',
      details: { document_id: 'doc-1', seller_vat_amount: 250 },
    })
    expect(createTxJE).not.toHaveBeenCalled()
  })

  // crm#1765: foreign VAT the seller charged in error. The law is cited on
  // FOREIGN_SELLER_VAT_FLAG in lib/vat/reverse-charge-box.ts.
  describe('reverse charge on an underlag that shows the seller\'s VAT', () => {
    // Paid 1 250: a price of 1 033.06 and 216.94 Dutch VAT (21 %).
    const withUnderlag = (extracted: Record<string, unknown>) =>
      ledger({
        transactions: { data: row({ document_id: 'doc-1' }), error: null },
        document_attachments: { data: { id: 'doc-1', extracted_data: extracted }, error: null },
      })
    const dutch = { supplier: { vatNumber: 'NL123456789B01' }, totals: { total: 1250, vatAmount: 216.94 }, invoice: { currency: 'SEK' } }
    const software = { is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge' } as const
    const dry: CategorizeOptions = { onBooked: 'refuse', dryRun: true }

    it('names the flag and what it states when it refuses', async () => {
      const outcome = await categorizeTransaction(withUnderlag(dutch).supabase as never, 'user-1', COMPANY_ID, TX_ID, software, dry)

      expect(outcome).toMatchObject({
        ok: false,
        code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT',
        details: { reason: 'not_confirmed', confirm_with: 'confirm_foreign_seller_vat' },
      })
      if (!outcome.ok) {
        expect(outcome.message?.sv).toMatch(/confirm_foreign_seller_vat=true/)
        expect(outcome.message?.sv).toMatch(/hela det betalda beloppet/)
        expect(outcome.message?.en).toMatch(/confirm_foreign_seller_vat=true/)
      }
    })

    it.each([
      ['eu_services', '4535'],
      ['non_eu_services', '4531'],
      ['eu_goods', '4515'],
    ] as const)('with the flag, %s books the whole amount paid as cost and basis on %s', async (kind, basisAccount) => {
      const outcome = await categorizeTransaction(
        withUnderlag(dutch).supabase as never,
        'user-1',
        COMPANY_ID,
        TX_ID,
        { ...software, reverse_charge_kind: kind, confirm_foreign_seller_vat: true },
        dry,
      )

      expect(outcome.ok && outcome.dryRun).toBe(true)
      if (!outcome.ok || !outcome.dryRun) return
      const lines = outcome.preview.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
      expect(lines).toHaveLength(6)
      expect(lines).toEqual(expect.arrayContaining([
        // The cost is everything the seller was paid, the foreign VAT included.
        ['5420', 1250, 0],
        ['1930', 0, 1250],
        // Fiktiv moms on the same basis: 25 % of 1 250.
        ['2645', 312.5, 0],
        ['2614', 0, 312.5],
        [basisAccount, 1250, 0],
        ['4598', 0, 1250],
      ]))
      // The seller's VAT is never debiterad ingående moms.
      expect(lines.map(([account]) => account)).not.toContain('2641')
      const debit = outcome.preview.lines.reduce((sum, l) => sum + l.debit_amount, 0)
      const credit = outcome.preview.lines.reduce((sum, l) => sum + l.credit_amount, 0)
      expect(Math.round(debit * 100)).toBe(Math.round(credit * 100))
      expect(outcome.preview.underlag?.foreign_seller_vat).toEqual({ could_be_swedish_vat: false })
    })

    it('says when the charge is 25 % of the price and the document cannot tell whose VAT it is', async () => {
      const outcome = await categorizeTransaction(
        withUnderlag({ supplier: { address: '1 Main St, Austin, Texas 78701, United States' }, totals: { total: 1250, vatAmount: 250 } }).supabase as never,
        'user-1',
        COMPANY_ID,
        TX_ID,
        { ...software, reverse_charge_kind: 'non_eu_services', confirm_foreign_seller_vat: true },
        dry,
      )
      expect(outcome.ok && outcome.dryRun && outcome.preview.underlag?.foreign_seller_vat).toEqual({ could_be_swedish_vat: true })
    })

    it('refuses a Swedish seller\'s VAT whatever the caller states', async () => {
      const outcome = await categorizeTransaction(
        withUnderlag({ supplier: { vatNumber: 'SE556677889901' }, totals: { total: 1250, vatAmount: 250 } }).supabase as never,
        'user-1',
        COMPANY_ID,
        TX_ID,
        { ...software, reverse_charge_kind: 'eu_services', confirm_foreign_seller_vat: true },
        dry,
      )

      expect(outcome).toMatchObject({
        ok: false,
        code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT',
        details: { reason: 'seller_vat_swedish' },
      })
      if (!outcome.ok) {
        expect(outcome.details).not.toHaveProperty('confirm_with')
        expect(outcome.message?.sv).toMatch(/svensk moms/)
      }
    })

    // A Swedish VAT number beside an address abroad: the seller may not be
    // established in Sweden for the sale (ML 2023:200 16 kap. 4 §).
    const swedishNumberAbroad = {
      supplier: { vatNumber: 'SE502012345601', address: '1 Example Road\nSingapore 123456\nSingapore' },
      totals: { total: 1250, vatAmount: 250 },
    }

    it('asks about a Swedish VAT number beside an address abroad, naming the country, instead of refusing it as Swedish', async () => {
      const outcome = await categorizeTransaction(withUnderlag(swedishNumberAbroad).supabase as never, 'user-1', COMPANY_ID, TX_ID, software, dry)

      expect(outcome).toMatchObject({
        ok: false,
        code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT',
        details: { reason: 'not_confirmed', confirm_with: 'confirm_foreign_seller_vat', address_country: 'SG' },
      })
      if (!outcome.ok) {
        expect(outcome.message?.sv).toMatch(/svenskt momsnummer men adressen på underlaget är i Singapore/)
        expect(outcome.message?.en).toMatch(/not established in Sweden/)
      }
    })

    it('with the flag, books it as reverse charge in the address\'s box, the charge never deducted, and tells the approver', async () => {
      const outcome = await categorizeTransaction(
        withUnderlag(swedishNumberAbroad).supabase as never,
        'user-1',
        COMPANY_ID,
        TX_ID,
        { ...software, confirm_foreign_seller_vat: true },
        { ...dry, reverseChargeBoxParam: 'reverse_charge_kind' },
      )

      expect(outcome.ok && outcome.dryRun).toBe(true)
      if (!outcome.ok || !outcome.dryRun) return
      const lines = outcome.preview.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
      expect(lines).toEqual(expect.arrayContaining([
        ['5420', 1250, 0],
        ['2645', 312.5, 0],
        ['2614', 0, 312.5],
        // Singapore is outside the EU: ruta 22.
        ['4531', 1250, 0],
        ['4598', 0, 1250],
      ]))
      expect(lines.map(([account]) => account)).not.toContain('2641')
      expect(outcome.preview.underlag?.foreign_seller_vat).toEqual({ could_be_swedish_vat: false, address_country: 'SG' })
    })

    it('never takes the seller\'s VAT as a deduction: vat_amount stays refused with reverse charge', async () => {
      const outcome = await categorizeTransaction(
        withUnderlag(dutch).supabase as never,
        'user-1',
        COMPANY_ID,
        TX_ID,
        { ...software, reverse_charge_kind: 'eu_services', confirm_foreign_seller_vat: true, vat_amount: 216.94 },
        dry,
      )
      expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_INVALID_VAT_AMOUNT' })
    })

    it('books it live and records the statement as a warned check', async () => {
      const outcome = await categorizeTransaction(
        withUnderlag(dutch).supabase as never,
        'user-1',
        COMPANY_ID,
        TX_ID,
        { ...software, reverse_charge_kind: 'eu_services', confirm_foreign_seller_vat: true },
        { onBooked: 'refuse' },
      )

      expect(outcome.ok).toBe(true)
      expect(createTxJE).toHaveBeenCalledTimes(1)
      const checks = vi.mocked(recordDecisions).mock.calls[0]?.[2][0]?.checks
      expect(checks).toContainEqual({ id: 'reverse_charge_seller_vat', result: 'warn', detail: 'confirm_foreign_seller_vat' })
    })

    // A template books its own moms: a reverse charge stated beside one at a
    // rate would deduct the seller's VAT the flag says is foreign.
    describe('with a template that books its own moms', () => {
      const atRate = makeCategorizationTemplate({
        id: 'tmpl-1',
        company_id: COMPANY_ID,
        debit_account: '5420',
        credit_account: '1930',
        vat_treatment: 'standard_25',
        vat_account: '2641',
      })
      const withTemplate = (extracted: Record<string, unknown> = dutch) =>
        ledger({
          transactions: { data: row({ document_id: 'doc-1' }), error: null },
          document_attachments: { data: { id: 'doc-1', extracted_data: extracted }, error: null },
          categorization_templates: { data: atRate, error: null },
        })
      const stated = { is_business: true, vat_treatment: 'reverse_charge', confirm_foreign_seller_vat: true } as const

      it.each([
        ['a catalog template at 25 %', { template_id: 'it_saas_subscription' }],
        ['a counterpart template at 25 %', { counterparty_template_id: 'tmpl-1' }],
      ])('refuses %s, in the preview and the booking', async (_case, by) => {
        for (const options of [dry, { onBooked: 'refuse' } as const]) {
          const outcome = await categorizeTransaction(
            withTemplate().supabase as never,
            'user-1',
            COMPANY_ID,
            TX_ID,
            { ...stated, ...by },
            options,
          )
          expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'vat_treatment', ...by } })
          if (!outcome.ok) expect(outcome.message?.sv).toMatch(/omvänd skattskyldighet/)
        }
        expect(createTxJE).not.toHaveBeenCalled()
      })

      // A pattern replays its lines, not its field: 25 % moms in it is
      // deducted however the field or a basis pair beside it reads.
      it.each([
        [
          'a learned pattern without a basis pair or moms',
          {
            vat_treatment: null,
            vat_account: null,
            line_pattern: [
              { account: '5420', type: 'business', side: 'debit', ratio: 0.6 },
              { account: '6540', type: 'business', side: 'debit', ratio: 0.4 },
            ],
          },
        ],
        [
          'a learned pattern without a basis pair or moms whose field says reverse charge',
          {
            vat_treatment: 'reverse_charge',
            vat_account: '2645',
            line_pattern: [
              { account: '5420', type: 'business', side: 'debit', ratio: 0.8 },
              { account: '6540', type: 'business', side: 'debit', ratio: 0.2 },
            ],
          },
        ],
        ['a learned pair without moms', { vat_treatment: null, vat_account: null, line_pattern: null }],
        [
          'a learned pattern at 25 % whose field says reverse charge',
          {
            vat_treatment: 'reverse_charge',
            vat_account: null,
            line_pattern: [
              { account: '5420', type: 'business', side: 'debit', ratio: 1 },
              { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
            ],
          },
        ],
        [
          'a learned pattern with a basis pair beside 25 % moms',
          {
            vat_treatment: null,
            vat_account: null,
            line_pattern: [
              { account: '5420', type: 'business', side: 'debit', ratio: 1 },
              { account: '4535', type: 'business', side: 'debit', ratio: 1 },
              { account: '4598', type: 'business', side: 'credit', ratio: 1 },
              { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
            ],
          },
        ],
      ])('refuses %s, in the preview and the booking', async (_case, learned) => {
        const template = makeCategorizationTemplate({
          id: 'tmpl-1',
          company_id: COMPANY_ID,
          debit_account: '5420',
          credit_account: '1930',
          ...learned,
        } as Parameters<typeof makeCategorizationTemplate>[0])
        for (const options of [dry, { onBooked: 'refuse' } as const]) {
          const outcome = await categorizeTransaction(
            ledger({
              transactions: { data: row({ document_id: 'doc-1' }), error: null },
              document_attachments: { data: { id: 'doc-1', extracted_data: dutch }, error: null },
              categorization_templates: { data: template, error: null },
            }).supabase as never,
            'user-1',
            COMPANY_ID,
            TX_ID,
            { ...stated, counterparty_template_id: 'tmpl-1' },
            options,
          )
          expect(outcome).toMatchObject({
            ok: false,
            code: 'VALIDATION_ERROR',
            details: { field: 'vat_treatment', counterparty_template_id: 'tmpl-1' },
          })
        }
        expect(createTxJE).not.toHaveBeenCalled()
      })

      it('refuses it without the flag when the underlag shows no VAT', async () => {
        const outcome = await categorizeTransaction(
          withTemplate({ totals: { total: 1250 } }).supabase as never,
          'user-1',
          COMPANY_ID,
          TX_ID,
          { is_business: true, template_id: 'it_saas_subscription', vat_treatment: 'reverse_charge' },
          dry,
        )
        expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'vat_treatment' } })
      })

      it('books a reverse-charge template as reverse charge, nothing deducted', async () => {
        const outcome = await categorizeTransaction(
          withTemplate().supabase as never,
          'user-1',
          COMPANY_ID,
          TX_ID,
          { ...stated, template_id: 'it_saas_eu' },
          dry,
        )

        expect(outcome).toMatchObject({ ok: true, dryRun: true })
        if (!outcome.ok || !outcome.dryRun) return
        const accounts = outcome.preview.lines.map((l) => l.account_number)
        expect(accounts).toEqual(expect.arrayContaining(['2645', '2614']))
        expect(accounts).not.toContain('2641')
      })

      // A reverse-charge template that rightly books no fiktiv moms: the
      // treatment is compared, not the lines.
      it('books a reverse-charge sale, which carries no moms lines', async () => {
        const { supabase } = ledger({ transactions: { data: row({ amount: 1250, amount_sek: 1250 }), error: null } })
        const outcome = await categorizeTransaction(
          supabase as never,
          'user-1',
          COMPANY_ID,
          TX_ID,
          { is_business: true, template_id: 'revenue_eu_services', vat_treatment: 'reverse_charge' },
          dry,
        )
        expect(outcome).toMatchObject({ ok: true, dryRun: true })
        if (!outcome.ok || !outcome.dryRun) return
        expect(outcome.preview.lines.map((l) => l.account_number)).not.toContain('2611')
      })

      // A learned sale at a rate would charge output VAT on a sale stated as
      // reverse charge. One without moms is refused too, sale or refund, though
      // the category path books the same lines on money in: one rule for
      // every direction, and a refusal books nothing.
      it.each([
        ['a learned sale at 25 %', { vat_treatment: 'standard_25', vat_account: '2611', credit_account: '3308' }],
        ['a learned sale without moms', { vat_treatment: null, vat_account: null, credit_account: '3308' }],
        ['a learned refund of a purchase without moms', { vat_treatment: null, vat_account: null, credit_account: '5420' }],
      ])('refuses %s beside a stated reverse charge on money in', async (_case, learned) => {
        const template = makeCategorizationTemplate({
          id: 'tmpl-1',
          company_id: COMPANY_ID,
          debit_account: '1930',
          line_pattern: null,
          ...learned,
        } as Parameters<typeof makeCategorizationTemplate>[0])
        const outcome = await categorizeTransaction(
          ledger({
            transactions: { data: row({ amount: 1250, amount_sek: 1250 }), error: null },
            categorization_templates: { data: template, error: null },
          }).supabase as never,
          'user-1',
          COMPANY_ID,
          TX_ID,
          { is_business: true, counterparty_template_id: 'tmpl-1', vat_treatment: 'reverse_charge' },
          dry,
        )
        expect(outcome).toMatchObject({
          ok: false,
          code: 'VALIDATION_ERROR',
          details: { field: 'vat_treatment', counterparty_template_id: 'tmpl-1' },
        })
      })

      it.each([
        ['a learned reverse-charge pair', { vat_treatment: 'reverse_charge', vat_account: '2645', line_pattern: null }],
        [
          'a learned pattern with a basis pair',
          {
            vat_treatment: null,
            vat_account: null,
            line_pattern: [
              { account: '5420', type: 'business', side: 'debit', ratio: 1 },
              { account: '4535', type: 'business', side: 'debit', ratio: 1 },
              { account: '4598', type: 'business', side: 'credit', ratio: 1 },
            ],
          },
        ],
      ])('books a counterpart template that is %s', async (_case, learned) => {
        const template = makeCategorizationTemplate({
          id: 'tmpl-1',
          company_id: COMPANY_ID,
          debit_account: '5420',
          credit_account: '1930',
          ...learned,
        } as Parameters<typeof makeCategorizationTemplate>[0])
        const outcome = await categorizeTransaction(
          ledger({
            transactions: { data: row({ document_id: 'doc-1' }), error: null },
            document_attachments: { data: { id: 'doc-1', extracted_data: dutch }, error: null },
            categorization_templates: { data: template, error: null },
          }).supabase as never,
          'user-1',
          COMPANY_ID,
          TX_ID,
          { ...stated, counterparty_template_id: 'tmpl-1' },
          dry,
        )
        expect(outcome).toMatchObject({ ok: true, dryRun: true })
        if (!outcome.ok || !outcome.dryRun) return
        const accounts = outcome.preview.lines.map((l) => l.account_number)
        expect(accounts).toEqual(expect.arrayContaining(['2645', '2614']))
        expect(accounts).not.toContain('2641')
      })

      it('books the template as it is when no treatment is stated', async () => {
        const outcome = await categorizeTransaction(
          withTemplate().supabase as never,
          'user-1',
          COMPANY_ID,
          TX_ID,
          { is_business: true, counterparty_template_id: 'tmpl-1' },
          dry,
        )
        expect(outcome).toMatchObject({ ok: true, dryRun: true })
        if (!outcome.ok || !outcome.dryRun) return
        expect(outcome.preview.lines.map((l) => l.account_number)).toContain('2641')
      })
    })
  })

  it('refuses an account override on a private marking', async () => {
    const outcome = await categorizeTransaction(
      ledger().supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { is_business: false, account_override: '4020' },
      live,
    )

    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'account_override' } })
    expect(createTxJE).not.toHaveBeenCalled()
  })
})

// #94: a reverse charge sent without its box at an agent or API door takes
// the box its underlag's seller and the category give, as the bulk doors do,
// and is refused when they cannot tell it. The dashboard shows the box it
// books and keeps the EU-services default.
describe('categorizeTransaction: the reverse-charge box at an agent or API door', () => {
  const software = { is_business: true, category: 'expense_software', vat_treatment: 'reverse_charge' } as const
  const api: CategorizeOptions = { onBooked: 'refuse', dryRun: true, reverseChargeBoxParam: 'reverse_charge_kind' }
  const accounts = (outcome: Awaited<ReturnType<typeof categorizeTransaction>>) =>
    outcome.ok && outcome.dryRun ? outcome.preview.lines.map((l) => l.account_number) : []
  const withDocument = (supplier: Record<string, unknown>) =>
    ledger({
      transactions: { data: row({ document_id: 'doc-1' }), error: null },
      document_attachments: { data: { id: 'doc-1', extracted_data: { supplier, totals: { total: 1250, vatAmount: 0 } } }, error: null },
    })

  it('dashboard: keeps the EU-services default the review shows', async () => {
    const outcome = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, software, {
      onBooked: 'refuse',
      dryRun: true,
    })
    expect(accounts(outcome)).toContain('4535')
  })

  it('refuses when no underlag names the seller country, naming the door\'s parameter', async () => {
    const outcome = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, software, api)
    expect(outcome).toMatchObject({
      ok: false,
      code: 'TX_CATEGORIZE_REVERSE_CHARGE_BOX_UNKNOWN',
      details: { reason: 'seller_country_unknown', parameter: 'reverse_charge_kind' },
    })
    if (!outcome.ok) expect(outcome.message?.sv).toMatch(/reverse_charge_kind .*"non_eu_services" \(tjänst från ett land utanför EU, ruta 22\)/)
  })

  it('books a US seller on the pinned underlag in ruta 22, not 21', async () => {
    const { supabase } = withDocument({ address: '548 Market St, San Francisco, California 94104, United States' })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, software, api)
    expect(accounts(outcome)).toContain('4531')
    expect(accounts(outcome)).not.toContain('4535')
    expect(outcome.ok && outcome.dryRun && outcome.preview.reverse_charge_kind).toBe('non_eu_services')
  })

  it('reads the inbox item the booking started from when the row has no document', async () => {
    const { supabase } = ledger({
      invoice_inbox_items: { data: { extracted_data: { supplier: { vatNumber: 'IE3668997OH' } }, matched_supplier_id: null }, error: null },
    })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, api)
    expect(accounts(outcome)).toContain('4535')
    expect(outcome.ok && outcome.dryRun && outcome.preview.reverse_charge_kind).toBe('eu_services')
  })

  // A Swedish VAT number beside an address abroad: the flag's statement (a
  // seller not established in Sweden for the sale of a service) boxes a
  // service only, and only on the document whose refusal asked for it.
  const swedishNumberAbroad = { vatNumber: 'SE502012345601', address: '38 Example Avenue, L-1855 Luxembourg' }

  it('leaves goods from a Swedish VAT number with an address abroad for the caller to box, flag or not', async () => {
    const { supabase } = withDocument(swedishNumberAbroad)
    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...software, category: 'expense_equipment', confirm_foreign_seller_vat: true },
      api,
    )
    expect(outcome).toMatchObject({
      ok: false,
      code: 'TX_CATEGORIZE_REVERSE_CHARGE_BOX_UNKNOWN',
      details: { reason: 'goods_under_swedish_vat_number' },
    })
  })

  it('boxes a confirmed service from a Swedish VAT number with an address abroad by the address', async () => {
    const { supabase } = withDocument(swedishNumberAbroad)
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, confirm_foreign_seller_vat: true }, api)
    expect(accounts(outcome)).toContain('4535')
    expect(outcome.ok && outcome.dryRun && outcome.preview.reverse_charge_kind).toBe('eu_services')
  })

  it('asks for the purchase kind, not the seller\'s country, when a confirmed category says neither goods nor service', async () => {
    const { supabase } = withDocument(swedishNumberAbroad)
    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...software, category: 'expense_office', confirm_foreign_seller_vat: true },
      api,
    )
    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REVERSE_CHARGE_BOX_UNKNOWN', details: { reason: 'purchase_kind_unknown' } })
  })

  // The inbox item the booking started from is the underlag the booking
  // anchors when the row has no document: it is read as a pinned one is.
  const inboxItem = (extracted: Record<string, unknown>, supplierType: string | null = null) =>
    ledger({
      invoice_inbox_items: { data: { document_id: 'doc-9', extracted_data: extracted, matched_supplier_id: supplierType ? 'sup-1' : null }, error: null },
      ...(supplierType ? { suppliers: { data: { supplier_type: supplierType }, error: null } } : {}),
    })

  it('boxes a confirmed service on the inbox item\'s underlag by its address, as on a pinned document', async () => {
    const { supabase } = inboxItem({ supplier: swedishNumberAbroad })
    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...software, inbox_item_id: 'item-1', confirm_foreign_seller_vat: true },
      api,
    )
    expect(accounts(outcome)).toContain('4535')
    expect(outcome.ok && outcome.dryRun && outcome.preview.reverse_charge_kind).toBe('eu_services')
  })

  it('refuses a reverse charge on the inbox item\'s underlag where the seller charged VAT, whatever the supplier card says', async () => {
    const singapore = { vatNumber: 'SE502012345601', address: '1 Example Road\nSingapore 123456\nSingapore' }
    const { supabase } = inboxItem({ supplier: singapore, totals: { total: 1250, vatAmount: 250 } }, 'non_eu_business')
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, api)
    expect(outcome).toMatchObject({
      ok: false,
      code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT',
      details: { document_id: 'doc-9', reason: 'not_confirmed', confirm_with: 'confirm_foreign_seller_vat', address_country: 'SG' },
    })

    const dutch = inboxItem({ supplier: { vatNumber: 'NL123456789B01' }, totals: { total: 1250, vatAmount: 216.94 } })
    const atTheDashboard = await categorizeTransaction(dutch.supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, {
      onBooked: 'refuse',
      dryRun: true,
    })
    expect(atTheDashboard).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT', details: { reason: 'not_confirmed' } })
  })

  it('checks the inbox items matched to the row when the caller names none, as the agent door sends it', async () => {
    // Answers only the read of this row's unbooked items in this company: a wrong filter finds nothing and books.
    const has = (calls: { method: string; args: unknown[] }[], method: string, ...args: unknown[]) =>
      calls.some((c) => c.method === method && JSON.stringify(c.args) === JSON.stringify(args))
    const { supabase } = ledger({
      invoice_inbox_items: (calls) =>
        has(calls, 'eq', 'matched_transaction_id', TX_ID) &&
        has(calls, 'eq', 'company_id', COMPANY_ID) &&
        has(calls, 'is', 'created_journal_entry_id', null) &&
        has(calls, 'is', 'created_supplier_invoice_id', null)
          ? { data: [{ document_id: 'doc-7', extracted_data: { supplier: { vatNumber: 'NL123456789B01' }, totals: { total: 1250, vatAmount: 216.94 } } }], error: null }
          : { data: [], error: null },
    })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, software, api)
    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT', details: { document_id: 'doc-7', reason: 'not_confirmed' } })
  })

  it('refuses a reverse charge when the underlag cannot be read, never taking it for none', async () => {
    const { supabase } = ledger({ invoice_inbox_items: { data: null, error: { message: 'timeout' } } })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, reverse_charge_kind: 'eu_services' }, {
      onBooked: 'refuse',
      reverseChargeBoxParam: 'reverse_charge_kind',
    })
    expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(createTxJE).not.toHaveBeenCalled()
  })

  it('checks the inbox item\'s document beside the row\'s own, since the booking anchors both', async () => {
    const { supabase } = ledger({
      transactions: [{ data: row({ document_id: 'doc-1' }), error: null }],
      document_attachments: { data: { id: 'doc-1', extracted_data: { supplier: { vatNumber: 'IE3668997OH' }, totals: { total: 1250, vatAmount: 0 } } }, error: null },
      invoice_inbox_items: { data: { document_id: 'doc-9', extracted_data: { supplier: { vatNumber: 'NL123456789B01' }, totals: { total: 1250, vatAmount: 216.94 } } }, error: null },
    })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, api)
    expect(outcome).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT', details: { document_id: 'doc-9', reason: 'not_confirmed' } })
  })

  it('reads the charge off the VAT breakdown when the total states none, as the bulk door does', async () => {
    const { supabase } = inboxItem({ supplier: { vatNumber: 'NL123456789B01' }, totals: { total: 1250 }, vatBreakdown: [{ rate: 21, amount: 216.94 }] })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, api)
    expect(outcome).toMatchObject({
      ok: false,
      code: 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT',
      details: { document_id: 'doc-9', seller_vat_amount: 216.94, reason: 'not_confirmed' },
    })
  })

  it('with the flag, books the inbox item\'s purchase in the address\'s box and tells the approver', async () => {
    const singapore = { vatNumber: 'SE502012345601', address: '1 Example Road\nSingapore 123456\nSingapore' }
    const { supabase } = inboxItem({ supplier: singapore, totals: { total: 1250, vatAmount: 250 } })
    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...software, inbox_item_id: 'item-1', confirm_foreign_seller_vat: true },
      api,
    )
    expect(accounts(outcome)).toContain('4531')
    expect(accounts(outcome)).not.toContain('2641')
    expect(outcome.ok && outcome.dryRun && outcome.preview.underlag).toMatchObject({
      document_id: 'doc-9',
      foreign_seller_vat: { could_be_swedish_vat: false, address_country: 'SG' },
    })
  })

  // A card of type eu_business says where the seller is, not that the goods
  // were sent here from another member state (ruta 20).
  it('lets no supplier card box goods from a Swedish VAT number with an address abroad, on either underlag, flag or not', async () => {
    const shapes = [
      // The row's own document has the number; the item the booking started from reads nothing.
      { rowDocument: swedishNumberAbroad, itemReading: {} },
      // The row has no document; the item has the number.
      { rowDocument: null, itemReading: { supplier: swedishNumberAbroad } },
    ]
    for (const { rowDocument, itemReading } of shapes) {
      for (const confirm of [true, false]) {
        const { supabase } = ledger({
          ...(rowDocument
            ? {
                transactions: [{ data: row({ document_id: 'doc-1' }), error: null }],
                document_attachments: { data: { id: 'doc-1', extracted_data: { supplier: rowDocument, totals: { total: 1250, vatAmount: 0 } } }, error: null },
              }
            : {}),
          invoice_inbox_items: { data: { extracted_data: itemReading, matched_supplier_id: 'sup-1' }, error: null },
          suppliers: { data: { supplier_type: 'eu_business' }, error: null },
        })
        const outcome = await categorizeTransaction(
          supabase as never,
          'user-1',
          COMPANY_ID,
          TX_ID,
          { ...software, category: 'expense_equipment', inbox_item_id: 'item-1', confirm_foreign_seller_vat: confirm },
          api,
        )
        expect(outcome).toMatchObject({
          ok: false,
          code: 'TX_CATEGORIZE_REVERSE_CHARGE_BOX_UNKNOWN',
          details: { reason: 'goods_under_swedish_vat_number', parameter: 'reverse_charge_kind' },
        })
        if (!outcome.ok) expect(outcome.message?.sv).toMatch(/ruta 23/)
      }
    }
  })

  it('leaves goods unboxed when any underlag matched to the row shows a Swedish VAT number abroad, in any order', async () => {
    const reading = (supplier: Record<string, unknown>) => ({ supplier, totals: { total: 1250, vatAmount: 0 } })
    const german = { document_id: 'doc-7', extracted_data: reading({ vatNumber: 'DE123456789' }) }
    const abroad = { document_id: 'doc-8', extracted_data: reading(swedishNumberAbroad) }
    const shapes = [
      // No document on the row and no item named, as the agent door sends it: the items matched to the row, both orders.
      { rowDocument: null, matched: [german, abroad] },
      { rowDocument: null, matched: [abroad, german] },
      // The row's own document names a German seller; an item matched to the row has the number.
      { rowDocument: reading({ vatNumber: 'DE123456789' }), matched: [abroad] },
    ]
    for (const { rowDocument, matched } of shapes) {
      const { supabase } = ledger({
        ...(rowDocument
          ? {
              transactions: [{ data: row({ document_id: 'doc-1' }), error: null }],
              document_attachments: { data: { id: 'doc-1', extracted_data: rowDocument }, error: null },
            }
          : {}),
        invoice_inbox_items: { data: matched, error: null },
      })
      const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, category: 'expense_equipment' }, api)
      expect(outcome).toMatchObject({ ok: false, details: { reason: 'goods_under_swedish_vat_number' } })
    }
  })

  // The underlag check reads the inbox item first and refuses on its own when that read fails; here only the box's
  // own read of the item (its reading and supplier card) fails.
  const itemUnreadForTheBox: TableMockResolver = (chain) =>
    chain.some((call) => call.method === 'select' && call.args[0] === 'extracted_data, matched_supplier_id')
      ? { data: null, error: { message: 'connection reset' } }
      : { data: null, error: null }

  it('takes no box for goods when the inbox item could not be read, whatever the row\'s document says', async () => {
    const { supabase } = ledger({
      transactions: [{ data: row({ document_id: 'doc-1' }), error: null }],
      document_attachments: { data: { id: 'doc-1', extracted_data: { supplier: { vatNumber: 'DE123456789' }, totals: { total: 1250, vatAmount: 0 } } }, error: null },
      invoice_inbox_items: itemUnreadForTheBox,
    })
    const outcome = await categorizeTransaction(
      supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...software, category: 'expense_equipment', inbox_item_id: 'item-1' },
      api,
    )
    // A failure of ours to retry: no box, and no refusal that says the underlag named no country.
    expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
  })

  it('boxes a service by the row\'s document without reading the inbox item, which cannot change it', async () => {
    const { supabase } = ledger({
      transactions: [{ data: row({ document_id: 'doc-1' }), error: null }],
      document_attachments: { data: { id: 'doc-1', extracted_data: { supplier: { vatNumber: 'DE123456789' }, totals: { total: 1250, vatAmount: 0 } } }, error: null },
      invoice_inbox_items: itemUnreadForTheBox,
    })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, api)
    expect(outcome.ok && outcome.dryRun && outcome.preview.reverse_charge_kind).toBe('eu_services')
  })

  it('still boxes a service from the same seller by its supplier card', async () => {
    const { supabase } = ledger({
      invoice_inbox_items: { data: { extracted_data: { supplier: swedishNumberAbroad }, matched_supplier_id: 'sup-1' }, error: null },
      suppliers: { data: { supplier_type: 'eu_business' }, error: null },
    })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, api)
    expect(outcome.ok && outcome.dryRun && outcome.preview.reverse_charge_kind).toBe('eu_services')
  })

  it('takes no box when the supplier card could not be read: a card unread is not one that says nothing', async () => {
    const { supabase } = ledger({
      invoice_inbox_items: { data: { extracted_data: { supplier: { name: 'Acme' } }, matched_supplier_id: 'sup-1' }, error: null },
      suppliers: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    })
    const outcome = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, inbox_item_id: 'item-1' }, api)
    expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(createTxJE).not.toHaveBeenCalled()
  })

  it('keeps a box the caller named, and refuses a category that says neither goods nor service', async () => {
    const named = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, reverse_charge_kind: 'eu_goods' }, api)
    expect(accounts(named)).toContain('4515')

    const { supabase } = withDocument({ vatNumber: 'IE3668997OH' })
    const other = await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...software, category: 'expense_other' }, api)
    expect(other).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_REVERSE_CHARGE_BOX_UNKNOWN', details: { reason: 'purchase_kind_unknown' } })
  })
})

describe('categorizeTransaction: the decision record', () => {
  const pass = (id: string) => ({ id, result: 'pass', detail: null })
  const recordedChecks = () => vi.mocked(recordDecisions).mock.calls[0]?.[2][0]?.checks

  it('records the guards it ran, in order, and stamps the rules version on the voucher', async () => {
    vi.mocked(snapshotSuggestions).mockResolvedValueOnce({
      companyId: COMPANY_ID,
      ruleVersion: 'bank-proposals.1+a38016f12abc',
      byTransaction: new Map(),
    })

    const outcome = await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(outcome.ok).toBe(true)
    expect(createTxJE.mock.calls[0][6]).toEqual({
      rubricVersion: 'bank-proposals.1+a38016f12abc',
      // What the door tells the posting port about the decision (read only
      // while POSTING_EVENTS is shadow or strict).
      businessEvent: {
        category: 'expense_office',
        source: 'category',
        vatTreatment: null,
        linkBasis: { link_basis: 'user_created', link_evidence: null },
        inboxItemId: null,
        proposalId: null,
        templateId: null,
        counterpartyTemplateId: null,
      },
    })
    const expected = [pass('already_booked'), pass('duplicate'), pass('counter_legs'), pass('chart'), pass('period_lock')]
    expect(recordedChecks()).toEqual(expected)
    if (outcome.ok && !outcome.dryRun) expect(outcome.booked.checks).toEqual(expected)
  })

  it('records the seller-VAT check only when a reverse charge met an underlag', async () => {
    const { supabase } = ledger({
      transactions: [{ data: row({ document_id: 'doc-1' }), error: null }, { data: [row({ journal_entry_id: 'je-1' })], error: null }],
      document_attachments: { data: { id: 'doc-1', extracted_data: { totals: { total: 1250, vatAmount: 0 } } }, error: null },
    })

    await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...business, vat_treatment: 'reverse_charge' }, live)

    expect(recordedChecks()).toContainEqual(pass('reverse_charge_seller_vat'))
  })

  it('records the invoice-match intercept where it applies, and a confirmed no-match as a warning', async () => {
    const supplierPayment = { ...business, category: 'expense_other' as const, account_override: '2440' }
    const chart = { chart_of_accounts: { data: { account_number: '2440', account_class: 2, is_active: true }, error: null } }

    await categorizeTransaction(ledger(chart).supabase as never, 'user-1', COMPANY_ID, TX_ID, supplierPayment, live)
    expect(recordedChecks()).toContainEqual({ id: 'invoice_match', result: 'pass', detail: 'supplier' })

    vi.mocked(recordDecisions).mockClear()
    await categorizeTransaction(ledger(chart).supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...supplierPayment, confirm_no_match: true }, live)
    expect(recordedChecks()).toContainEqual({ id: 'invoice_match', result: 'warn', detail: 'confirm_no_match' })
  })

  it('records a duplicate booked over with force as a warning that names the candidate', async () => {
    vi.mocked(detectBookingDuplicate).mockResolvedValue({ transaction_id: null, journal_entry_id: 'je-twin' } as never)

    await categorizeTransaction(
      ledger().supabase as never,
      'user-1',
      COMPANY_ID,
      TX_ID,
      { ...business, force: true, expected_duplicate_journal_entry_id: 'je-twin' },
      live,
    )

    expect(recordedChecks()).toContainEqual({ id: 'duplicate', result: 'warn', detail: 'force:journal_entry:je-twin' })
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
  })

  it('hands the row\'s provider identity and bank balance to the duplicate guard (crm#1271)', async () => {
    const stripeRow = { external_id: 'stripe_acct_A_txn_1_fee', import_source: 'stripe', bank_connection_id: null, balance_after: 10_000 }
    const { supabase } = ledger({
      transactions: [{ data: row(stripeRow), error: null }, { data: [row({ ...stripeRow, journal_entry_id: 'je-1' })], error: null }],
    })

    await categorizeTransaction(supabase as never, 'user-1', COMPANY_ID, TX_ID, business, live)

    expect(detectBookingDuplicate).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      expect.objectContaining({ id: TX_ID, ...stripeRow }),
      undefined,
    )
  })

  it("records an agent's allow_duplicate: a warning when it bypassed a candidate, a pass when there was none", async () => {
    vi.mocked(detectBookingDuplicate).mockResolvedValue({ transaction_id: 'tx-twin', journal_entry_id: null } as never)
    await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...business, allow_duplicate: true }, { onBooked: 'refuse' })
    expect(recordedChecks()).toContainEqual({ id: 'duplicate', result: 'warn', detail: 'allow_duplicate:transaction:tx-twin' })

    vi.mocked(recordDecisions).mockClear()
    vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
    await categorizeTransaction(ledger().supabase as never, 'user-1', COMPANY_ID, TX_ID, { ...business, allow_duplicate: true }, { onBooked: 'refuse' })
    expect(recordedChecks()).toContainEqual({ id: 'duplicate', result: 'pass', detail: 'allow_duplicate' })
  })
})
