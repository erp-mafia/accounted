/**
 * "Markera som betald" for a supplier invoice: the one definition behind the
 * dashboard POST, its preview and the v1 POST. What used to differ per door is
 * pinned here once, against the definition, and each door keeps a test that it
 * still asks (route.test.ts in both mark-paid folders, preview/route.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeSupplier, makeSupplierInvoice } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const mocks = vi.hoisted(() => ({
  signed: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  yearToOpen: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  openYear: vi.fn(async (..._args: unknown[]): Promise<boolean> => false),
  lock: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ locked: false })),
  duplicates: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  bypass: vi.fn(async (..._args: unknown[]) => undefined),
  paymentEntry: vi.fn(),
  cashEntry: vi.fn(),
  cancel: vi.fn(async (..._args: unknown[]) => undefined),
  clear: vi.fn(async (..._args: unknown[]) => undefined),
  anchor: vi.fn(async (..._args: unknown[]) => null),
  paidEvent: vi.fn(async (..._args: unknown[]) => 'emitted'),
  link: vi.fn(async (..._args: unknown[]) => ({ linked: 0, suggested: 0 })),
  planRegistration: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, required: false })),
  bookRegistration: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({
    ok: true,
    journalEntryId: null,
    bookedHere: false,
    warnings: [],
  })),
}))

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({
  unlinkedVerifikatRefusal: vi.fn(async () => null),
  unlinkedVerifikat: vi.fn(async () => new Map()),
}))
// No payment of the same amount and date in these tests: same-payment.test.ts covers the question itself.
vi.mock('@/lib/invoices/same-payment', () => ({ askSamePayment: vi.fn(async () => ({ ok: true, beside: null })) }))
vi.mock('@/lib/payments/orders/signed-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/signed-payment')>()),
  findSignedBankPayment: (...args: unknown[]) => mocks.signed(...args),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: (...args: unknown[]) => mocks.lock(...args) }))
// The year a payment opens (booking-period.ts): none unless a test says.
vi.mock('@/lib/bookkeeping/next-fiscal-year', () => ({
  missingYearAt: (...args: unknown[]) => mocks.yearToOpen(...args),
  openNextFiscalYear: (...args: unknown[]) => mocks.openYear(...args),
}))
vi.mock('@/lib/invoices/duplicate-payment-candidates', () => ({
  findDuplicatePaymentCandidatesForSupplierInvoice: (...args: unknown[]) => mocks.duplicates(...args),
}))
vi.mock('@/lib/invoices/duplicate-guard-history', () => ({
  recordSamePaymentOverride: vi.fn(),
  recordSupplierInvoiceDuplicateGuardBypass: (...args: unknown[]) => mocks.bypass(...args),
}))
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  createSupplierInvoicePaymentEntry: (...args: unknown[]) => mocks.paymentEntry(...args),
  createSupplierInvoiceCashEntry: (...args: unknown[]) => mocks.cashEntry(...args),
}))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  cancelOrphanedPaymentEntry: (...args: unknown[]) => mocks.cancel(...args),
}))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: (...args: unknown[]) => mocks.clear(...args),
}))
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: (...args: unknown[]) => mocks.anchor(...args),
}))
vi.mock('@/lib/invoices/paid-events', () => ({
  emitSupplierInvoicePaidIfSettled: (...args: unknown[]) => mocks.paidEvent(...args),
}))
// The bank matcher's own rule is pinned by
// lib/reconciliation/__tests__/voucher-bank-link.test.ts and, on real Postgres,
// by tests/pg/paid-invoice-meets-open-bank-row.pg.test.ts.
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToVoucher: (...args: unknown[]) => mocks.link(...args),
}))
vi.mock('@/lib/supplier-invoices/registration-first', () => ({
  planRegistrationBeforeSettlement: (...args: unknown[]) => mocks.planRegistration(...args),
  bookRegistrationBeforeSettlement: (...args: unknown[]) => mocks.bookRegistration(...args),
}))

import { postingPort } from '@/lib/posting/port'
import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import { askSamePayment } from '@/lib/invoices/same-payment'
import { recordSamePaymentOverride } from '@/lib/invoices/duplicate-guard-history'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  supplierSettlementInput,
  type SettleableSupplierInvoice,
  type SupplierSettlementInput,
} from '../settle-supplier-payment'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as unknown as Logger
const USER_ACTOR = { user_id: 'user-1', actor_type: 'user' as const }
/** A payment the invoice holds, as askSamePayment names it. */
const RECORDED = {
  journal_entry_id: 'je-1',
  voucher: 'E7',
  payment_date: '2026-05-12',
  amount: 400,
  currency: 'SEK',
  recorded_at: '2026-05-12T09:00:00Z',
}

