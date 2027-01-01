/**
 * A payout of utlägg asks whether a verifikat already books the transfer, at
 * every door that books one, through the bank rows' own check
 * (lib/transactions/booking-duplicate-detection.ts). The detector runs here;
 * only the payout RPC is replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createGatewaySupabase, type GatewayRequest } from '@/tests/gateway-supabase'
import { createLogger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'

const createPayoutBatchMock = vi.hoisted(() => vi.fn())
const auditInsertMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/expenses/expense-claims-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/expenses/expense-claims-service')>()),
  createPayoutBatch: (...args: unknown[]) => createPayoutBatchMock(...args),
}))
vi.mock('@/lib/transactions/inbox-underlag', () => ({ propagateUnderlagForBookedTransaction: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: (table: string) => ({ insert: (row: unknown) => auditInsertMock(table, row) }) }),
}))

import { bookExpensePayoutOrderDebit } from '../bank-payment-debit'
import { matchExpensePayout, recordExpensePayout } from '../expense-claim-actions'

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const COMPANY = id(1)
const USER = id(2)
const BANK = id(11)
const OTHER_BANK = id(12)
const ROW = id(21)
const BOOKED_ROW = id(22)
const ENTRY = id(31)
const CLAIMS = [id(41), id(42)]
const ORDER = id(51)
const DAY = '2026-11-14'

const claim = (n: number, amount: number, over: Row = {}): Row => ({
  id: id(n), company_id: COMPANY, status: 'registered', employee_id: null, claimant_name: 'Anna', liability_account: '2893',
  amount_sek: amount, journal_entry_id: id(n + 100), entry: { status: 'posted' }, ...over,
})
const bankRow = (rowId: string, over: Row = {}): Row => ({
  id: rowId, company_id: COMPANY, date: DAY, amount: -1500, currency: 'SEK', amount_sek: null, exchange_rate: null, description: 'Överföring',
  cash_account_id: BANK, journal_entry_id: null, is_booked: false, is_ignored: false, external_id: null, import_source: 'manual',
  bank_connection_id: null, provider_transaction_id: null, bank_file_import_id: null, balance_after: null, transaction_voucher_links: [], ...over,
})
/** The transfer booked from its bank row, debt against bank, without the claims. */
const bookedRow = (over: Row = {}) => bankRow(BOOKED_ROW, { journal_entry_id: ENTRY, is_booked: true, ...over })
const entry = (over: Row = {}): Row => ({
  id: ENTRY, company_id: COMPANY, entry_date: DAY, description: 'Utbetalning', voucher_series: 'A', voucher_number: 153, status: 'posted',
  source_type: 'manual', source_id: null, bank_booking_context: null, ...over,
})
const credit: Row = { id: id(32), journal_entry_id: ENTRY, account_number: '1930', debit_amount: 0, credit_amount: 1500 }

const BOOKS: Tables = {
  cash_accounts: [
    { id: BANK, company_id: COMPANY, ledger_account: '1930', currency: 'SEK' },
    { id: OTHER_BANK, company_id: COMPANY, ledger_account: '1940', currency: 'SEK' },
  ],
  expense_claims: [claim(41, 1000), claim(42, 500)],
  chart_of_accounts: ['1930', '2893'].map((account_number) => ({ company_id: COMPANY, account_number, is_active: true })),
  fiscal_periods: [{ id: id(61), company_id: COMPANY, period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }],
  company_settings: [{ company_id: COMPANY, bookkeeping_locked_through: null }],
  transactions: [bankRow(ROW)],
  payment_orders: [{
    id: ORDER, company_id: COMPANY, purpose: 'expense_payout', amount: 1500, cash_account_id: BANK, matched_transaction_id: ROW,
    payee_name: 'Anna', reference: 'Utlägg', user_id: USER,
  }],
  payment_order_expense_claims: CLAIMS.map((expense_claim_id) => ({ company_id: COMPANY, payment_order_id: ORDER, expense_claim_id })),
}
/** The transfer is in the books already, by its own bank row. */
const BY_ROW: Tables = { transactions: [bankRow(ROW), bookedRow()], journal_entries: [entry({ source_type: 'bank_transaction', source_id: BOOKED_ROW })], journal_entry_lines: [credit] }
/** The same, booked by hand with no bank row. */
const BY_HAND: Tables = { journal_entries: [entry()], journal_entry_lines: [credit] }

