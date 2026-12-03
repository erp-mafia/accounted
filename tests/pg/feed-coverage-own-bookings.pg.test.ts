/**
 * The feed's own samlingsverifikat is not a hand-entered voucher on the
 * settlement account (src/lib/bookkeeping/ledger-coverage.ts).
 *
 * bulk_book_transactions posts its create_new verifikat with source_type
 * 'manual', the same source type a person's own samlingsverifikat for a range
 * of Stripe sales on 1686 has. ledgerCoverage read every posted manual voucher
 * with a 1686 line as hand-entered, so once one Stripe day was booked through
 * bulk book, coveredFeedRows refused every earlier unbooked day and the same
 * day's second verifikat (sales, then fees) with BULK_BOOK_LEDGER_DAY_COVERED.
 *
 * Driven on real Postgres: the RPC posts the verifikat, and coveredFeedRows
 * reads it through a real supabase-js client signed in as the company's
 * owner, with the PostgREST hop played by the postgrest-over-pg.ts shim. A
 * voucher a person entered by hand still covers its days, and so does a
 * voucher booked from a payout row on 1930 that also books the sales on 1686
 * (also when its 1686 lines net to exactly the payout), and a manual voucher
 * that names one Stripe row but books more on 1686. A payout booked from its
 * 1930 row as the transfer off 1686 does not.
 *
 * The booking guard's covering check (detectCoveringVoucher) reads the same
 * rule: that payout holds on 1686 its own other end, never a fee row of the
 * period.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { insertCashAccount, insertPostedJournalEntry, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createPgRest } from './postgrest-over-pg'
import { coveredFeedRows } from '@/lib/bookkeeping/feed-row-coverage'
import { detectBookingDuplicate, detectCoveringVoucher } from '@/lib/transactions/booking-duplicate-detection'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

function ownerClient(userId: string): { client: SupabaseClient; unsupported: string[] } {
  const rest = createPgRest({ role: 'authenticated', userId })
  const client = createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
  return { client, unsupported: rest.unsupported }
}

interface Line {
  account_number: string
  debit_amount: number
  credit_amount: number
  currency: string
}

const line = (account_number: string, debit_amount: number, credit_amount: number): Line => ({
  account_number,
  debit_amount,
  credit_amount,
  currency: 'SEK',
})

async function stripeBooks() {
  const tenant = await seedCompany()
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, name, cls, atype, nbal, true
     FROM (VALUES
       ('1686', 'Fordringar för kontokort och kuponger', 1, 'asset',     'debit'),
       ('1930', 'Företagskonto',                         1, 'asset',     'debit'),
       ('2611', 'Utgående moms 25%',                     2, 'liability', 'credit'),
       ('3001', 'Försäljning 25% moms',                  3, 'revenue',   'credit'),
       ('6570', 'Bankkostnader',                         6, 'expense',   'debit')
     ) AS t(n, name, cls, atype, nbal)`,
    [tenant.userId, tenant.companyId],
  )
  // The Stripe balance as the Stripe sync sets it up: a cash account on 1686.
  const stripe = await insertCashAccount({ companyId: tenant.companyId, ledgerAccount: '1686', source: 'manual' })
  await insertCashAccount({ companyId: tenant.companyId, ledgerAccount: '1930', source: 'manual' })
  return { ...tenant, stripe }
}

/** A Stripe feed row (import_source 'stripe') on the 1686 balance. */
async function feedRow(books: Awaited<ReturnType<typeof stripeBooks>>, amount: number, date: string, method: string | null = null) {
  const id = await insertTransaction({ ...books, amount, date, cashAccountId: books.stripe })
  // The method the Stripe sync marks the row with (methodForBalanceTxn).
  await getPool().query(`UPDATE public.transactions SET import_source = 'stripe', transaction_method = $2 WHERE id = $1`, [id, method])
  return { id, date, import_source: 'stripe' }
}

async function bulkBookNew(client: SupabaseClient, companyId: string, txIds: string[], lines: Line[]) {
  // Committed, as the bulk-book door calls it through supabase-js.
  const { data: result, error } = await client.rpc('bulk_book_transactions', {
    p_tx_ids: txIds,
    p_existing_journal_entry_id: null,
    p_new_entry: { description: 'Stripe samlingsverifikat', lines },
    p_company_id: companyId,
  })
  expect(error).toBeNull()
  expect(result).toMatchObject({ ok: true })
  const entry = await getPool().query<{ source_type: string; status: string }>(
    `SELECT source_type, status FROM public.journal_entries WHERE id = $1`,
    [result.journal_entry_id],
  )
  // The premise: the feed's own verifikat has the hand-entered source type.
  expect(entry.rows[0]).toEqual({ source_type: 'manual', status: 'posted' })
  return result.journal_entry_id!
}

