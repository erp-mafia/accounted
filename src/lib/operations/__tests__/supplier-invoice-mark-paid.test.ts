/**
 * supplier-invoices.mark-paid: the agent's "Markera som betald"
 * (gnubok_mark_supplier_invoice_as_paid). The rules and the booking are
 * settle-supplier-payment.ts, tested there; here is what the agent's door
 * adds: the verifikat in the proposal is the one the approval posts, the
 * proposal pins what it shows, and what the approval would refuse is refused
 * before anything is proposed. End to end over a real database:
 * tests/tool-pg/supplier-invoice-paid-by-owner.tool.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { recordSupplierInvoiceDuplicateGuardBypass } from '@/lib/invoices/duplicate-guard-history'

const mocks = vi.hoisted(() => ({
  duplicates: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  vouchers: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  samePayment: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, beside: null })),
  paymentEntry: vi.fn(),
  cashEntry: vi.fn(),
  findPeriod: vi.fn(async (..._args: unknown[]): Promise<string | null> => 'fp-1'),
  planRegistration: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, required: false })),
  bookRegistration: vi.fn(),
}))

vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))
vi.mock('@/lib/invoices/same-payment', () => ({ askSamePayment: (...args: unknown[]) => mocks.samePayment(...args) }))
vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  findSignedBankPayment: vi.fn(async () => null),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn(async () => ({ locked: false })) }))
vi.mock('@/lib/bookkeeping/next-fiscal-year', () => ({
  missingYearAt: vi.fn(async () => null),
  fiscalYearToOpen: vi.fn(async () => null),
  openNextFiscalYear: vi.fn(async () => false),
}))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  findFiscalPeriod: (...args: unknown[]) => mocks.findPeriod(...args),
}))
vi.mock('@/lib/invoices/duplicate-payment-candidates', () => ({
  findDuplicatePaymentCandidatesForSupplierInvoice: (...args: unknown[]) => mocks.duplicates(...args),
}))
vi.mock('@/lib/invoices/supplier-voucher-matching', () => ({
  findMatchingVouchersForSupplierInvoice: (...args: unknown[]) => mocks.vouchers(...args),
}))
vi.mock('@/lib/invoices/duplicate-guard-history', () => ({
  recordSamePaymentOverride: vi.fn(),
  recordSupplierInvoiceDuplicateGuardBypass: vi.fn(),
}))
// The rows are the real builders'; only the two that post are replaced.
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/supplier-invoice-entries')>()),
  createSupplierInvoicePaymentEntry: (...args: unknown[]) => mocks.paymentEntry(...args),
  createSupplierInvoiceCashEntry: (...args: unknown[]) => mocks.cashEntry(...args),
}))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({ clearSettledInvoiceSuggestions: vi.fn() }))
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({ anchorSupplierInvoiceDocument: vi.fn(async () => null) }))
vi.mock('@/lib/invoices/paid-events', () => ({ emitSupplierInvoicePaidIfSettled: vi.fn() }))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({ linkOpenBankRowsToVoucher: vi.fn() }))
vi.mock('@/lib/supplier-invoices/registration-first', () => ({
  planRegistrationBeforeSettlement: (...args: unknown[]) => mocks.planRegistration(...args),
  bookRegistrationBeforeSettlement: (...args: unknown[]) => mocks.bookRegistration(...args),
}))

import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { PartialCommitError } from '@/lib/pending-operations/errors'
import { planStagedOperation } from '../stage'
import { supplierInvoicesMarkPaid } from '../supplier-invoice-actions'

const INVOICE = '11111111-1111-4111-8111-111111111111'
const REGISTRATION = '22222222-2222-4222-8222-222222222222'
const OWNER_PAID = { supplier_invoice_id: INVOICE, payment_date: '2026-05-12', payment_account: '2893' }

/** A posted verifikat linked to no invoice, as the voucher search answers it. */
const HAND_BOOKED = {
  journal_entry_id: '33333333-3333-4333-8333-333333333333',
  voucher_series: 'A',
  voucher_number: 12,
  entry_date: '2026-05-12',
  description: 'Kontorsbolaget F-1001, betald privat',
  ap_debit_amount: 1250,
}
const BANK_ROW = { id: 'tx-1', date: '2026-05-13', description: 'KONTORSBOLAGET', match_reason: 'amount_only' }

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as unknown as Logger

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: INVOICE,
    supplier_id: 'sup-1',
    supplier_invoice_number: 'F-1001',
    arrival_number: 7,
    invoice_date: '2026-05-01',
    due_date: '2026-05-31',
    status: 'approved',
    currency: 'SEK',
    exchange_rate: null,
    subtotal: 1000,
    subtotal_sek: 1000,
    vat_amount: 250,
    vat_amount_sek: 250,
    total: 1250,
    total_sek: 1250,
    paid_amount: 0,
    remaining_amount: 1250,
    vat_treatment: 'standard_25',
    reverse_charge: false,
    is_credit_note: false,
    registration_journal_entry_id: REGISTRATION,
    default_dimensions: null,
    supplier: { id: 'sup-1', name: 'Kontorsbolaget AB', supplier_type: 'swedish_business' },
    items: [
      { id: 'i-1', sort_order: 0, description: 'Skärm', quantity: 1, unit_price: 1000, line_total: 1000, account_number: '5410', vat_rate: 0.25, vat_amount: 250, dimensions: {} },
    ],
    ...overrides,
  }
}