/** An older verifikat that has repaid the claims, as expense_payout_already_booked answers. */
const OLDER = id(33)
const older = (): Row[] => [{ journal_entry_id: OLDER, entry_date: '2026-10-02', voucher_series: 'A', voucher_number: 98, description: 'Återbetalning', amount_sek: '1500.00' }]
const olderAsked = vi.fn<(args: Record<string, unknown>) => unknown>()

const books = (over: Tables = {}, refuse?: (request: GatewayRequest) => boolean) =>
  createGatewaySupabase(
    { ...BOOKS, ...over },
    {
      refuse,
      rpc: {
        expense_claim_bank_payments: () => [],
        expense_claims_paid_by_own_verifikat: () => [],
        expense_payout_already_booked: (args) => olderAsked(args),
      },
    },
  )

/** The bank rows of the days around the transfer cannot be read. */
const UNREAD = (r: GatewayRequest) => r.table === 'transactions' && r.url.includes('date=gte')

const PAID = { ok: true, batch_id: id(71), journal_entry_id: id(72), voucher_number: 173, total_sek: 1500, claim_count: 2 }
const SEEN = { force: true, expected_duplicate_journal_entry_id: ENTRY }
type Seen = Partial<typeof SEEN>

type Books = ReturnType<typeof books>
const ctx = ({ supabase }: Books) => ({ supabase: supabase as SupabaseClient, companyId: COMPANY, userId: USER, log: createLogger('test') }) as OperationContext
const doors = {
  'the payout recorded by hand': (db: Books, seen: Seen = {}, dryRun = false) =>
    recordExpensePayout(ctx(db), { claim_ids: CLAIMS, payout_date: DAY, cash_account: '1930', ...seen }, { dryRun }),
  'the bank row matched to the claims': (db: Books, seen: Seen = {}, dryRun = false) =>
    matchExpensePayout(ctx(db), { transaction_id: ROW, claim_ids: CLAIMS, ...seen }, { dryRun }),
}
const orderDebit = ({ supabase }: Books) =>
  bookExpensePayoutOrderDebit(supabase, { order: { id: ORDER, company_id: COMPANY }, transaction: { id: ROW }, log: createLogger('test') })

beforeEach(() => {
  vi.clearAllMocks()
  createPayoutBatchMock.mockResolvedValue(PAID)
  auditInsertMock.mockResolvedValue({ error: null })
  olderAsked.mockReturnValue([])
})