describe('ledger coverage: the feed\'s own samlingsverifikat', () => {
  it('does not cover earlier days or the same day\'s second verifikat', async () => {
    const books = await stripeBooks()
    const { client, unsupported } = ownerClient(books.userId)

    // Day two's sales are booked first, as a batch approval in proposal order did.
    const dayTwoSales = await feedRow(books, 125, '2026-06-06')
    await bulkBookNew(client, books.companyId, [dayTwoSales.id], [line('1686', 125, 0), line('3001', 0, 100), line('2611', 0, 25)])

    // Still unbooked: day one's sales and day two's fees.
    const dayOneSales = await feedRow(books, 250, '2026-06-05')
    const dayTwoFees = await feedRow(books, -3.75, '2026-06-06')

    const covered = await coveredFeedRows(client, books.companyId, [dayOneSales, dayTwoFees], () => '1686')
    expect(unsupported).toEqual([])
    expect(covered).toEqual([])
  })

  it('still lets a hand-entered samlingsverifikat on 1686 cover its days', async () => {
    const books = await stripeBooks()
    const { client, unsupported } = ownerClient(books.userId)

    // A person's own samlingsverifikat for 1-5 June, dated the 5th.
    const handEntered = await insertPostedJournalEntry({
      userId: books.userId,
      companyId: books.companyId,
      fiscalPeriodId: books.fiscalPeriodId,
      entryDate: '2026-06-05',
      voucherNumber: 900,
      lines: [
        { accountNumber: '1686', debitAmount: 500, creditAmount: 0 },
        { accountNumber: '3001', debitAmount: 0, creditAmount: 400 },
        { accountNumber: '2611', debitAmount: 0, creditAmount: 100 },
      ],
    })
    // A later day booked through bulk book: it must not move the day past the 5th.
    const booked = await feedRow(books, 125, '2026-06-07')
    await bulkBookNew(client, books.companyId, [booked.id], [line('1686', 125, 0), line('3001', 0, 100), line('2611', 0, 25)])

    const early = await feedRow(books, 250, '2026-06-04')
    const later = await feedRow(books, 80, '2026-06-06')
    const covered = await coveredFeedRows(client, books.companyId, [early, later], () => '1686')
    expect(unsupported).toEqual([])
    expect(covered).toEqual([
      {
        settlement_account: '1686',
        covered_through: '2026-06-05',
        covered_by: 'manual_voucher',
        covering_voucher: { journal_entry_id: handEntered, voucher_label: 'A900' },
        transaction_ids: [early.id],
      },
    ])
  })

  it('still counts the 1686 sales a payout on 1930 was booked with', async () => {
    const books = await stripeBooks()
    const { client, unsupported } = ownerClient(books.userId)

    // The payout row on the bank account, booked as one samlingsverifikat that
    // also books the period's Stripe sales and fees on 1686.
    const payout = await insertTransaction({ ...books, amount: 121.25, date: '2026-06-06' })
    const payoutEntry = await bulkBookNew(client, books.companyId, [payout], [
      line('1686', 125, 0),
      line('3001', 0, 100),
      line('2611', 0, 25),
      line('6570', 3.75, 0),
      line('1930', 121.25, 0),
      line('1686', 0, 125),
    ])

    const sale = await feedRow(books, 125, '2026-06-05')
    const covered = await coveredFeedRows(client, books.companyId, [sale], () => '1686')
    expect(unsupported).toEqual([])
    expect(covered).toMatchObject([
      {
        settlement_account: '1686',
        covered_through: '2026-06-06',
        covered_by: 'manual_voucher',
        covering_voucher: { journal_entry_id: payoutEntry },
        transaction_ids: [sale.id],
      },
    ])
  })

  it('still counts the 1686 sales of a payout whose 1686 lines net to exactly the payout', async () => {
    const books = await stripeBooks()
    const { client, unsupported } = ownerClient(books.userId)

    // The period's sales (125) equal its fees (125), so the 1686 lines net to
    // the payout's mirror while still booking those sales.
    const payout = await insertTransaction({ ...books, amount: 800, date: '2026-06-06' })
    const payoutEntry = await bulkBookNew(client, books.companyId, [payout], [
      line('1686', 125, 0),
      line('3001', 0, 100),
      line('2611', 0, 25),
      line('6570', 125, 0),
      line('1930', 800, 0),
      line('1686', 0, 925),
    ])

    const sale = await feedRow(books, 125, '2026-06-05')
    const covered = await coveredFeedRows(client, books.companyId, [sale], () => '1686')
    expect(unsupported).toEqual([])
    expect(covered).toMatchObject([
      {
        settlement_account: '1686',
        covered_through: '2026-06-06',
        covered_by: 'manual_voucher',
        covering_voucher: { journal_entry_id: payoutEntry },
        transaction_ids: [sale.id],
      },
    ])
  })

  it('does not cover the days before a payout booked from its 1930 row as the transfer off 1686', async () => {
    const books = await stripeBooks()
    const { client, unsupported } = ownerClient(books.userId)

    const payout = await insertTransaction({ ...books, amount: 800, date: '2026-06-06' })
    await bulkBookNew(client, books.companyId, [payout], [line('1930', 800, 0), line('1686', 0, 800)])

    const sale = await feedRow(books, 125, '2026-06-05')
    const covered = await coveredFeedRows(client, books.companyId, [sale], () => '1686')
    expect(unsupported).toEqual([])
    expect(covered).toEqual([])
  })

  it('still counts a manual voucher that names one row but books the period on 1686', async () => {
    const books = await stripeBooks()
    const { client, unsupported } = ownerClient(books.userId)

    // A samlingsverifikat for 1-5 June entered through a door that takes a
    // bank_booking_context on a manual voucher (the v1 API), naming one sale.
    const named = await feedRow(books, 125, '2026-06-05')
    const handEntered = await insertPostedJournalEntry({
      userId: books.userId,
      companyId: books.companyId,
      fiscalPeriodId: books.fiscalPeriodId,
      entryDate: '2026-06-05',
      voucherNumber: 901,
      bankBookingContext: [{
        transaction_id: named.id,
        cash_account_id: books.stripe,
        settlement_account: '1686',
        date: named.date,
        amount: 125,
        currency: 'SEK',
      }],
      lines: [
        { accountNumber: '1686', debitAmount: 500, creditAmount: 0 },
        { accountNumber: '3001', debitAmount: 0, creditAmount: 400 },
        { accountNumber: '2611', debitAmount: 0, creditAmount: 100 },
      ],
    })

    const early = await feedRow(books, 250, '2026-06-03')
    const covered = await coveredFeedRows(client, books.companyId, [early], () => '1686')
    expect(unsupported).toEqual([])
    expect(covered).toEqual([
      {
        settlement_account: '1686',
        covered_through: '2026-06-05',
        covered_by: 'manual_voucher',
        covering_voucher: { journal_entry_id: handEntered, voucher_label: 'A901' },
        transaction_ids: [early.id],
      },
    ])
  })
})

