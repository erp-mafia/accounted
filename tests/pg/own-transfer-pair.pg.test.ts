/**
 * A transfer between two of the company's own accounts is proposed from its
 * two open bank rows (lib/transactions/own-transfer.ts), and the two rows
 * never end up as two verifikat: booking either row from its proposal links
 * the other one when it is dated the same day, and when it is dated a day
 * apart the booking guard refuses a second verifikat for it.
 *
 * The proposals and the booking run as they do in the app
 * (proposeForTransactions, categorizeTransaction), on a real supabase-js
 * client over the pool (postgrest-over-pg.ts), signed in as the company's
 * owner.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import { insertCashAccount, insertTransaction, seedCompany, setActiveCompany } from './fixtures'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { categorizeBodyFor, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { categorizeTransaction, type CategorizeOutcome } from '@/lib/transactions/categorize-core'
import type { BookingDuplicateExclusions } from '@/lib/transactions/booking-duplicate-detection'
import { proposeForTransactions } from '@/lib/transactions/propose'
import type { Transaction } from '@/types'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const DAY = '2026-03-16'
const NEXT_DAY = '2026-03-17'

interface Books {
  userId: string
  companyId: string
  client: SupabaseClient
  unsupported: string[]
  /** 5 000 kr out from 1930, and the same 5 000 kr in on 1940. */
  rows: Record<'1930' | '1940', string>
}

async function books(dates: Record<'1930' | '1940', string>): Promise<Books> {
  const { userId, companyId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     VALUES ($1, $2, '1930', 'Företagskonto', 1, 'asset', 'debit', true),
            ($1, $2, '1940', 'Sparkonto', 1, 'asset', 'debit', true)`,
    [userId, companyId],
  )
  const cash1930 = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const cash1940 = await insertCashAccount({ companyId, ledgerAccount: '1940' })
  const rows = {
    '1930': await insertTransaction({ companyId, userId, date: dates['1930'], amount: -5000, cashAccountId: cash1930 }),
    '1940': await insertTransaction({ companyId, userId, date: dates['1940'], amount: 5000, cashAccountId: cash1940 }),
  }
  const rest = createPgRest({ role: 'authenticated', userId })
  const client = createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
  return { userId, companyId, client, unsupported: rest.unsupported, rows }
}

/** The own-transfer proposal of each row that has one. */
async function transfersOf(b: Books): Promise<Record<string, BookingProposal | undefined>> {
  const { data, error } = await b.client.from('transactions').select('*').eq('company_id', b.companyId)
  if (error) throw error
  const { proposals } = await proposeForTransactions(b.client, b.companyId, data as Transaction[])
  return Object.fromEntries(Object.entries(proposals).map(([id, list]) => [id, list.find((p) => p.source === 'transfer')]))
}

function book(
  b: Books,
  transactionId: string,
  proposal: BookingProposal,
  exclude?: BookingDuplicateExclusions,
): Promise<CategorizeOutcome> {
  return runWithActor({ type: 'user' }, () =>
    categorizeTransaction(b.client, b.userId, b.companyId, transactionId, categorizeBodyFor(proposal), {
      onBooked: 'refuse',
      invoiceMatchIntercept: false,
      exclude,
    }),
  )
}

async function postedEntries(b: Books): Promise<string[]> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entries WHERE company_id = $1 AND status = 'posted'`,
    [b.companyId],
  )
  return rows.map((r) => r.id)
}

async function linesOf(journalEntryId: string) {
  const { rows } = await getPool().query<{ account_number: string; debit: number; credit: number }>(
    `SELECT account_number, debit_amount::float8 AS debit, credit_amount::float8 AS credit
       FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number`,
    [journalEntryId],
  )
  return rows
}

/** The one transfer, whichever of its rows it was booked from. */
const TRANSFER_LINES = [
  { account_number: '1930', debit: 0, credit: 5000 },
  { account_number: '1940', debit: 5000, credit: 0 },
]

describe('a transfer proposed from its two open bank rows', () => {
  it.each([
    { first: '1930' as const, second: '1940' as const },
    { first: '1940' as const, second: '1930' as const },
  ])('same day, booked from the $first row: one verifikat holds both rows', async ({ first, second }) => {
    const b = await books({ '1930': DAY, '1940': DAY })
    const before = await transfersOf(b)
    expect(before[b.rows[first]]).toMatchObject({ transfer_account: second, transfer_pair: { transaction_id: b.rows[second], date: DAY } })
    expect(before[b.rows[second]]).toMatchObject({ transfer_account: first, transfer_pair: { transaction_id: b.rows[first], date: DAY } })

    const outcome = await book(b, b.rows[first], before[b.rows[first]]!)
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, dryRun: false })

    const [entry, ...others] = await postedEntries(b)
    expect(others).toEqual([])
    expect(await linesOf(entry!)).toEqual(TRANSFER_LINES)
    const { rows } = await getPool().query<{ journal_entry_id: string | null }>(
      'SELECT journal_entry_id FROM public.transactions WHERE company_id = $1',
      [b.companyId],
    )
    expect(rows.map((r) => r.journal_entry_id)).toEqual([entry, entry])

    // The other row's proposal, read before the booking, books nothing more.
    const again = await book(b, b.rows[second], before[b.rows[second]]!)
    expect(again).toMatchObject({ ok: false })
    expect(await postedEntries(b)).toEqual([entry])
    expect(b.unsupported).toEqual([])
  }, 60_000)

  it.each([
    { first: '1930' as const, second: '1940' as const },
    { first: '1940' as const, second: '1930' as const },
  ])('a day apart, booked from the $first row: the other is proposed nothing and refused a verifikat of its own', async ({ first, second }) => {
    const b = await books({ '1930': DAY, '1940': NEXT_DAY })
    const before = await transfersOf(b)
    expect(before[b.rows[first]]).toMatchObject({ transfer_account: second })
    expect(before[b.rows[second]]).toMatchObject({ transfer_account: first })

    const outcome = await book(b, b.rows[first], before[b.rows[first]]!)
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, dryRun: false })
    const posted = await postedEntries(b)
    expect(posted).toHaveLength(1)
    expect(await linesOf(posted[0]!)).toEqual(TRANSFER_LINES)

    expect((await transfersOf(b))[b.rows[second]]).toBeUndefined()
    const again = await book(b, b.rows[second], before[b.rows[second]]!)
    expect(again, JSON.stringify(again)).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' })
    expect(await postedEntries(b)).toEqual(posted)
    expect(b.unsupported).toEqual([])
  }, 60_000)

  it('a day apart, both rows in one batch: the batch refuses the second, as it passes its own bookings over otherwise', async () => {
    const b = await books({ '1930': DAY, '1940': NEXT_DAY })
    const before = await transfersOf(b)
    const outcome = await book(b, b.rows['1930'], before[b.rows['1930']]!)
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, dryRun: false })
    const posted = await postedEntries(b)
    expect(posted).toHaveLength(1)

    // What v1 batch-categorize hands the guard for the item after it.
    const again = await book(b, b.rows['1940'], before[b.rows['1940']]!, {
      excludeTransactionIds: [b.rows['1930']],
      excludeJournalEntryIds: posted,
      flagSecondLegs: true,
    })
    expect(again, JSON.stringify(again)).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' })
    expect(await postedEntries(b)).toEqual(posted)
    expect(b.unsupported).toEqual([])
  }, 60_000)
})
