/**
 * Settling a ROT/RUT begäran asks whether a verifikat already books
 * Skatteverket's payout, at every door that books one, through the bank rows'
 * own check (lib/transactions/booking-duplicate-detection.ts). The detector
 * runs here; only the two entry writers and the writes after them are replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createGatewaySupabase, type GatewayRequest } from '@/tests/gateway-supabase'
import { createLogger } from '@/lib/logger'

const bookMock = vi.hoisted(() => vi.fn())
const auditInsertMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/rot-rut-entries', () => ({
  createRotRutPayoutEntry: (...args: unknown[]) => bookMock(...args),
  createRotRutPayoutSetEntry: (...args: unknown[]) => bookMock(...args),
}))
vi.mock('@/lib/invoices/rot-rut-receivable', () => ({ getPayoutOreRounding: async () => ({ rounding: 0, invoiceCount: 1 }) }))
vi.mock('@/lib/invoices/rot-rut-payout-recognition', () => ({ getPayoutRecognition: async () => ({ ok: true, recognition: null }) }))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: (table: string) => ({ insert: (row: unknown) => auditInsertMock(table, row) }) }),
}))

import { matchTransactionToRotRutPayout } from '../rot-rut-match-transaction'
import { settleRotRutPayoutRequest } from '../rot-rut-settle'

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
const NEW_ENTRY = id(33)
const WHOLE = id(41)
const PARTS = [id(42), id(43)]
const DAY = '2026-11-14'

const request = (n: number, amount: number, over: Row = {}): Row => ({
  id: id(n), company_id: COMPANY, name: `ROT ${n}`, deduction_type: 'rot', status: 'submitted', requested_total: amount,
  decided_total: null, decided_at: null, settlement_journal_entry_id: null, ...over,
})
const bankRow = (rowId: string, over: Row = {}): Row => ({
  id: rowId, company_id: COMPANY, date: DAY, amount: 3000, currency: 'SEK', amount_sek: null, exchange_rate: null, description: 'SKATTEVERKET',
  cash_account_id: BANK, journal_entry_id: null, is_booked: false, is_ignored: false, reconciliation_method: null, external_id: null,
  import_source: 'manual', bank_connection_id: null, provider_transaction_id: null, bank_file_import_id: null, balance_after: null,
  transaction_voucher_links: [], ...over,
})
/** The payout booked from another copy of its bank row. */
const bookedRow = (over: Row = {}) => bankRow(BOOKED_ROW, { journal_entry_id: ENTRY, is_booked: true, ...over })
const entry = (over: Row = {}): Row => ({
  id: ENTRY, company_id: COMPANY, entry_date: DAY, description: 'Utbetalning', voucher_series: 'A', voucher_number: 153, status: 'posted',
  source_type: 'manual', source_id: null, bank_booking_context: null, ...over,
})
const debit: Row = { id: id(32), journal_entry_id: ENTRY, account_number: '1930', debit_amount: 3000, credit_amount: 0 }

const BOOKS: Tables = {
  cash_accounts: [
    { id: BANK, company_id: COMPANY, ledger_account: '1930', currency: 'SEK' },
    { id: OTHER_BANK, company_id: COMPANY, ledger_account: '1940', currency: 'SEK' },
  ],
  rot_rut_payout_requests: [request(41, 3000), request(42, 1000), request(43, 2000)],
  transactions: [bankRow(ROW)],
}
const BY_ROW: Tables = { transactions: [bankRow(ROW), bookedRow()], journal_entries: [entry({ source_type: 'bank_transaction', source_id: BOOKED_ROW })], journal_entry_lines: [debit] }
const BY_HAND: Tables = { journal_entries: [entry()], journal_entry_lines: [debit] }

const books = (over: Tables = {}, refuse?: (request: GatewayRequest) => boolean) => createGatewaySupabase({ ...BOOKS, ...over }, { refuse })
type Books = ReturnType<typeof books>

/** The bank rows of the days around the payout cannot be read. */
const UNREAD = (r: GatewayRequest) => r.table === 'transactions' && r.url.includes('date=gte')
const SEEN = { force: true, expected_duplicate_journal_entry_id: ENTRY }
type Seen = Partial<typeof SEEN>

const client = ({ supabase }: Books) => supabase as SupabaseClient
const match = (requestIds: string[]) => (db: Books, seen: Seen = {}) =>
  matchTransactionToRotRutPayout(client(db), USER, COMPANY, { transactionId: ROW, requestIds, duplicateOverride: seen }, createLogger('test'))
const doors = {
  'a begäran settled without a bank row': (db: Books, seen: Seen = {}) =>
    settleRotRutPayoutRequest(client(db), USER, COMPANY, { requestId: WHOLE, paymentDate: DAY, bankAccount: '1930', duplicateOverride: seen }),
  'the bank row matched to one begäran': match([WHOLE]),
  'the bank row matched to several begäran': match(PARTS),
}

beforeEach(() => {
  vi.clearAllMocks()
  bookMock.mockResolvedValue({ id: NEW_ENTRY })
  auditInsertMock.mockResolvedValue({ error: null })
})