describe.each(Object.entries(doors))('%s', (_name, pay) => {
  it.each([
    ['its bank row is booked', BY_ROW],
    ['a verifikat without a bank row books it', BY_HAND],
  ])('books nothing when %s, and names the verifikat', async (_how, over) => {
    const outcome = await pay(books(over))
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({
      ok: false,
      code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
      messageSv: expect.stringContaining('A153'),
      messageEn: expect.stringContaining('A153'),
      details: { candidate: { journal_entry_id: ENTRY, voucher_label: 'A153' } },
    })
  })

  it('says so at the dry run too, where a proposal is staged', async () => {
    expect(await pay(books(BY_ROW), {}, true)).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' })
  })

  it('books a second transfer of the same amount when the person has seen the first, and records it', async () => {
    expect(await pay(books(BY_ROW), SEEN)).toMatchObject({ ok: true, data: { journal_entry_id: PAID.journal_entry_id } })
    expect(createPayoutBatchMock).toHaveBeenCalledTimes(1)
    expect(createPayoutBatchMock.mock.calls[0]![3]).not.toHaveProperty('force')
    expect(auditInsertMock).toHaveBeenCalledWith('audit_log', expect.objectContaining({
      action: 'GUARD_BYPASSED',
      company_id: COMPANY,
      user_id: USER,
      record_id: PAID.batch_id,
      new_state: expect.objectContaining({
        guard: 'expense_payout_duplicate',
        journal_entry_id: PAID.journal_entry_id,
        payment_amount: 1500,
        candidates: [expect.objectContaining({ journal_entry_id: ENTRY })],
      }),
    }))
  })

  it('shows the approver which verifikat a proposal goes past', async () => {
    expect(await pay(books(BY_ROW), SEEN, true)).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { total_sek: 1500, skipped_duplicate_check: { found: [{ journal_entry_id: ENTRY }], unread: false } },
    })
    expect(auditInsertMock).not.toHaveBeenCalled()
  })

  it('does not take the word for another verifikat than the one that was seen', async () => {
    const outcome = await pay(books(BY_ROW), { force: true, expected_duplicate_journal_entry_id: id(99) })
    expect(outcome).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH' })
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
  })

  it('books when nothing else books the transfer', async () => {
    const outcome = await pay(books())
    expect(outcome).toMatchObject({ ok: true })
    expect(outcome).not.toHaveProperty('warnings')
    expect(auditInsertMock).not.toHaveBeenCalled()
  })

  it('does not take a payment from another bank account for this one', async () => {
    expect(await pay(books({ ...BY_ROW, transactions: [bankRow(ROW), bookedRow({ cash_account_id: OTHER_BANK })], journal_entry_lines: [{ ...credit, account_number: '1940' }] }))).toMatchObject({ ok: true })
  })

  it('books and says so when the check cannot be read, but takes no word past it', async () => {
    const unread = () => books({}, UNREAD)
    expect(await pay(unread())).toMatchObject({ ok: true, warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] })
    createPayoutBatchMock.mockClear()
    expect(await pay(unread(), SEEN)).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH' })
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
  })

  it('answers that the claims are paid, not a duplicate, when the same payout is sent twice', async () => {
    const paid = BOOKS.expense_claims!.map((c) => ({ ...c, status: 'paid' }))
    expect(await pay(books({ ...BY_ROW, expense_claims: paid }))).toMatchObject({ ok: false, code: 'EXPENSE_PAYOUT_ALREADY_PAID' })
  })

  it('says what closes a claim that its own verifikat pays, when the payout refuses it', async () => {
    const details = { claim_id: CLAIMS[0], journal_entry_id: id(141) }
    createPayoutBatchMock.mockResolvedValue({ ok: false, code: 'ALREADY_PAID', details })
    expect(await pay(books())).toMatchObject({
      ok: false,
      code: 'EXPENSE_PAYOUT_ALREADY_PAID',
      details,
      messageSv: expect.stringContaining('Markera utlägget som betalt'),
    })
  })
})