/** The invoice's row spread over a year on 1790: the registration books 1790, whatever cost account the months go to. */
const ACCRUED = {
  ...invoice().items[0],
  accrual_period_start: '2026-05-01',
  accrual_period_end: '2027-04-30',
  accrual_balance_account: '1790',
}

function setup(
  row: Record<string, unknown> | null = invoice(),
  {
    method = 'accrual',
    chart = ['1930', '2440', '2641', '2893', '5410'],
    claims = { data: [] },
  }: { method?: string; chart?: string[]; claims?: TableMockResult | TableMockResolver } = {},
) {
  const db = createTableMockSupabase({
    // The read of the invoice, then the compare-and-set that marks it paid.
    supplier_invoices: [{ data: row }, { data: [{ id: INVOICE }] }],
    company_settings: { data: { accounting_method: method, last_supplier_payment_account: null } },
    chart_of_accounts: (calls) => {
      const asked = calls.find((call) => call.method === 'in')?.args[1] as string[] | undefined
      return { data: chart.filter((n) => !asked || asked.includes(n)).map((account_number) => ({ account_number, is_active: true })) }
    },
    cash_accounts: { data: null },
    supplier_invoice_payments: { data: { id: 'pay-1' } },
    expense_claims: claims,
  })
  return { db, ctx: { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log } }
}

const parse = (input: Record<string, unknown>) => supplierInvoicesMarkPaid.input.parse(input)

async function propose(input: Record<string, unknown>, ...args: Parameters<typeof setup>) {
  const { db, ctx } = setup(...args)
  const outcome = await supplierInvoicesMarkPaid.run({ ...ctx, forApproval: true }, parse(input), { dryRun: true })
  return { db, outcome }
}

async function preview(input: Record<string, unknown>, ...args: Parameters<typeof setup>) {
  const { db, outcome } = await propose(input, ...args)
  if (!outcome.ok || !outcome.dryRun) throw new Error(`refused: ${JSON.stringify(outcome)}`)
  return { db, preview: outcome.preview }
}

const rowsOf = (entry: unknown) =>
  (entry as { lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> }).lines.map((l) => [
    l.account_number,
    l.debit_amount,
    l.credit_amount,
  ])

beforeEach(() => {
  vi.clearAllMocks()
  mocks.duplicates.mockResolvedValue([])
  mocks.vouchers.mockResolvedValue([])
  mocks.samePayment.mockResolvedValue({ ok: true, beside: null })
  mocks.findPeriod.mockResolvedValue('fp-1')
  mocks.planRegistration.mockResolvedValue({ ok: true, required: false })
  mocks.bookRegistration.mockResolvedValue({ ok: true, journalEntryId: null, bookedHere: false, warnings: [] })
  mocks.paymentEntry.mockResolvedValue({ id: 'je-pay' })
  mocks.cashEntry.mockResolvedValue({ id: 'je-cash' })
})

