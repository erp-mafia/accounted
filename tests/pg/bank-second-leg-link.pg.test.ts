/**
 * The second leg of a transfer meets its own account's bank row
 * (20261129103517_bank_candidates_second_leg_per_account.sql).
 *
 * A verifikat with lines on two accounts that both carry bank rows (here 1930
 * to the 1940 savings account) got one row linked, never both: the bank
 * matcher's candidate list (get_unlinked_gl_lines) dropped a verifikat once
 * any bank row of the company held it, on whichever account. The sweep runs
 * one cash account after the other, so the second account's row stayed under
 * Att bokföra beside the verifikat that books it, and the Bokför guard on that
 * row did not name the verifikat either: it counted the other account's link
 * as the verifikat's.
 *
 * A verifikat that a row of an account it has no line on holds is no proven
 * second leg (which of its lines that row books cannot be told) and stays off
 * the matcher's list, as before.
 *
 * Every case runs the app's own code (the sweep a bank file import runs, the
 * link a typed verifikat's door runs, the two duplicate guards) on a real
 * supabase-js client over the pool (postgrest-over-pg.ts), signed in as the
 * company's owner, so RLS, the grants and the triggers are the production
 * ones.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import {
  insertAuthUser,
  insertCashAccount,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
  insertPostedBankJournalEntry,
  insertPostedJournalEntry,
  insertTransaction,
  setActiveCompany,
} from './fixtures'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'
import { linkOpenBankRowsToVoucher } from '@/lib/reconciliation/voucher-bank-link'
import { listAccountItems } from '@/lib/reconciliation/items'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'
import { detectVoucherDuplicates } from '@/lib/bookkeeping/voucher-duplicate-check'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

function clientFor(userId: string): SupabaseClient {
  const rest = createPgRest({ role: 'authenticated', userId })
  return createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

const DAY = '2026-03-16'
const AMOUNT = 5000

interface Books {
  userId: string
  companyId: string
  period: string
  cash1930: string
  cash1940: string
  client: SupabaseClient
}

/** A company with its checking account 1930 (primary) and a savings account 1940, both bank-fed. */
async function books(): Promise<Books> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  await setActiveCompany(userId, companyId)
  const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
  const cash1930 = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const cash1940 = await insertCashAccount({ companyId, ledgerAccount: '1940' })
  return { userId, companyId, period, cash1930, cash1940, client: clientFor(userId) }
}

let voucherNumber = 0

/** The transfer typed by hand: 1930 to 1940, both legs on one verifikat. */
function typedTransfer(b: Books) {
  return insertPostedJournalEntry({
    userId: b.userId,
    companyId: b.companyId,
    fiscalPeriodId: b.period,
    entryDate: DAY,
    voucherNumber: ++voucherNumber,
    description: 'Till sparkontot',
    lines: transferLines(),
  })
}

function transferLines() {
  return [
    { accountNumber: '1940', debitAmount: AMOUNT, creditAmount: 0 },
    { accountNumber: '1930', debitAmount: 0, creditAmount: AMOUNT },
  ]
}

function row(b: Books, cash: string | null, amount: number, journalEntryId: string | null = null) {
  return insertTransaction({ companyId: b.companyId, userId: b.userId, date: DAY, amount, cashAccountId: cash, journalEntryId })
}

/** The transfer booked from its 1930 row, the counter leg on 1940: what Bokför on that row writes. */
async function transferBookedFromRow(b: Books): Promise<{ entry: string; row1930: string }> {
  const row1930 = await row(b, b.cash1930, -AMOUNT)
  const entry = await insertPostedBankJournalEntry({
    userId: b.userId,
    companyId: b.companyId,
    fiscalPeriodId: b.period,
    entryDate: DAY,
    voucherNumber: ++voucherNumber,
    description: 'Överföring till sparkonto',
    transactionId: row1930,
    lines: transferLines(),
  })
  await getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [row1930, entry])
  return { entry, row1930 }
}

async function pointerOf(transactionId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ journal_entry_id: string | null }>(
    'SELECT journal_entry_id FROM public.transactions WHERE id = $1',
    [transactionId],
  )
  return rows[0].journal_entry_id
}

/** The sweep a bank file import runs over the rows it brought in (lib/import/bank-file/import-file.ts). */
function sweep(b: Books) {
  return runUnattendedReconciliationSweep(b.client, b.companyId, b.userId, { dateFrom: '2026-03-01', dateTo: '2026-03-31' })
}