describe('booking guard: a payout booked from its 1930 row', () => {
  it('does not refuse a Stripe fee row of the period, and still names the payout row on 1686', async () => {
    const books = await stripeBooks()
    const { client, unsupported } = ownerClient(books.userId)

    // The payout booked from its bank row; its 1686 row is not linked yet.
    const bankRow = await insertTransaction({ ...books, amount: 800, date: '2026-06-08' })
    const payoutEntry = await bulkBookNew(client, books.companyId, [bankRow], [line('1930', 800, 0), line('1686', 0, 800)])

    const fee = await feedRow(books, -3.75, '2026-06-07', 'fee')
    const feeTarget = { ...fee, amount: -3.75, currency: 'SEK', cash_account_id: books.stripe }
    expect(await detectBookingDuplicate(client, books.companyId, feeTarget)).toBeNull()

    // The transfer's other end on 1686 is still held by the payout verifikat.
    const payoutRow = await feedRow(books, -800, '2026-06-05', 'transfer')
    const payoutTarget = { ...payoutRow, amount: -800, currency: 'SEK', cash_account_id: books.stripe }
    expect(await detectCoveringVoucher(client, books.companyId, payoutTarget)).toMatchObject({
      journal_entry_id: payoutEntry,
      covering: { booked: 800, held: 0, unlinked: 800 },
    })
    expect(unsupported).toEqual([])
  })
})