describe('the proposal', () => {
  it('an invoice the owner paid privately: 2440 against 2893, all that is left, and nothing written', async () => {
    const { preview: shown, db } = await preview(OWNER_PAID)

    expect(shown).toMatchObject({
      supplier_invoice_id: INVOICE,
      supplier_invoice_number: 'F-1001',
      supplier_name: 'Kontorsbolaget AB',
      payment_date: '2026-05-12',
      payment_amount: 1250,
      payment_account: '2893',
      remaining_after: 0,
      will_be_fully_paid: true,
    })
    expect(shown.journal_entry).toMatchObject({ entry_date: '2026-05-12', total_debit: 1250, total_credit: 1250, balanced: true })
    expect(rowsOf(shown.journal_entry)).toEqual([
      ['2440', 1250, 0],
      ['2893', 0, 1250],
    ])
    expect(shown).not.toHaveProperty('will_activate_accounts')
    expect(shown).not.toHaveProperty('registration_entry')
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
    expect(db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('kontantmetoden, never booked: the cost and the moms against 2893', async () => {
    const { preview: shown } = await preview(OWNER_PAID, invoice({ registration_journal_entry_id: null }), { method: 'cash' })
    const rows = rowsOf(shown.journal_entry)
    expect(rows).toEqual(expect.arrayContaining([['5410', 1000, 0], ['2641', 250, 0], ['2893', 0, 1250]]))
    expect(rows.map(([account]) => account)).not.toContain('2440')
  })

  it('names a standard BAS account the approval adds to the chart', async () => {
    const { preview: shown } = await preview(OWNER_PAID, invoice(), { chart: ['2440'] })
    expect(shown.will_activate_accounts).toEqual(['2893'])
  })

  it('a deferring company: the registration verifikat booked first is shown beside the payment', async () => {
    const entry = { entry_date: '2026-05-01', lines: [{ account_number: '5410' }, { account_number: '2440' }] }
    mocks.planRegistration.mockResolvedValue({ ok: true, required: true, payableSek: 1250, entry })
    const { preview: shown } = await preview(OWNER_PAID, invoice({ registration_journal_entry_id: null }))
    expect(shown).toMatchObject({ books_registration_first: true, registration_entry: entry })
    expect(rowsOf(shown.journal_entry)[0]).toEqual(['2440', 1250, 0])
  })

  it('says that the registration sets up a periodisering, which neither verifikat shows', async () => {
    const entry = { entry_date: '2026-05-01', lines: [{ account_number: '1710' }, { account_number: '2440' }] }
    mocks.planRegistration.mockResolvedValue({ ok: true, required: true, payableSek: 1250, entry, createsAccrualSchedules: true })
    const { preview: shown } = await preview(OWNER_PAID, invoice({ registration_journal_entry_id: null, items: [ACCRUED] }))
    const { extras } = planStagedOperation(supplierInvoicesMarkPaid.mcp!.stage!, parse(OWNER_PAID), shown)
    expect(extras.complianceNote).toMatch(/^Fakturan periodiseras \(konto 5410, 2026-05-01 till 2027-04-30\)\. /)
  })

  it('pins the amount, the date and the account it shows, so the approval books that and nothing else', async () => {
    const input = parse({ supplier_invoice_id: INVOICE, payment_date: '2026-05-12' })
    const { preview: shown } = await preview(input)
    const plan = planStagedOperation(supplierInvoicesMarkPaid.mcp!.stage!, input, shown)

    expect(plan).toMatchObject({
      pendingType: 'mark_supplier_invoice_paid',
      params: {
        supplier_invoice_id: INVOICE,
        amount: 1250,
        payment_date: '2026-05-12',
        payment_account: '1930',
        expected_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      extras: { periodDate: '2026-05-12' },
    })
    expect(plan.title.text).toBe('Betald leverantörsfaktura F-1001 (Kontorsbolaget AB, 1250 SEK)')
    expect(supplierInvoicesMarkPaid.input.safeParse(plan.params).success).toBe(true)
  })

  it('names for the approver what force answers past: the bank row, the verifikat and the payment beside it', async () => {
    mocks.duplicates.mockResolvedValue([BANK_ROW])
    mocks.vouchers.mockResolvedValue([HAND_BOOKED])
    mocks.samePayment.mockResolvedValue({ ok: true, beside: { journal_entry_id: 'je-seen', voucher: 'A9' } })
    const input = parse({ ...OWNER_PAID, force: true })
    const { preview: shown } = await preview(input)
    const { extras } = planStagedOperation(supplierInvoicesMarkPaid.mcp!.stage!, input, shown)
    expect(extras.complianceNote).toBe(
      'Betalningen kan redan finnas: bankraden 2026-05-13 KONTORSBOLAGET, verifikat A12 2026-05-12. ' +
        'Förslaget säger att det är en annan betalning. Stämmer inte det bokförs den två gånger. ' +
        'Fakturan har redan en betalning på samma belopp och datum, verifikat A9. Det här bokför en till.',
    )
  })

  it('titles an invoice without a number by its arrival number', async () => {
    const { preview: shown } = await preview(OWNER_PAID, invoice({ supplier_invoice_number: null }))
    const plan = planStagedOperation(supplierInvoicesMarkPaid.mcp!.stage!, OWNER_PAID, shown)
    expect(plan.title.text).toBe('Betald leverantörsfaktura ankomst 7 (Kontorsbolaget AB, 1250 SEK)')
  })
})

describe('refused before anything is proposed', () => {
  it('an invoice that is not the company\'s', async () => {
    expect((await propose(OWNER_PAID, null)).outcome).toEqual({ ok: false, code: 'SI_NOT_FOUND' })
  })

  it('an account money never comes from', async () => {
    expect((await propose({ ...OWNER_PAID, payment_account: '3740' })).outcome).toMatchObject({
      ok: false,
      code: 'SI_PAID_ACCOUNT_NOT_ALLOWED',
    })
  })

  it('a foreign invoice on 2440 without the SEK that left the account', async () => {
    const eur = invoice({ currency: 'EUR', exchange_rate: 11, total: 100, remaining_amount: 100, total_sek: 1100, registration_journal_entry_id: null })
    const { outcome } = await propose(OWNER_PAID, eur)
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { invoice_currency: 'EUR' } })
  })

  it('a foreign invoice under kontantmetoden without the SEK that left the account', async () => {
    const eur = invoice({ currency: 'EUR', exchange_rate: 11, total: 100, remaining_amount: 100, total_sek: 1100, registration_journal_entry_id: null })
    const { outcome } = await propose(OWNER_PAID, eur, { method: 'cash' })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { issues: [{ field: 'amount_sek' }] } })
  })

  it('a payment without its date', () => {
    expect(supplierInvoicesMarkPaid.input.safeParse({ supplier_invoice_id: INVOICE }).success).toBe(false)
  })

  it('a verifikat already posted by hand for the same amount, and only for the same amount', async () => {
    mocks.vouchers.mockResolvedValue([HAND_BOOKED, { ...HAND_BOOKED, journal_entry_id: 'je-other', ap_debit_amount: 1240 }])
    expect((await propose(OWNER_PAID)).outcome).toEqual({
      ok: false,
      code: 'SI_PAID_LIKELY_BOOKED',
      details: {
        vouchers: [{
          journal_entry_id: HAND_BOOKED.journal_entry_id,
          voucher: 'A12',
          entry_date: '2026-05-12',
          description: HAND_BOOKED.description,
        }],
      },
    })
    // Searched for this payment, not for the whole invoice at its due date.
    expect(mocks.vouchers.mock.calls[0][2]).toMatchObject({ remaining_amount: 1250, due_date: '2026-05-12' })
    expect((await propose({ ...OWNER_PAID, amount: 500 })).outcome).toMatchObject({ ok: true, dryRun: true })
  })

  it('looks for that verifikat among all of them, also paid from skattekontot or by an employee', async () => {
    await propose(OWNER_PAID)
    expect(mocks.vouchers.mock.calls[0][3]).toMatchObject({ limit: Infinity, alsoPaidFrom: ['1630', '2012', '2820'], throwOnReadError: true })
  })

  it('looks on the accounts of their own that people are owed on too, and proposes nothing when those cannot be read', async () => {
    const claims = { data: [{ id: 'c-1', liability_account: '2894' }, { id: 'c-2', liability_account: '2820' }, { id: 'c-3', liability_account: '2894' }] }
    await propose(OWNER_PAID, invoice(), { claims })
    expect(mocks.vouchers.mock.calls[0][3]).toMatchObject({ alsoPaidFrom: ['1630', '2012', '2820', '2894'] })

    const unread = await propose(OWNER_PAID, invoice(), { claims: { data: null, error: { message: 'timeout' } } })
    expect(unread.outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
  })

  it("looks on them whatever day the utlägg has: its verifikat may have been moved to another day", async () => {
    const bought = '2026-01-02'
    const claims: TableMockResolver = (calls) => ({
      data: calls.some(({ method, args }) => method === 'gte' && String(args[1]) > bought) ? [] : [{ id: 'c-1', liability_account: '2894' }],
    })
    await propose(OWNER_PAID, invoice(), { claims })
    expect(mocks.vouchers.mock.calls[0][3]).toMatchObject({ alsoPaidFrom: ['1630', '2012', '2820', '2894'] })
  })

  it('a payment of a foreign invoice booked by hand in kronor alone, under either method', async () => {
    const eur = () => invoice({ currency: 'EUR', exchange_rate: 11, subtotal: 100, subtotal_sek: 1100, vat_amount: 0, vat_amount_sek: 0, total: 100, total_sek: 1100, remaining_amount: 100, registration_journal_entry_id: null })
    const paid = { ...OWNER_PAID, amount_sek: 1120 }
    const chart = ['1930', '2440', '2893', '3960', '5410', '7960']

    const inKronor = { ...HAND_BOOKED, ap_debit_amount: 1120 }
    const entry = { entry_date: '2026-05-01', lines: [{ account_number: '5410' }, { account_number: '2440' }] }
    const deferred = () => mocks.planRegistration.mockResolvedValueOnce({ ok: true, required: true, payableSek: 1100, entry })
    const searched = [{ currency: 'EUR', remaining_amount: 100 }, { currency: 'SEK', remaining_amount: 1120 }]

    // What was paid is stated as itself, or as the kursdifferens to the booked 1 100 kr.
    for (const stated of [{ amount_sek: 1120 }, { exchange_rate_difference: -20 }]) {
      mocks.vouchers.mockClear()
      mocks.vouchers.mockResolvedValueOnce([]).mockResolvedValueOnce([inKronor])
      deferred()
      expect((await propose({ ...OWNER_PAID, ...stated }, eur(), { chart })).outcome).toMatchObject({ ok: false, code: 'SI_PAID_LIKELY_BOOKED' })
      expect(mocks.vouchers.mock.calls.map((call) => call[2])).toMatchObject(searched)
    }

    // Near the booked value, the matcher itself reads it as the whole payment.
    mocks.vouchers.mockResolvedValueOnce([{ ...HAND_BOOKED, ap_debit_amount: 100.45, whole_remainder: true }])
    deferred()
    expect((await propose(paid, eur(), { chart })).outcome).toMatchObject({ ok: false, code: 'SI_PAID_LIKELY_BOOKED' })

    mocks.vouchers.mockClear()
    mocks.vouchers.mockResolvedValueOnce([]).mockResolvedValueOnce([inKronor])
    expect((await propose(paid, eur(), { method: 'cash', chart })).outcome).toMatchObject({ ok: false, code: 'SI_PAID_LIKELY_BOOKED' })
    expect(mocks.vouchers.mock.calls.map((call) => call[2])).toMatchObject(searched)
  })

  it.each([true, false])('when the bank rows cannot be read, nothing is proposed or booked (dry run: %s)', async (dryRun) => {
    mocks.duplicates.mockRejectedValue(new Error('timeout'))
    expect(await supplierInvoicesMarkPaid.run(setup().ctx, parse(OWNER_PAID), { dryRun })).toMatchObject({
      ok: false,
      code: 'UNKNOWN_ERROR',
      returnToPending: true,
    })
    expect(mocks.duplicates.mock.calls[0][1]).toMatchObject({ throwOnReadError: true })
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
  })

  it.each([true, false])('when those verifikat cannot be read, nothing is proposed or booked (dry run: %s)', async (dryRun) => {
    mocks.vouchers.mockRejectedValue(new Error('timeout'))
    const { ctx } = setup()
    expect(await supplierInvoicesMarkPaid.run(ctx, parse(OWNER_PAID), { dryRun })).toMatchObject({
      ok: false,
      code: 'UNKNOWN_ERROR',
      returnToPending: true,
    })
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
  })

  it('a kursdifferens larger than the debt, which the engine would refuse after the registration is booked', async () => {
    const entry = { entry_date: '2026-05-01', lines: [{ account_number: '5410' }, { account_number: '2440' }] }
    mocks.planRegistration.mockResolvedValue({ ok: true, required: true, payableSek: 1000, entry })
    const foreign = invoice({
      registration_journal_entry_id: null, currency: 'EUR', exchange_rate: 10, subtotal: 100, subtotal_sek: 1000,
      vat_amount: 0, vat_amount_sek: 0, total: 100, total_sek: 1000, remaining_amount: 100,
    })
    const chart = ['1930', '2440', '2893', '3960', '5410', '7960']
    const stated = (exchange_rate_difference: number) => propose({ ...OWNER_PAID, exchange_rate_difference }, foreign, { chart })
    expect((await stated(1001)).outcome).toMatchObject({ ok: false, code: 'JOURNAL_LINE_NEGATIVE_AMOUNT' })
    expect((await stated(999)).outcome).toMatchObject({ ok: true, dryRun: true })
  })

  it('a part payment that a bank row may be, which the dialog does not ask about', async () => {
    mocks.duplicates.mockResolvedValue([BANK_ROW])
    expect((await propose({ ...OWNER_PAID, amount: 500 })).outcome).toMatchObject({ ok: false, code: 'SI_PAID_LIKELY_DUPLICATE' })
    expect(mocks.duplicates.mock.calls[0][1]).toMatchObject({ paymentAmount: 500 })
  })

  it('a date without a fiscal year', async () => {
    mocks.findPeriod.mockResolvedValue(null)
    expect((await propose(OWNER_PAID)).outcome).toEqual({
      ok: false,
      code: 'INVOICE_PAID_NO_FISCAL_PERIOD',
      details: { payment_date: '2026-05-12' },
    })
  })

  it('an account that is in neither the chart nor BAS', async () => {
    const { outcome } = await propose({ ...OWNER_PAID, payment_account: '2896' })
    expect(outcome).toMatchObject({ ok: false, code: 'ACCOUNTS_NOT_IN_CHART' })
  })

  it('a bank row that may be this payment, with force only past that question', async () => {
    const candidates = [{ id: 'tx-1', match_reason: 'supplier_name' }]
    mocks.duplicates.mockResolvedValue(candidates)
    expect((await propose(OWNER_PAID)).outcome).toEqual({ ok: false, code: 'SI_PAID_LIKELY_DUPLICATE', details: { candidates } })
    expect((await propose({ ...OWNER_PAID, force: true })).outcome).toMatchObject({ ok: true, dryRun: true })
  })

  it('a payment of the same amount and date on the invoice, although no amount was stated: the approval would ask', async () => {
    const refusal = { code: 'PAYMENT_ALREADY_RECORDED', details: { journal_entry_id: 'je-1' } }
    mocks.samePayment.mockResolvedValue({ ok: false, ...refusal })
    expect((await propose(OWNER_PAID)).outcome).toEqual({ ok: false, ...refusal })
  })

  it('an invoice that could not be read is not called missing', async () => {
    const { ctx, db } = setup()
    db.setTable('supplier_invoices', { error: { message: 'timeout' } })
    const outcome = await supplierInvoicesMarkPaid.run(ctx, parse(OWNER_PAID), { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
  })
})

describe('the approval', () => {
  it('books the payment against the account the proposal named and marks the invoice paid', async () => {
    const { ctx, db } = setup()
    const outcome = await supplierInvoicesMarkPaid.run(ctx, parse({ ...OWNER_PAID, amount: 1250 }), { dryRun: false })

    expect(outcome).toMatchObject({
      ok: true,
      data: {
        supplier_invoice_id: INVOICE,
        status: 'paid',
        paid_amount: 1250,
        remaining_amount: 0,
        journal_entry_id: 'je-pay',
        registration_journal_entry_id: REGISTRATION,
      },
    })
    const [, , , , amount, date, , , account] = mocks.paymentEntry.mock.calls[0]
    expect([amount, date, account]).toEqual([1250, '2026-05-12', '2893'])
    expect(db.findCall('supplier_invoices', 'update')?.[0]).toMatchObject({ status: 'paid', payment_journal_entry_id: 'je-pay' })
  })

  it('an account deactivated since the proposal is refused before the registration is booked', async () => {
    mocks.planRegistration.mockResolvedValue({ ok: true, required: true, payableSek: 1250, entry: { lines: [] } })
    const { ctx, db } = setup(invoice({ registration_journal_entry_id: null }))
    db.setTable('chart_of_accounts', [
      { data: [{ account_number: '2440', is_active: true }] },
      { data: [{ account_number: '2893', is_active: false }] },
    ])
    const outcome = await supplierInvoicesMarkPaid.run(ctx, parse({ ...OWNER_PAID, amount: 1250 }), { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'ACCOUNTS_NOT_IN_CHART' })
    expect(mocks.bookRegistration).not.toHaveBeenCalled()
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
  })

  it.each([
    ['a row moved to another account', {}, { items: [{ ...invoice().items[0], account_number: '6540' }] }],
    ['a part payment that landed in between', { amount: 500 }, { paid_amount: 500, remaining_amount: 750 }],
    ['another supplier of the same kind', {}, { supplier_id: 'sup-2', supplier: { id: 'sup-2', name: 'Pappershuset AB', supplier_type: 'swedish_business' } }],
    ['another invoice number', {}, { supplier_invoice_number: 'F-2002' }],
    ['another project on the row', {}, { items: [{ ...invoice().items[0], dimensions: { '6': 'P1' } }] }],
  ])('%s since the proposal: refused, nothing booked', async (_name, stated, changed) => {
    const cash = 'amount' in stated ? {} : { registration_journal_entry_id: null }
    const method = 'amount' in stated ? 'accrual' : 'cash'
    const chart = ['1930', '2440', '2641', '2893', '5410', '6540']
    const input = parse({ ...OWNER_PAID, ...stated })
    const { preview: shown } = await preview(input, invoice(cash), { method, chart })
    const { params } = planStagedOperation(supplierInvoicesMarkPaid.mcp!.stage!, input, shown)

    const { ctx } = setup(invoice({ ...cash, ...changed }), { method, chart })
    expect(await supplierInvoicesMarkPaid.run(ctx, parse(params), { dryRun: false })).toMatchObject({ ok: false, code: 'SI_PAID_PROPOSAL_CHANGED' })
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
    expect(mocks.cashEntry).not.toHaveBeenCalled()

    // Unchanged, the same proposal books.
    const same = setup(invoice(cash), { method, chart })
    expect(await supplierInvoicesMarkPaid.run(same.ctx, parse(params), { dryRun: false })).toMatchObject({ ok: true })
  })

  it.each([
    ['cost account', { account_number: '6540' }],
    ['months', { accrual_period_end: '2026-10-31' }],
    ['amount', { line_total: 900 }],
  ])('a periodisering with other %s since the proposal: refused, although the registration books the same rows', async (_name, changed) => {
    const entry = { entry_date: '2026-05-01', lines: [{ account_number: '1790' }, { account_number: '2440' }] }
    mocks.planRegistration.mockResolvedValue({ ok: true, required: true, payableSek: 1250, entry, createsAccrualSchedules: true })
    const accrued = (row = {}) => invoice({ registration_journal_entry_id: null, items: [{ ...ACCRUED, ...row }] })
    const input = parse(OWNER_PAID)
    const chart = ['1790', '1930', '2440', '2893']
    const { preview: shown } = await preview(input, accrued(), { chart })
    const { params } = planStagedOperation(supplierInvoicesMarkPaid.mcp!.stage!, input, shown)

    const approve = (row = {}) => supplierInvoicesMarkPaid.run(setup(accrued(row), { chart }).ctx, parse(params), { dryRun: false })
    expect(await approve(changed)).toMatchObject({ ok: false, code: 'SI_PAID_PROPOSAL_CHANGED' })
    expect(mocks.bookRegistration).not.toHaveBeenCalled()
    expect(await approve()).toMatchObject({ ok: true })
  })

  it('books a reverse-charge cash entry with the momskoder the approved rows were built with', async () => {
    const { ctx } = setup(invoice({ registration_journal_entry_id: null, reverse_charge: true, vat_amount: 0, vat_amount_sek: 0, total: 1000, total_sek: 1000, remaining_amount: 1000 }), {
      method: 'cash',
      chart: ['1930', '2440', '2614', '2641', '2645', '2647', '2893', '4400', '4425', '5410'],
    })
    expect(await supplierInvoicesMarkPaid.run(ctx, parse(OWNER_PAID), { dryRun: false })).toMatchObject({ ok: true })
    const treatments = mocks.cashEntry.mock.calls[0].at(-1)
    expect(treatments).toBeInstanceOf(Map)
  })

  it('records a passed question under the one who approved: the agent, for the person it acts for', async () => {
    mocks.duplicates.mockResolvedValue([BANK_ROW])
    const { ctx } = setup()
    const outcome = await runWithActor({ type: 'mcp_oauth', label: 'Claude (Anthropic)', userId: ctx.userId }, () =>
      supplierInvoicesMarkPaid.run(ctx, parse({ ...OWNER_PAID, force: true }), { dryRun: false }),
    )
    expect(outcome).toMatchObject({ ok: true })
    expect(vi.mocked(recordSupplierInvoiceDuplicateGuardBypass).mock.lastCall?.[1].actor).toEqual({
      user_id: ctx.userId,
      actor_type: 'mcp_oauth',
      actor_label: 'Claude (Anthropic)',
    })
  })

  it('a bank row that came in after a forced proposal was never answered: refused', async () => {
    mocks.duplicates.mockResolvedValue([BANK_ROW])
    const input = parse({ ...OWNER_PAID, force: true })
    const { preview: shown } = await preview(input)
    const { params } = planStagedOperation(supplierInvoicesMarkPaid.mcp!.stage!, input, shown)
    mocks.duplicates.mockResolvedValue([BANK_ROW, { ...BANK_ROW, id: 'tx-2' }])
    expect(await supplierInvoicesMarkPaid.run(setup().ctx, parse(params), { dryRun: false })).toMatchObject({
      ok: false,
      code: 'SI_PAID_PROPOSAL_CHANGED',
    })
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
  })

  it('names the registration, and a payment verifikat that posted, when the engine throws a typed error after it', async () => {
    mocks.planRegistration.mockResolvedValue({ ok: true, required: true, payableSek: 1250, entry: { lines: [] } })
    mocks.bookRegistration.mockResolvedValue({ ok: true, journalEntryId: REGISTRATION, bookedHere: true, warnings: [] })
    mocks.paymentEntry.mockRejectedValue(new BookkeepingDatabaseError('commit_entry', 'connection reset', undefined, 'je-posted'))
    const { ctx } = setup(invoice({ registration_journal_entry_id: null }))
    const outcome = await supplierInvoicesMarkPaid.run(ctx, parse({ ...OWNER_PAID, amount: 1250 }), { dryRun: false })
    const error = (outcome as { error?: unknown }).error as PartialCommitError
    expect(error).toBeInstanceOf(PartialCommitError)
    expect(error.postedIds).toEqual({ registration_journal_entry_id: REGISTRATION, journal_entry_id: 'je-posted' })
    expect(error.message).toMatch(/^Fakturan är nu bokförd, men betalningen blev inte klar: /)
  })

  it('names the registration that stands when the payment after it fails', async () => {
    mocks.planRegistration.mockResolvedValue({ ok: true, required: true, payableSek: 1250, entry: { lines: [] } })
    mocks.bookRegistration.mockResolvedValue({ ok: true, journalEntryId: REGISTRATION, bookedHere: true, warnings: [] })
    mocks.paymentEntry.mockResolvedValue(null)
    const { ctx } = setup(invoice({ registration_journal_entry_id: null }))
    expect(await supplierInvoicesMarkPaid.run(ctx, parse({ ...OWNER_PAID, amount: 1250 }), { dryRun: false })).toMatchObject({
      ok: false,
      code: 'SI_PAID_FAILED',
      partialPostedIds: { registration_journal_entry_id: REGISTRATION },
    })
  })
})