function invoice(overrides: Record<string, unknown> = {}): SettleableSupplierInvoice {
  return makeSupplierInvoice({
    id: 'si-1',
    status: 'partially_paid',
    currency: 'SEK',
    total: 2440,
    paid_amount: 1440,
    remaining_amount: 1000,
    registration_journal_entry_id: 'je-reg',
    supplier: makeSupplier({ name: 'Leverantör AB' }),
    items: [],
    ...overrides,
  }) as unknown as SettleableSupplierInvoice
}

function client() {
  const mock = createQueuedMockSupabase()
  return { ...mock, ctx: { supabase: mock.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log } }
}

async function plan(si: SettleableSupplierInvoice, input: SupplierSettlementInput, accountingMethod = 'accrual') {
  const db = client()
  db.enqueue({ data: { accounting_method: accountingMethod, last_supplier_payment_account: '1931' } })
  return { db, outcome: await planSupplierSettlement(db.ctx, si, input) }
}

async function planned(si: SettleableSupplierInvoice, input: SupplierSettlementInput) {
  const { db, outcome } = await plan(si, input)
  if (!outcome.ok) throw new Error(`refused: ${outcome.code}`)
  return { db, plan: outcome.plan }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.lock.mockResolvedValue({ locked: false })
  mocks.yearToOpen.mockResolvedValue(null)
  mocks.openYear.mockResolvedValue(false)
  mocks.paymentEntry.mockResolvedValue({ id: 'je-pay' })
  mocks.cashEntry.mockResolvedValue({ id: 'je-cash' })
})

