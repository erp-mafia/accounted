/**
 * A bank row booked from Bokför links the verifikat's other bank-fed account
 * too (linkOtherAccountRows, lib/reconciliation/voucher-bank-link.ts).
 *
 * Booking the 1930 row of a transfer to the 1940 savings account, or a
 * payout against the payment provider's balance on 1686, posted a verifikat
 * with a line on that other account. Its row there stayed under Att bokföra,
 * where it was booked as the transfer a second time. Each booking door now
 * runs the bank matcher for the verifikat on its other accounts: an exact
 * amount on the same day links, a rival leaves the row for a person.
 *
 * The doors run as they do in the app (categorizeTransaction behind
 * categorize, the chat's approval and v1; bulkBookTransactions behind bulk
 * book), on a real supabase-js client over the pool (postgrest-over-pg.ts),
 * signed in as the company's owner. The candidate read they reach is
 * 20261129103517's.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import { insertCashAccount, insertTransaction, seedCompany, setActiveCompany } from './fixtures'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createLogger } from '@/lib/logger'
import { categorizeTransaction } from '@/lib/transactions/categorize-core'
import { bulkBookTransactions } from '@/lib/transactions/bulk-book'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

function clientFor(userId: string): { client: SupabaseClient; unsupported: string[] } {
  const rest = createPgRest({ role: 'authenticated', userId })
  const client = createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
  return { client, unsupported: rest.unsupported }
}

const DAY = '2026-03-16'

interface Books {
  userId: string
  companyId: string
  cash1930: string
  cash1940: string
  cash1686: string
  client: SupabaseClient
  unsupported: string[]
}

/** Checking account 1930 (primary), savings 1940 and the payment provider's balance on 1686, all bank-fed. */
async function books(): Promise<Books> {
  const { userId, companyId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, name, cls, atype, nbal, true
     FROM (VALUES
       ('1686', 'Fordringar för kontokort och kuponger', 1, 'asset', 'debit'),
       ('1930', 'Företagskonto', 1, 'asset', 'debit'),
       ('1940', 'Övriga bankkonton', 1, 'asset', 'debit')
     ) AS t(n, name, cls, atype, nbal)`,
    [userId, companyId],
  )
  const cash1930 = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const cash1940 = await insertCashAccount({ companyId, ledgerAccount: '1940' })
  const cash1686 = await insertCashAccount({ companyId, ledgerAccount: '1686' })
  return { userId, companyId, cash1930, cash1940, cash1686, ...clientFor(userId) }
}

function row(b: Books, cash: string, amount: number) {
  return insertTransaction({ companyId: b.companyId, userId: b.userId, date: DAY, amount, cashAccountId: cash })
}

async function pointerOf(transactionId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ journal_entry_id: string | null }>(
    'SELECT journal_entry_id FROM public.transactions WHERE id = $1',
    [transactionId],
  )
  return rows[0].journal_entry_id
}

async function linesOf(journalEntryId: string) {
  const { rows } = await getPool().query<{ account_number: string; debit: number; credit: number }>(
    `SELECT account_number, debit_amount::float8 AS debit, credit_amount::float8 AS credit
       FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number`,
    [journalEntryId],
  )
  return rows
}

/** Bokför on the 1930 row: the transfer, its counter account 1940. */
async function bookTransfer(b: Books, row1930: string): Promise<string> {
  const outcome = await runWithActor({ type: 'user' }, () =>
    categorizeTransaction(
      b.client,
      b.userId,
      b.companyId,
      row1930,
      { is_business: true, category: 'expense_other', account_override: '1940' },
      { onBooked: 'refuse', invoiceMatchIntercept: false },
    ),
  )
  expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, dryRun: false })
  const entry = (outcome as { booked: { journal_entry_id: string } }).booked.journal_entry_id
  expect(await linesOf(entry)).toEqual([
    { account_number: '1930', debit: 0, credit: 5000 },
    { account_number: '1940', debit: 5000, credit: 0 },
  ])
  return entry
}

describe('a bank row booked from Bokför links the other account of its verifikat', () => {
  it('categorize: the transfer booked from its 1930 row takes the open 1940 row too', async () => {
    const b = await books()
    const row1930 = await row(b, b.cash1930, -5000)
    const row1940 = await row(b, b.cash1940, 5000)

    const entry = await bookTransfer(b, row1930)

    expect(await pointerOf(row1930)).toBe(entry)
    expect(await pointerOf(row1940)).toBe(entry)
    expect(b.unsupported).toEqual([])
  }, 60_000)

  it('categorize: two open rows of the amount on the other account stay for a person', async () => {
    const b = await books()
    const row1930 = await row(b, b.cash1930, -5000)
    const first = await row(b, b.cash1940, 5000)
    const second = await row(b, b.cash1940, 5000)

    const entry = await bookTransfer(b, row1930)

    expect(await pointerOf(row1930)).toBe(entry)
    expect(await pointerOf(first)).toBeNull()
    expect(await pointerOf(second)).toBeNull()
  }, 60_000)

  it('bulk book: a payout booked against the 1686 balance takes the open 1686 row', async () => {
    const b = await books()
    const payout = await row(b, b.cash1930, 980)
    const balance = await row(b, b.cash1686, -980)

    const outcome = await runWithActor({ type: 'user' }, () =>
      bulkBookTransactions(
        { supabase: b.client, companyId: b.companyId, userId: b.userId, log: createLogger('pg-test') },
        {
          tx_ids: [payout],
          entry_description: 'Utbetalning från betaltjänsten',
          manual_lines: [
            { account_number: '1930', debit_amount: 980, credit_amount: 0, currency: 'SEK' },
            { account_number: '1686', debit_amount: 0, credit_amount: 980, currency: 'SEK' },
          ],
        } as never,
      ),
    )

    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true })
    const entry = (outcome as { data: { journal_entry_id: string } }).data.journal_entry_id
    expect(await pointerOf(balance)).toBe(entry)
    expect(b.unsupported).toEqual([])
  }, 60_000)
})