describe('an older verifikat that has repaid exactly what the claims are owed', () => {
  const rowAccount = { 'the payout recorded by hand': null, 'the bank row matched to the claims': '1930' }
  const SEEN_OLDER = { force: true, expected_duplicate_journal_entry_id: OLDER }

  describe.each(Object.entries(doors))('%s', (name, pay) => {
    beforeEach(() => {
      olderAsked.mockReturnValue(older())
    })

    it.each([false, true])('is asked about, and nothing is booked (dry run: %s)', async (dryRun) => {
      const account = rowAccount[name as keyof typeof rowAccount]
      expect(await pay(books(), {}, dryRun)).toMatchObject({
        ok: false,
        code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
        messageSv: expect.stringContaining('A98 (2026-10-02)'),
        details: { candidate: { journal_entry_id: OLDER, transaction_id: null, amount: 1500, account_number: account, repaid_debt: true } },
      })
      expect(createPayoutBatchMock).not.toHaveBeenCalled()
      expect(olderAsked).toHaveBeenCalledExactlyOnceWith({
        p_company_id: COMPANY, p_claim_ids: CLAIMS, p_payout_date: DAY, p_cash_account: account, p_user_id: USER,
      })
    })

    it('is gone past on the same word, with the same record and the same line to the approver', async () => {
      expect(await pay(books(), SEEN_OLDER, true)).toMatchObject({
        ok: true,
        preview: { skipped_duplicate_check: { found: [{ journal_entry_id: OLDER, repaid_debt: true }], unread: false } },
      })
      expect(await pay(books(), SEEN_OLDER)).toMatchObject({ ok: true })
      expect(createPayoutBatchMock).toHaveBeenCalledTimes(1)
      expect(auditInsertMock).toHaveBeenCalledExactlyOnceWith('audit_log', expect.objectContaining({
        action: 'GUARD_BYPASSED',
        new_state: expect.objectContaining({
          guard: 'expense_payout_duplicate',
          candidates: [expect.objectContaining({ journal_entry_id: OLDER })],
        }),
      }))
    })

    it('holds the word to the verifikat that was seen', async () => {
      expect(await pay(books(), SEEN)).toMatchObject({
        ok: false,
        code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
        details: { expected_duplicate_journal_entry_id: ENTRY, detected_journal_entry_id: OLDER },
      })
      olderAsked.mockReturnValue([])
      expect(await pay(books(), SEEN_OLDER)).toMatchObject({
        ok: false,
        code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
        details: { detected_journal_entry_id: null },
      })
      expect(createPayoutBatchMock).not.toHaveBeenCalled()
    })

    it('comes after one near the transfer: a person is asked about one verifikat', async () => {
      expect(await pay(books(BY_HAND))).toMatchObject({ details: { candidate: { journal_entry_id: ENTRY } } })
      expect(await pay(books(BY_HAND), SEEN_OLDER)).toMatchObject({
        code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
        details: { detected_journal_entry_id: ENTRY },
      })
      expect(await pay(books(BY_HAND), SEEN)).toMatchObject({ ok: true })
      expect(olderAsked).not.toHaveBeenCalled()
    })

    it('that cannot be read stops no person, but takes no word past it', async () => {
      const unread = () => books({}, (r) => r.table === 'rpc:expense_payout_already_booked')
      expect(await pay(unread())).toMatchObject({ ok: true, warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] })
      createPayoutBatchMock.mockClear()
      expect(await pay(unread(), SEEN_OLDER)).toMatchObject({
        ok: false,
        code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
        details: { detection_failed: true },
      })
      expect(createPayoutBatchMock).not.toHaveBeenCalled()
    })

    it('is asked about, and gone past, also when the days around the transfer cannot be read', async () => {
      const unread = () => books({}, UNREAD)
      expect(await pay(unread())).toMatchObject({ ok: false, details: { candidate: { journal_entry_id: OLDER } } })
      expect(await pay(unread(), SEEN)).toMatchObject({ ok: false, details: { detection_failed: true } })
      expect(createPayoutBatchMock).not.toHaveBeenCalled()
      expect(await pay(unread(), SEEN_OLDER, true)).toMatchObject({
        preview: { skipped_duplicate_check: { found: [{ journal_entry_id: OLDER }], unread: true } },
      })
      expect(await pay(unread(), SEEN_OLDER)).toMatchObject({ ok: true, warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] })
      expect(auditInsertMock).toHaveBeenCalledTimes(1)
    })
  })
})

describe('the payout recorded by hand, when its claims cannot be read for the check', () => {
  const pay = doors['the payout recorded by hand']
  const unread = () => books({}, (r) => r.table === 'expense_claims')

  it('is booked and says so, but not on a word about a verifikat', async () => {
    expect(await pay(unread())).toMatchObject({ ok: true, warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] })
    createPayoutBatchMock.mockClear()
    expect(await pay(unread(), SEEN)).toMatchObject({ ok: false, code: 'BANK_ROW_READ_FAILED' })
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
  })
})

describe('the debit of a bank payment, booked without a person', () => {
  it('is booked when nothing else books it', async () => {
    expect(await orderDebit(books())).toEqual({ ok: true, journalEntryId: PAID.journal_entry_id })
  })

  it.each([
    ['a verifikat already books it', BY_HAND, undefined, 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE'],
    ['the check cannot be read', {}, UNREAD, 'BANK_ROW_READ_FAILED'],
    ['the older verifikat cannot be read', {}, (r: GatewayRequest) => r.table === 'rpc:expense_payout_already_booked', 'BANK_ROW_READ_FAILED'],
  ])('is left for a person when %s', async (_why, over, refuse, code) => {
    expect(await orderDebit(books(over, refuse))).toEqual({ ok: false, reason: 'booking_refused', code })
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
  })

  it('is left for a person when an older verifikat has repaid the claims', async () => {
    olderAsked.mockReturnValue(older())
    expect(await orderDebit(books())).toEqual({ ok: false, reason: 'booking_refused', code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' })
    expect(createPayoutBatchMock).not.toHaveBeenCalled()
    expect(olderAsked).toHaveBeenCalledExactlyOnceWith({
      p_company_id: COMPANY, p_claim_ids: CLAIMS, p_payout_date: DAY, p_cash_account: '1930', p_user_id: USER,
    })
  })
})