describe('planSupplierSettlement: what every door refuses', () => {
  it('a resultatkonto as the payment account: 3740 would book the payment as income', async () => {
    const { outcome, db } = await plan(invoice(), { paymentAccount: '3740', paymentDate: '2026-05-12' })

    expect(outcome).toEqual({
      ok: false,
      code: 'SI_PAID_ACCOUNT_NOT_ALLOWED',
      details: { payment_account: '3740' },
    })
    expect(db.supabase.from).not.toHaveBeenCalled()
  })

  it('a payment the books already hold, naming its verifikat', async () => {
    const refusal = { code: 'VOUCHER_POSTED_NOT_LINKED' as const, details: { journal_entry_id: 'je-1', voucher: 'A7', invoice_id: 'si-1' } }
    vi.mocked(unlinkedVerifikatRefusal).mockResolvedValueOnce(refusal)
    const { outcome } = await plan(invoice(), { paymentDate: '2026-05-12' })
    expect(outcome).toEqual({ ok: false, ...refusal })
    expect(vi.mocked(unlinkedVerifikatRefusal).mock.calls[0].slice(1)).toEqual(['company-1', ['si-1'], 'supplier_payment'])
  })

  it('a payment while the books cannot be read', async () => {
    vi.mocked(unlinkedVerifikatRefusal).mockRejectedValueOnce(new Error('timeout'))
    const { outcome } = await plan(invoice(), { paymentDate: '2026-05-12' })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_PAID_FAILED' })
  })

  it('a payment of the same amount and date the invoice holds, whatever force says, and before the remainder is asked', async () => {
    const refusal = { code: 'PAYMENT_ALREADY_RECORDED' as const, details: { ...RECORDED, invoice_id: 'si-1' } }
    vi.mocked(askSamePayment).mockResolvedValueOnce({ ok: false, ...refusal })
    const { outcome } = await plan(invoice(), { amount: 1500, force: true, expectedJournalEntryId: 'je-seen', paymentDate: '2026-05-12' })
    expect(outcome).toEqual({ ok: false, ...refusal })
    expect(vi.mocked(askSamePayment).mock.calls[0].slice(1)).toEqual([
      'company-1',
      { side: 'supplier', invoiceId: 'si-1', currency: 'SEK', amount: 1500, paymentDate: '2026-05-12' },
      'je-seen',
    ])
  })

  it('a stated amount while the payments the invoice holds cannot be read', async () => {
    vi.mocked(askSamePayment).mockRejectedValueOnce(new Error('timeout'))
    const { outcome } = await plan(invoice(), { amount: 400, paymentDate: '2026-05-12' })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_PAID_FAILED' })
  })

  it('refuses every class from 3 to 8, and a class-9 account', async () => {
    for (const account of ['3001', '4010', '5410', '6570', '7010', '8410', '9000']) {
      expect((await plan(invoice(), { paymentAccount: account, paymentDate: '2026-05-12' })).outcome).toMatchObject({
        ok: false,
        code: 'SI_PAID_ACCOUNT_NOT_ALLOWED',
      })
    }
  })

  it('refuses 2440 itself: crediting the debt it clears leaves it open on a paid invoice', async () => {
    expect((await plan(invoice(), { paymentAccount: '2440', paymentDate: '2026-05-12' })).outcome).toMatchObject({
      ok: false,
      code: 'SI_PAID_ACCOUNT_NOT_ALLOWED',
    })
  })

  it('refuses the balance-sheet accounts another flow keeps: kundfordringar, moms, årets resultat', async () => {
    for (const account of ['1510', '2611', '2641', '2650', '2099', '2069']) {
      expect((await plan(invoice(), { paymentAccount: account, paymentDate: '2026-05-12' })).outcome).toMatchObject({
        ok: false,
        code: 'SI_PAID_ACCOUNT_NOT_ALLOWED',
      })
    }
  })

  it('refuses a resultatkonto sent beside edited rows: the dashboard keeps it as the next default', async () => {
    const { outcome, db } = await plan(invoice(), {
      paymentAccount: '3740',
      paymentDate: '2026-05-12',
      lines: [
        { account_number: '2440', debit_amount: 1000, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ],
    })

    expect(outcome).toMatchObject({ ok: false, code: 'SI_PAID_ACCOUNT_NOT_ALLOWED' })
    expect(db.supabase.from).not.toHaveBeenCalled()
  })

  it('takes any balance-sheet account: bank, the tax account, and a debt when someone else paid', async () => {
    for (const account of ['1930', '1910', '1630', '1686', '2893', '2018', '2820', '2890']) {
      const { outcome } = await plan(invoice(), { paymentAccount: account, paymentDate: '2026-05-12' })
      expect(outcome).toMatchObject({ ok: true, plan: { paymentAccount: account } })
    }
  })

  it('edited rows still name any account: an ackord settles 2440 against 3995', async () => {
    const db = client()
    db.enqueue({ data: { accounting_method: 'accrual', last_supplier_payment_account: '1931' } })
    db.enqueue({ data: [{ account_number: '2440' }, { account_number: '3995' }] })
    db.enqueue({ data: [{ id: 'fp-1' }] })

    const outcome = await planSupplierSettlement(db.ctx, invoice(), {
      paymentDate: '2026-05-12',
      lines: [
        { account_number: '2440', debit_amount: 1000, credit_amount: 0 },
        { account_number: '3995', debit_amount: 0, credit_amount: 1000 },
      ],
    })

    expect(outcome).toMatchObject({ ok: true, plan: { linesPeriodId: 'fp-1', newStatus: 'paid' } })
  })

  it('edited rows dated in the year after the latest one: the plan opens nothing, the payment is booked in the year it opens', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T10:00:00Z') })
    const YEAR = { start: '2027-01-01', end: '2027-12-31' }
    mocks.lock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })
    mocks.yearToOpen.mockResolvedValue(YEAR)
    const db = client()
    db.enqueue({ data: { accounting_method: 'accrual', last_supplier_payment_account: '1931' } })
    db.enqueue({ data: [{ account_number: '2440' }, { account_number: '1930' }] })
    db.enqueue({ data: [] }) // no year on the payment date
    const input = {
      paymentDate: '2027-01-04',
      lines: [
        { account_number: '2440', debit_amount: 1000, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ],
    }

    const outcome = await planSupplierSettlement(db.ctx, invoice(), input)

    expect(outcome).toEqual({ ok: true, plan: expect.objectContaining({ linesPeriodId: '' }) })
    expect(mocks.openYear).not.toHaveBeenCalled()
    if (!outcome.ok) return
    mocks.openYear.mockResolvedValue(true)
    db.enqueue({ data: [] })
    db.enqueue({ data: [{ id: 'fp-2027' }] }) // the year just opened
    const post = vi.spyOn(postingPort, 'postJournalEntry').mockRejectedValue(new Error('stop here'))
    await bookSupplierSettlement(db.ctx, outcome.plan, USER_ACTOR)
    vi.useRealTimers()
    expect(post.mock.calls[0][0].input).toMatchObject({ fiscal_period_id: 'fp-2027', entry_date: '2027-01-04' })
    post.mockRestore()
  })

  it('an amount above what is owed: 1500 on a remaining 1000 clears nothing', async () => {
    const { outcome, db } = await plan(invoice(), { amount: 1500, paymentDate: '2026-05-12' })

    expect(outcome).toEqual({
      ok: false,
      code: 'MATCH_SI_AMOUNT_EXCEEDS_REMAINING',
      details: { transaction_amount: 1500, remaining_amount: 1000, excess: 500 },
    })
    expect(db.supabase.from).not.toHaveBeenCalled()
  })

  it('takes the half öre a rounded amount can carry, never a whole one', async () => {
    expect((await plan(invoice(), { amount: 1000.004, paymentDate: '2026-05-12' })).outcome).toMatchObject({ ok: true })
    expect((await plan(invoice(), { amount: 1000.01, paymentDate: '2026-05-12' })).outcome).toMatchObject({
      ok: false,
      code: 'MATCH_SI_AMOUNT_EXCEEDS_REMAINING',
    })
  })

  it('a whole-krona amount above an öre total: öre belong on 3740 in the rows, not on 2440', async () => {
    const { outcome } = await plan(invoice({ total: 533.75, paid_amount: 0, remaining_amount: 533.75 }), {
      amount: 534,
      paymentDate: '2026-05-12',
    })
    expect(outcome).toMatchObject({ ok: false, code: 'MATCH_SI_AMOUNT_EXCEEDS_REMAINING' })
  })

  it('a credit note', async () => {
    const { outcome } = await plan(invoice({ is_credit_note: true, status: 'registered' }), { amount: 500 })
    expect(outcome).toEqual({ ok: false, code: 'SI_PAID_NOT_PAYABLE', details: { reason: 'credit_note' } })
  })

  it.each(['paid', 'credited', 'reversed'])('an invoice already %s', async (status) => {
    const { outcome } = await plan(invoice({ status }), {})
    expect(outcome).toEqual({ ok: false, code: 'SI_PAID_ALREADY', details: { current_status: status } })
  })

  it('a status that was never payable', async () => {
    const { outcome } = await plan(invoice({ status: 'draft' }), {})
    expect(outcome).toEqual({ ok: false, code: 'SI_PAID_NOT_PAYABLE', details: { current_status: 'draft' } })
  })

  it('a payment date ahead of today', async () => {
    const { outcome } = await plan(invoice(), { paymentDate: '2099-01-01' })
    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_DATE_IN_FUTURE', details: { attempted: '2099-01-01' } })
  })

  it('a signed bank payment, force or no force: the bank still pays it', async () => {
    mocks.signed.mockResolvedValueOnce({ id: 'order-1', status: 'accepted', requested_execution_date: '2026-10-30' })

    const { outcome } = await plan(invoice(), { force: true, paymentDate: '2026-05-12' })

    expect(outcome).toEqual({
      ok: false,
      code: 'SI_BANK_PAYMENT_UNDER_WAY',
      details: { payment_order_id: 'order-1', payment_order_status: 'accepted', requested_execution_date: '2026-10-30' },
    })
  })

  it('a locked period, before the registration or the voucher', async () => {
    mocks.lock.mockResolvedValueOnce({ locked: true, reason: 'period_is_closed', fiscal_period_id: 'fp-1' })

    const { outcome } = await plan(invoice(), { paymentDate: '2026-05-12' })

    expect(outcome).toEqual({
      ok: false,
      code: 'SI_PAID_PERIOD_LOCKED',
      details: { reason: 'period_is_closed', fiscal_period_id: 'fp-1', payment_date: '2026-05-12' },
    })
    expect(mocks.planRegistration).not.toHaveBeenCalled()
  })

  it('kontantmetoden: a partial of a never-booked invoice, the cash entry books all of it', async () => {
    const { outcome } = await plan(
      invoice({
        registration_journal_entry_id: null, paid_amount: 0, total: 1000,
        items: [{ id: 'item-1', account_number: '5410', line_total: 1000, vat_rate: 0, vat_amount: 0 }],
      }),
      { amount: 400, paymentDate: '2026-05-12' },
      'cash',
    )
    expect(outcome).toMatchObject({ ok: false, code: 'SI_CASH_PARTIAL_UNSUPPORTED' })
  })

  // The cash entry books the purchase from the rows: with none it had no
  // amounts, and the engine refused it only at posting.
  it('kontantmetoden: a never-booked invoice without rows, the cash entry would book no amounts', async () => {
    const { outcome } = await plan(
      invoice({ registration_journal_entry_id: null, paid_amount: 0, total: 1000, items: [] }),
      { paymentDate: '2026-05-12' },
      'cash',
    )
    expect(outcome).toEqual({ ok: false, code: 'SI_CASH_NO_ROWS', details: { reason: 'no_rows' } })
    expect(mocks.planRegistration).not.toHaveBeenCalled()
    expect(mocks.cashEntry).not.toHaveBeenCalled()
  })

  it('kontantmetoden: a partial of an invoice without rows is told about the rows first, as the bank match tells it', async () => {
    const { outcome } = await plan(
      invoice({ registration_journal_entry_id: null, paid_amount: 0, total: 1000, items: [] }),
      { amount: 400, paymentDate: '2026-05-12' },
      'cash',
    )
    expect(outcome).toMatchObject({ ok: false, code: 'SI_CASH_NO_ROWS' })
  })

  it('kontantmetoden: edited rows pay a never-booked invoice without rows', async () => {
    const db = client()
    db.enqueue({ data: { accounting_method: 'cash', last_supplier_payment_account: '1931' } })
    db.enqueue({ data: [{ account_number: '6540' }, { account_number: '1930' }] })
    db.enqueue({ data: [{ id: 'fp-1' }] })

    const outcome = await planSupplierSettlement(
      db.ctx,
      invoice({ registration_journal_entry_id: null, paid_amount: 0, total: 1000, remaining_amount: 1000, items: [] }),
      {
        paymentDate: '2026-05-12',
        lines: [
          { account_number: '6540', debit_amount: 1000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
        ],
      },
    )

    expect(outcome).toMatchObject({ ok: true, plan: { useCashEntry: true, newStatus: 'paid' } })
  })

  it('edited rows that do not balance', async () => {
    const { outcome } = await plan(invoice(), {
      paymentDate: '2026-05-12',
      lines: [
        { account_number: '2440', debit_amount: 1000, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 900 },
      ],
    })
    expect(outcome).toMatchObject({ ok: false, code: 'INVOICE_PAID_LINES_UNBALANCED' })
  })
})