describe.each(Object.entries(doors))('%s', (_name, settle) => {
  it.each([
    ['its bank row is booked', BY_ROW],
    ['a verifikat without a bank row books it', BY_HAND],
  ])('books nothing when %s, and names the verifikat', async (_how, over) => {
    const outcome = await settle(books(over))
    expect(bookMock).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({
      ok: false,
      kind: 'code',
      code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
      messageSv: expect.stringContaining('A153'),
      messageEn: expect.stringContaining('A153'),
      details: { candidate: { journal_entry_id: ENTRY, voucher_label: 'A153' } },
    })
  })

  it('books a second payout of the same amount when the person has seen the first, and records it', async () => {
    await settle(books(BY_ROW), SEEN)
    expect(bookMock).toHaveBeenCalledTimes(1)
    expect(auditInsertMock).toHaveBeenCalledTimes(1)
    expect(auditInsertMock).toHaveBeenCalledWith('audit_log', expect.objectContaining({
      action: 'GUARD_BYPASSED',
      company_id: COMPANY,
      user_id: USER,
      table_name: 'rot_rut_payout_requests',
      new_state: expect.objectContaining({
        guard: 'rot_rut_payout_duplicate',
        journal_entry_id: NEW_ENTRY,
        payment_amount: 3000,
        candidates: [expect.objectContaining({ journal_entry_id: ENTRY })],
      }),
    }))
  })

  it('does not take the word for another verifikat than the one that was seen', async () => {
    const outcome = await settle(books(BY_ROW), { force: true, expected_duplicate_journal_entry_id: id(99) })
    expect(outcome).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH' })
    expect(bookMock).not.toHaveBeenCalled()
  })

  it('books when nothing else books the payout', async () => {
    await settle(books())
    expect(bookMock).toHaveBeenCalledTimes(1)
    expect(auditInsertMock).not.toHaveBeenCalled()
  })

  it('does not take a payment to another bank account for this one', async () => {
    await settle(books({ ...BY_ROW, transactions: [bankRow(ROW), bookedRow({ cash_account_id: OTHER_BANK })], journal_entry_lines: [{ ...debit, account_number: '1940' }] }))
    expect(bookMock).toHaveBeenCalledTimes(1)
  })

  it('books when the check cannot be read, but takes no word past it', async () => {
    await settle(books({}, UNREAD))
    expect(bookMock).toHaveBeenCalledTimes(1)
    bookMock.mockClear()
    expect(await settle(books({}, UNREAD), SEEN)).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH' })
    expect(bookMock).not.toHaveBeenCalled()
  })

  it('answers that the begäran is settled, not a duplicate, when it is settled twice', async () => {
    const settled = BOOKS.rot_rut_payout_requests!.map((r) => ({ ...r, status: 'paid', settlement_journal_entry_id: ENTRY }))
    expect(await settle(books({ ...BY_ROW, rot_rut_payout_requests: settled }))).toMatchObject({ ok: false, code: 'ROT_RUT_SETTLE_INVALID_STATE' })
  })
})

describe('a begäran settled without a bank row or a named account', () => {
  it('is asked about on the primary bank account, where its verifikat would land', async () => {
    const PRIMARY = id(13)
    const db = books({
      ...BY_HAND,
      cash_accounts: [...BOOKS.cash_accounts!, { id: PRIMARY, company_id: COMPANY, ledger_account: '1950', currency: 'SEK', enabled: true, is_primary: true }],
      journal_entry_lines: [{ ...debit, account_number: '1950' }],
    })
    const settle = (seen: Seen) => settleRotRutPayoutRequest(client(db), USER, COMPANY, { requestId: WHOLE, paymentDate: DAY, duplicateOverride: seen })
    expect(await settle({})).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' })
    expect(bookMock).not.toHaveBeenCalled()

    await settle(SEEN)
    expect(bookMock.mock.calls[0]![3]).toMatchObject({ bankAccount: '1950' })
    expect(auditInsertMock).toHaveBeenCalledWith('audit_log', expect.objectContaining({ new_state: expect.objectContaining({ payment_account: '1950' }) }))
  })
})

describe('a payout booked past the question whose begäran then cannot be updated', () => {
  it('is recorded all the same: the verifikat is posted', async () => {
    const db = books(BY_ROW, (r) => r.method === 'PATCH')
    expect(await doors['the bank row matched to one begäran'](db, SEEN)).toMatchObject({ ok: false, stage: 'update' })
    expect(auditInsertMock).toHaveBeenCalledTimes(1)
  })
})

describe('two payouts the bank tells apart', () => {
  it('are not asked about: the same amount on two days, each with its own bank id', async () => {
    const feed = (day: string, bankId: string) => ({
      date: day, import_source: 'enable_banking', bank_connection_id: id(61), provider_transaction_id: bankId, external_id: `eb_1930_${day}_300000_0`,
    })
    const db = books({
      ...BY_ROW,
      transactions: [bankRow(ROW, feed(DAY, 'B2')), bookedRow(feed('2026-11-12', 'B1'))],
      journal_entries: [entry({ entry_date: '2026-11-12', source_type: 'bank_transaction', source_id: BOOKED_ROW })],
    })
    await doors['the bank row matched to one begäran'](db)
    expect(bookMock).toHaveBeenCalledTimes(1)
  })
})