async function unlinkedOn(b: Books, account: string): Promise<Map<string, boolean>> {
  const { data, error } = await b.client.rpc('get_unlinked_gl_lines', {
    p_company_id: b.companyId,
    p_account_number: account,
    p_date_from: '2026-01-01',
    p_date_to: '2026-12-31',
  })
  if (error) throw new Error(error.message)
  return new Map((data as Array<{ journal_entry_id: string; linked_elsewhere: boolean }>).map((l) => [l.journal_entry_id, l.linked_elsewhere]))
}

async function matchingOn(b: Books, account: string): Promise<Set<string>> {
  const { data, error } = await b.client.rpc('get_account_gl_lines_for_matching', {
    p_company_id: b.companyId,
    p_account_number: account,
    p_date_from: '2026-01-01',
    p_date_to: '2026-12-31',
    p_include_matched: false,
  })
  if (error) throw new Error(error.message)
  return new Set((data as Array<{ journal_entry_id: string }>).map((l) => l.journal_entry_id))
}

const silentLog = { info: () => {}, warn: () => {}, error: () => {} }

describe('the second leg of a transfer (20261129103517)', () => {
  it('rows first, then the typed verifikat: the door links the row on each account', async () => {
    const b = await books()
    const row1930 = await row(b, b.cash1930, -AMOUNT)
    const row1940 = await row(b, b.cash1940, AMOUNT)
    const entry = await typedTransfer(b)

    const result = await linkOpenBankRowsToVoucher(
      b.client,
      b.companyId,
      b.userId,
      { journalEntryId: entry, entryDate: DAY, lines: [{ account_number: '1940' }, { account_number: '1930' }] },
      silentLog as never,
    )

    expect.soft(result).toEqual({ linked: 2, suggested: 0 })
    expect(await pointerOf(row1930)).toBe(entry)
    expect(await pointerOf(row1940)).toBe(entry)

    // A verifikat typed again for the 1940 money now meets the booked 1940
    // row: the typed-voucher guard names the transfer.
    const warnings = await detectVoucherDuplicates(b.client, b.companyId, {
      entry_date: DAY,
      description: 'Insättning sparkonto',
      lines: [
        { account_number: '1940', debit_amount: AMOUNT, credit_amount: 0 },
        { account_number: '2893', debit_amount: 0, credit_amount: AMOUNT },
      ],
    })
    expect(warnings.find((w) => w.code === 'BANK_MOVEMENT_ALREADY_BOOKED')?.details).toMatchObject({
      transaction_id: row1940,
      account: '1940',
      journal_entry_id: entry,
    })
  }, 60_000)

  it('the verifikat first, then the rows arrive: the import sweep links both', async () => {
    const b = await books()
    const entry = await typedTransfer(b)
    const row1930 = await row(b, b.cash1930, -AMOUNT)
    const row1940 = await row(b, b.cash1940, AMOUNT)

    const result = await sweep(b)

    expect.soft(result.errors).toBe(0)
    expect(await pointerOf(row1930)).toBe(entry)
    expect(await pointerOf(row1940)).toBe(entry)
  }, 60_000)

  it('booked from its 1930 row: the list, the Bokför guard and the sweep all see the open 1940 leg', async () => {
    const b = await books()
    const { entry } = await transferBookedFromRow(b)
    const row1940 = await row(b, b.cash1940, AMOUNT)

    // The matcher's list and the manual match list name the same verifikat
    // on each account (they part only over a row of an account the verifikat
    // has no line on, a case below).
    const on1940 = await unlinkedOn(b, '1940')
    expect(on1940.get(entry)).toBe(true)
    expect((await unlinkedOn(b, '1930')).has(entry)).toBe(false)
    for (const account of ['1930', '1940']) {
      expect([...(await unlinkedOn(b, account)).keys()].sort(), account).toEqual([...(await matchingOn(b, account))].sort())
    }

    // The reconciliation listing shows it as a verifikat without its 1940 row.
    const list = await listAccountItems(b.client, b.companyId, `bank:${b.cash1940}`, {
      windowFrom: '2026-01-01',
      windowTo: '2026-12-31',
      today: '2026-12-31',
    })
    expect(list?.items.find((item) => item.item_id === entry)).toMatchObject({ bucket: 'unmatched_ledger', ib_eligible: false })

    // Bokför on the 1940 row would move the money a second time: the guard
    // names the transfer.
    const { data: target, error } = await b.client.from('transactions').select('*').eq('id', row1940).single()
    expect(error).toBeNull()
    const duplicate = await detectBookingDuplicate(b.client, b.companyId, target)
    expect(duplicate).toMatchObject({ journal_entry_id: entry, transaction_id: null, account_number: '1940' })

    const result = await sweep(b)
    expect.soft(result.errors).toBe(0)
    expect(await pointerOf(row1940)).toBe(entry)
    expect((await unlinkedOn(b, '1940')).has(entry)).toBe(false)
  }, 60_000)

  it('a first leg whose row has no cash account (legacy) still leaves the second leg to link', async () => {
    const b = await books()
    const entry = await typedTransfer(b)
    // An unassigned row settles on the primary account (1930), and its
    // outflow cannot be the 1940 inflow (20260828220000's rule).
    const legacy = await row(b, null, -AMOUNT, entry)
    const row1940 = await row(b, b.cash1940, AMOUNT)

    expect((await unlinkedOn(b, '1930')).has(entry)).toBe(false)
    expect((await unlinkedOn(b, '1940')).get(entry)).toBe(true)

    await sweep(b)
    expect(await pointerOf(row1940)).toBe(entry)
    expect(await pointerOf(legacy)).toBe(entry)
  }, 60_000)

  it('a verifikat held by a row of an account it has no line on stays off the list, as before', async () => {
    const b = await books()
    const entry = await typedTransfer(b)
    // The 1940 row was linked while its cash account was 1940, and the
    // account was then moved to 1945: which line of the verifikat that row
    // books can no longer be told, so the 1930 line is no second leg.
    await row(b, b.cash1940, AMOUNT, entry)
    await getPool().query(`UPDATE public.cash_accounts SET ledger_account = '1945' WHERE id = $1`, [b.cash1940])
    const row1930 = await row(b, b.cash1930, -AMOUNT)

    expect((await unlinkedOn(b, '1930')).has(entry)).toBe(false)
    await sweep(b)
    expect(await pointerOf(row1930)).toBeNull()
  }, 60_000)

  it('an ambiguous amount on the second account stays unlinked: two rows of it on its day', async () => {
    const b = await books()
    const { entry } = await transferBookedFromRow(b)
    const first = await row(b, b.cash1940, AMOUNT)
    const second = await row(b, b.cash1940, AMOUNT)

    const result = await sweep(b)

    expect.soft(result.errors).toBe(0)
    expect(await pointerOf(first)).toBeNull()
    expect(await pointerOf(second)).toBeNull()
    // Still listed for a person to pick.
    expect((await unlinkedOn(b, '1940')).get(entry)).toBe(true)
  }, 60_000)

  it('an ambiguous amount on the second account stays unlinked: another verifikat books the row as well', async () => {
    const b = await books()
    const { entry } = await transferBookedFromRow(b)
    const row1940 = await row(b, b.cash1940, AMOUNT)
    // An owner's deposit to the savings account, typed by hand, same day and amount.
    const deposit = await insertPostedJournalEntry({
      userId: b.userId,
      companyId: b.companyId,
      fiscalPeriodId: b.period,
      entryDate: DAY,
      voucherNumber: ++voucherNumber,
      description: 'Insättning',
      lines: [
        { accountNumber: '1940', debitAmount: AMOUNT, creditAmount: 0 },
        { accountNumber: '2893', debitAmount: 0, creditAmount: AMOUNT },
      ],
    })

    await sweep(b)

    // The transfer's second leg never takes the row; the deposit, which no
    // row holds, is paired as the sweep paired it before second legs were
    // listed.
    expect(await pointerOf(row1940)).not.toBe(entry)
    expect(await pointerOf(row1940)).toBe(deposit)
    expect((await unlinkedOn(b, '1940')).get(entry)).toBe(true)
  }, 60_000)

  it('tells a signed-in user of another company nothing, and anon may not call the read', async () => {
    const b = await books()
    const { entry } = await transferBookedFromRow(b)
    await row(b, b.cash1940, AMOUNT)
    const stranger = await insertAuthUser()
    const elsewhere = await insertCompany({ createdBy: stranger })
    await insertCompanyMember({ companyId: elsewhere, userId: stranger, role: 'owner' })
    const outsider = clientFor(stranger)

    const window = { p_company_id: b.companyId, p_account_number: '1940', p_date_from: null, p_date_to: null }
    expect(await outsider.rpc('bank_account_unlinked_entries', window)).toMatchObject({ data: [], error: null })
    expect(await outsider.rpc('bank_account_unlinked_lines', { ...window, p_entry_ids: [entry] })).toMatchObject({ data: [], error: null })
    expect(await outsider.rpc('get_unlinked_gl_lines', window)).toMatchObject({ data: [], error: null })

    const { rows } = await getPool().query<{ fn: string; anon: boolean; authenticated: boolean }>(
      `SELECT p.oid::regprocedure::text AS fn,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('get_unlinked_gl_lines', 'bank_account_unlinked_lines', 'bank_account_unlinked_entries', 'get_bank_reconciliation_items')`,
    )
    expect(rows).toHaveLength(4)
    for (const fn of rows) expect(fn, fn.fn).toMatchObject({ anon: false, authenticated: true })
  }, 60_000)
})