describe('planSupplierSettlement: the plan', () => {
  it('the rest of a part-paid invoice settles it', async () => {
    const { plan: p } = await planned(invoice(), { paymentDate: '2026-05-12' })
    expect(p).toMatchObject({
      paymentAmount: 1000,
      newPaidAmount: 2440,
      newRemaining: 0,
      newStatus: 'paid',
      paidAt: '2026-05-12T12:00:00Z',
      clearingSek: 1000,
      useCashEntry: false,
      lastPaymentAccount: '1931',
    })
  })

  it('with no account named the plan credits the primary bank account, not the last-used one', async () => {
    const db = client()
    db.enqueue({ data: { accounting_method: 'accrual', last_supplier_payment_account: '1931' } })
    db.enqueue({ data: { id: 'ca-1', ledger_account: '1941', enabled: true, currency: 'SEK' } })
    const outcome = await planSupplierSettlement(db.ctx, invoice(), { paymentDate: '2026-05-12' })
    expect(outcome.ok && outcome.plan.paymentAccount).toBe('1941')
  })

  it('a named account is credited as named, with no read of the cash accounts', async () => {
    const { db, plan: p } = await planned(invoice(), { paymentDate: '2026-05-12', paymentAccount: '2893' })
    expect(p.paymentAccount).toBe('2893')
    expect(db.supabase.from).not.toHaveBeenCalledWith('cash_accounts')
  })

  it('a part payment leaves the rest open and no paid_at', async () => {
    const { plan: p } = await planned(invoice(), { amount: 400, paymentDate: '2026-05-12' })
    expect(p).toMatchObject({ newPaidAmount: 1840, newRemaining: 600, newStatus: 'partially_paid', paidAt: null })
  })

  it('the duplicate guard is the last word, on a full settlement only', async () => {
    mocks.duplicates.mockResolvedValueOnce([{ id: 'tx-1' }])
    expect((await plan(invoice(), { paymentDate: '2026-05-12' })).outcome).toEqual({
      ok: false,
      code: 'SI_PAID_LIKELY_DUPLICATE',
      details: { candidates: [{ id: 'tx-1' }] },
    })

    vi.clearAllMocks()
    await planned(invoice(), { amount: 400, paymentDate: '2026-05-12' })
    expect(mocks.duplicates).not.toHaveBeenCalled()
  })

  it('force overrides the guard only where the guard had something to say', async () => {
    expect((await planned(invoice(), { force: true, paymentDate: '2026-05-12' })).plan.overridesDuplicateGuard).toBe(true)
    expect(mocks.duplicates).not.toHaveBeenCalled()
    expect((await planned(invoice(), { force: true, amount: 400, paymentDate: '2026-05-12' })).plan.overridesDuplicateGuard).toBe(false)
  })

  it('an agent\'s proposal: a part payment is asked about too, and force keeps the rows it overrides for the approver', async () => {
    const row = { id: 'tx-1' }
    mocks.duplicates.mockResolvedValueOnce([row]).mockResolvedValueOnce([row])
    const { outcome } = await plan(invoice(), { proposal: true, amount: 400, paymentDate: '2026-05-12' })
    expect(outcome).toMatchObject({ ok: false, code: 'SI_PAID_LIKELY_DUPLICATE' })
    const forced = await planned(invoice(), { proposal: true, force: true, amount: 400, paymentDate: '2026-05-12' })
    expect(forced.plan).toMatchObject({ overridesDuplicateGuard: true, overriddenBankRows: [row] })
  })

  it('neither question is asked of rows that are only shown, nor the same payment of all that is left', async () => {
    await planned(invoice(), { amount: 400, rowsOnly: true, paymentDate: '2026-05-12' })
    await planned(invoice(), { rowsOnly: true, paymentDate: '2026-05-12' })
    expect(mocks.duplicates).not.toHaveBeenCalled()
    mocks.duplicates.mockResolvedValueOnce([])
    await planned(invoice(), { paymentDate: '2026-05-12' })
    expect(mocks.duplicates).toHaveBeenCalledTimes(1)
    expect(askSamePayment).not.toHaveBeenCalled()
  })

  it('writes nothing', async () => {
    const { db } = await planned(invoice(), { paymentDate: '2026-05-12' })
    for (const method of ['insert', 'update', 'delete']) expect(db.findCalls('supplier_invoices', method)).toEqual([])
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
    expect(mocks.bookRegistration).not.toHaveBeenCalled()
  })
})

describe('bookSupplierSettlement: one write path', () => {
  async function book(input: SupplierSettlementInput = { paymentDate: '2026-05-12' }, si = invoice()) {
    const { plan: p } = await planned(si, input)
    const db = client()
    return { db, book: (replies: Array<{ data?: unknown; error?: unknown }>) => {
      replies.forEach((r) => db.enqueue(r as never))
      return bookSupplierSettlement(db.ctx, p, USER_ACTOR)
    } }
  }

  it('books the voucher, then the row, then the status, and only then what follows', async () => {
    const { db, book: run } = await book()

    const result = await run([{ data: { id: 'pay-1' } }, { data: [{ id: 'si-1' }] }])

    expect(result).toMatchObject({ ok: true, newStatus: 'paid', newPaidAmount: 2440, newRemaining: 0, journalEntryId: 'je-pay' })
    expect((db.supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toEqual([
      'supplier_invoice_payments',
      'supplier_invoices',
    ])
    expect(db.findCalls('supplier_invoice_payments', 'insert')[0][0]).toMatchObject({
      amount: 1000,
      journal_entry_id: 'je-pay',
      link_basis: 'user_created',
    })
    expect(db.findCalls('supplier_invoices', 'update')[0][0]).toEqual({
      status: 'paid',
      remaining_amount: 0,
      paid_amount: 2440,
      paid_at: '2026-05-12T12:00:00Z',
      payment_journal_entry_id: 'je-pay',
    })
    // The compare-and-set: a part payment since the plan read the invoice loses too.
    expect(db.findCalls('supplier_invoices', 'eq')).toContainEqual(['paid_amount', 1440])
    expect(mocks.clear).toHaveBeenCalledWith(expect.anything(), 'company-1', 'supplier_invoice', 'si-1')
    expect(mocks.anchor).toHaveBeenCalledWith(expect.anything(), 'company-1', 'si-1')
    expect(mocks.paidEvent).toHaveBeenCalledWith(
      expect.objectContaining({ newStatus: 'paid', paymentAmount: 1000, supplierInvoice: expect.objectContaining({ status: 'paid', paid_amount: 2440, remaining_amount: 0 }) }),
    )
    expect(mocks.cancel).not.toHaveBeenCalled()
  })

  it('a row that cannot be written: the voucher is cancelled and the invoice never moved', async () => {
    const { db, book: run } = await book()

    const result = await run([{ data: null, error: { message: 'insert failed' } }])

    expect(result).toEqual({ ok: false, code: 'SI_PAID_FAILED', details: { reason: 'payment_record_insert_failed' } })
    expect(mocks.cancel).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1', 'je-pay',
      'Automatiskt makulerad: betalningspost kunde inte registreras',
    )
    expect(db.findCalls('supplier_invoices', 'update')).toEqual([])
    expect(mocks.paidEvent).not.toHaveBeenCalled()
  })

  it('a lost race: the voucher goes first, then the row, and the winner stands', async () => {
    const { db, book: run } = await book()

    const result = await run([{ data: { id: 'pay-1' } }, { data: [] }, { data: null }])

    expect(result).toEqual({ ok: false, code: 'SI_PAID_ALREADY', details: { reason: 'race' } })
    expect(mocks.cancel).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1', 'je-pay',
      'Automatiskt makulerad: dubblettbokning förhindrad av samtidighetsskydd',
    )
    expect(db.findCalls('supplier_invoice_payments', 'delete')).toHaveLength(1)
    expect(mocks.paidEvent).not.toHaveBeenCalled()
    expect(mocks.clear).not.toHaveBeenCalled()
  })

  it('an invoice moved to another supplier since the plan read it: the payment named the old one, so nothing of it stays', async () => {
    const { db, book: run } = await book({ paymentDate: '2026-05-12' }, invoice({ supplier_id: 'supplier-old' }))

    // The row, the compare-and-set that matches nothing, the invoice where it stands now, the row's delete.
    const result = await run([{ data: { id: 'pay-1' } }, { data: [] }, { data: { supplier_id: 'supplier-new' } }, { data: null }])

    expect(result).toEqual({
      ok: false,
      code: 'SI_SUPPLIER_CHANGED',
      details: { supplier_id: 'supplier-new', planned_supplier_id: 'supplier-old' },
    })
    // The compare-and-set holds the supplier the payment verifikat names.
    expect(db.findCalls('supplier_invoices', 'eq')).toContainEqual(['supplier_id', 'supplier-old'])
    expect(mocks.cancel).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'user-1', 'je-pay',
      'Automatiskt makulerad: fakturan bytte leverantör medan betalningen bokades',
    )
    expect(db.findCalls('supplier_invoice_payments', 'delete')).toHaveLength(1)
    expect(mocks.paidEvent).not.toHaveBeenCalled()
  })

  it('a failed status update: the same way out', async () => {
    const { db, book: run } = await book()

    const result = await run([{ data: { id: 'pay-1' } }, { data: null, error: { message: 'update failed' } }, { data: null }])

    expect(result).toEqual({ ok: false, code: 'SI_PAID_FAILED', details: { reason: 'si_update_failed' } })
    expect(mocks.cancel).toHaveBeenCalledTimes(1)
    expect(db.findCalls('supplier_invoice_payments', 'delete')).toHaveLength(1)
  })

  // This door names no bank row, so the payment verifikat asks the bank
  // matcher for the row the feed brought in already. Without it the row stayed
  // under Att bokföra beside the verifikat that books it.
  it('the payment verifikat meets its open bank row: the account credited, on the payment date', async () => {
    const { db, book: run } = await book({ paymentDate: '2026-05-12', paymentAccount: '1931' })

    const result = await run([{ data: { id: 'pay-1' } }, { data: [{ id: 'si-1' }] }])

    expect(result).toMatchObject({ ok: true, journalEntryId: 'je-pay' })
    expect(mocks.link).toHaveBeenCalledTimes(1)
    expect(mocks.link).toHaveBeenCalledWith(
      db.supabase,
      'company-1',
      'user-1',
      { journalEntryId: 'je-pay', entryDate: '2026-05-12', lines: [{ account_number: '1931' }] },
      log,
    )
  })

  it('an overridden duplicate guard still asks for the bank row: the override answers a warning, and the link books nothing', async () => {
    const forced = await book({ paymentDate: '2026-05-12', force: true, paymentAccount: '1931' })

    const result = await forced.book([{ data: { id: 'pay-1' } }, { data: [{ id: 'si-1' }] }])

    expect(result).toMatchObject({ ok: true, journalEntryId: 'je-pay' })
    expect(mocks.bypass).toHaveBeenCalledTimes(1)
    expect(mocks.link).toHaveBeenCalledTimes(1)
    // The override's record reads the candidates the caller was shown: it is
    // written before the link takes one of them out of the open rows.
    expect(mocks.bypass.mock.invocationCallOrder[0]).toBeLessThan(mocks.link.mock.invocationCallOrder[0])
  })

  it('a verifikat that was cancelled meets no bank row', async () => {
    const lostRace = await book()
    await lostRace.book([{ data: { id: 'pay-1' } }, { data: [] }, { data: null }])
    const noRow = await book()
    await noRow.book([{ data: null, error: { message: 'insert failed' } }])

    expect(mocks.cancel).toHaveBeenCalledTimes(2)
    expect(mocks.link).not.toHaveBeenCalled()
  })

  it('a helper that posts nothing: no row, no status', async () => {
    mocks.paymentEntry.mockResolvedValue(null)
    const { db, book: run } = await book()

    expect(await run([])).toEqual({ ok: false, code: 'SI_PAID_FAILED', details: { reason: 'no_journal_entry_created' } })
    expect(db.supabase.from).not.toHaveBeenCalled()
  })

  it('names a registration it booked first when the payment then fails: that verifikat stands', async () => {
    mocks.bookRegistration.mockResolvedValueOnce({ ok: true, journalEntryId: 'je-reg-new', bookedHere: true, warnings: [] })
    const { book: run } = await book()

    expect(await run([{ data: null, error: { message: 'insert failed' } }])).toEqual({
      ok: false,
      code: 'SI_PAID_FAILED',
      details: { reason: 'payment_record_insert_failed', registration_journal_entry_id: 'je-reg-new' },
    })
  })

  it('a refused registration refuses the payment before any voucher', async () => {
    mocks.bookRegistration.mockResolvedValueOnce({ ok: false, code: 'SI_BOOK_FAILED', details: { registration_first: true } })
    const { book: run } = await book()

    expect(await run([])).toMatchObject({ ok: false, code: 'SI_BOOK_FAILED' })
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
  })

  it('kontantmetoden books the cash entry with the SEK that left the account', async () => {
    const si = invoice({
      registration_journal_entry_id: null, currency: 'USD', paid_amount: 0, total: 1000,
      items: [{ id: 'item-1', account_number: '5410', line_total: 1000, vat_rate: 0, vat_amount: 0 }],
    })
    const { outcome } = await plan(si, { paymentDate: '2026-05-12', amountSek: 9500 }, 'cash')
    if (!outcome.ok) throw new Error(outcome.code)
    const db = client()
    db.enqueue({ data: { id: 'pay-1' } })
    db.enqueue({ data: [{ id: 'si-1' }] })

    await bookSupplierSettlement(db.ctx, outcome.plan, USER_ACTOR)

    expect(mocks.cashEntry).toHaveBeenCalledTimes(1)
    expect(mocks.cashEntry.mock.calls[0][9]).toBe(9500)
    expect(mocks.paymentEntry).not.toHaveBeenCalled()
  })

  it('the override goes in the behandlingshistorik once the voucher exists, a partial has none', async () => {
    const forced = await book({ paymentDate: '2026-05-12', force: true, paymentAccount: '1931' })
    await forced.book([{ data: { id: 'pay-1' } }, { data: [{ id: 'si-1' }] }])
    expect(mocks.bypass).toHaveBeenCalledTimes(1)
    expect(mocks.bypass.mock.calls[0][1]).toMatchObject({
      journalEntryId: 'je-pay',
      paymentAmount: 1000,
      paymentAccount: '1931',
      actor: USER_ACTOR,
    })

    vi.clearAllMocks()
    mocks.paymentEntry.mockResolvedValue({ id: 'je-pay' })
    const partial = await book({ paymentDate: '2026-05-12', force: true, amount: 400 })
    await partial.book([{ data: { id: 'pay-1' } }, { data: [{ id: 'si-1' }] }])
    expect(mocks.bypass).not.toHaveBeenCalled()
  })

  it('a payment booked beside one of the same amount and date is recorded with the verifikat that was seen', async () => {
    vi.mocked(askSamePayment).mockResolvedValueOnce({ ok: true, beside: RECORDED })
    const another = await book({ paymentDate: '2026-05-12', amount: 400, paymentAccount: '1931', expectedJournalEntryId: 'je-1' })
    await another.book([{ data: { id: 'pay-2' } }, { data: [{ id: 'si-1' }] }])
    expect(vi.mocked(recordSamePaymentOverride).mock.calls).toEqual([
      [
        expect.objectContaining({
          side: 'supplier',
          companyId: 'company-1',
          invoice: expect.objectContaining({ id: 'si-1', currency: 'SEK' }),
          paymentAmount: 400,
          paymentDate: '2026-05-12',
          paymentAccount: '1931',
          journalEntryId: 'je-pay',
          actor: USER_ACTOR,
          beside: RECORDED,
        }),
      ],
    ])

    vi.clearAllMocks()
    mocks.paymentEntry.mockResolvedValue({ id: 'je-pay' })
    const alone = await book({ paymentDate: '2026-05-12', amount: 400 })
    await alone.book([{ data: { id: 'pay-1' } }, { data: [{ id: 'si-1' }] }])
    expect(recordSamePaymentOverride).not.toHaveBeenCalled()
  })
})

describe('supplierSettlementInput', () => {
  it('reads a request body the way both POST doors do', () => {
    expect(
      supplierSettlementInput({ amount: 100, payment_date: '2026-05-12', amount_sek: 90, payment_account: '1931', notes: 'n', force: true }),
    ).toEqual({
      amount: 100,
      paymentDate: '2026-05-12',
      amountSek: 90,
      exchangeRateDifference: undefined,
      paymentAccount: '1931',
      lines: undefined,
      notes: 'n',
      force: true,
    })
  })
})
