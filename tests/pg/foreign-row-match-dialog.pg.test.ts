/**
 * pg-real: the Transactions page's "Matcha mot befintlig verifikation" for a
 * row on a cash account kept in another currency.
 *
 * An own transfer booked from the SEK row by category onto the USD account's
 * ledger leaves the verifikat's line on that ledger in kronor only (the
 * engine stamps the currency figure on the line of the row it books). The
 * USD account's own row belongs to the same verifikat, and linking it is the
 * only way its line gets an amount in USD (20261129104317 reads it through
 * the link). The candidate route dropped every candidate it could not
 * express in the account's currency, and the candidate RPC projects no
 * currency columns, so on a foreign account the dialog offered nothing and
 * the row could not be matched from the app at all.
 *
 * Here the real GET /api/reconciliation/bank/unmatched-entries and POST
 * /api/reconciliation/bank/link run against real Postgres, the triggers and
 * the bank-anchor guards included: the dialog offers the transfer verifikat,
 * unscored, and the link it sends is accepted.
 */
import { describe, expect, it, vi } from 'vitest'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { insertCashAccount, insertPostedBankJournalEntry, insertTransaction, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))
const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: shim.rest!.fetch },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const serviceClient = await import('@/lib/supabase/service-client')
  return {
    ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
    createServiceClient: () => serviceClient.createServiceRoleClient('', ''),
    createClient: async () => {
      throw new Error('pg-real: no request scope (cookie session) in this test')
    },
  }
})
vi.mock('@/lib/auth/require-auth', async () => {
  const { createServiceClientNoCookies: client } = await import('@/lib/auth/api-keys')
  return { requireAuth: async () => ({ user: { id: session.userId }, supabase: client(), error: null }) }
})
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  getActiveCompanyId: async () => session.companyId,
  requireCompanyId: async () => session.companyId,
}))
vi.mock('@/lib/auth/require-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/require-write')>()),
  requireWritePermission: async () => ({ ok: true }),
}))

import { GET as candidatesRoute } from '@/app/api/reconciliation/bank/unmatched-entries/route'
import { POST as linkRoute } from '@/app/api/reconciliation/bank/link/route'

interface Candidate {
  journal_entry_id: string
  credit_amount: number
  confidence?: number
}

/** A SEK deposit of 47 250 kr booked from its row onto the USD account's ledger, and that account's own row of -5 000 USD, open. */
async function transfer() {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  session.userId = userId
  session.companyId = companyId
  const sekCash = await insertCashAccount({ companyId, ledgerAccount: '1930', currency: 'SEK', isPrimary: true })
  const usdCash = await insertCashAccount({ companyId, ledgerAccount: '1982', currency: 'USD' })
  const sekRow = await insertTransaction({ companyId, userId, amount: 47250, currency: 'SEK', date: '2026-11-12', cashAccountId: sekCash })
  const entry = await insertPostedBankJournalEntry({
    userId,
    companyId,
    fiscalPeriodId,
    entryDate: '2026-11-12',
    transactionId: sekRow,
    lines: [
      { accountNumber: '1930', debitAmount: 47250, creditAmount: 0 },
      { accountNumber: '1982', debitAmount: 0, creditAmount: 47250 },
    ],
  })
  await getPool().query('UPDATE public.transactions SET journal_entry_id = $1 WHERE id = $2', [entry, sekRow])
  const usdRow = await insertTransaction({ companyId, userId, amount: -5000, currency: 'USD', date: '2026-11-12', cashAccountId: usdCash })
  return { entry, usdRow }
}

async function candidates(transactionId: string): Promise<{ data: Candidate[]; not_rankable_reason?: string }> {
  const url = new URL('http://localhost/api/reconciliation/bank/unmatched-entries')
  url.searchParams.set('account_number', '1982')
  url.searchParams.set('transaction_id', transactionId)
  url.searchParams.set('date_from', '2026-10-13')
  url.searchParams.set('date_to', '2026-12-12')
  const response = await candidatesRoute(new Request(url) as never, { params: Promise.resolve({}) } as never)
  expect(response.status).toBe(200)
  return (await response.json()) as { data: Candidate[]; not_rankable_reason?: string }
}

describe('Matcha mot befintlig verifikation for a row on a currency account', () => {
  it('offers the verifikat that booked the transfer in kronor, unscored, and links the USD row to it', async () => {
    const { entry, usdRow } = await transfer()

    const offered = await candidates(usdRow)
    expect(offered.data.map((c) => c.journal_entry_id)).toEqual([entry])
    // Not scored against the row: its line states no amount in USD.
    expect(offered.data[0]).not.toHaveProperty('confidence')
    expect(Number(offered.data[0].credit_amount)).toBe(47250)
    expect(offered.not_rankable_reason).toBe('gl_lines_missing_currency_amount')

    const linked = await runWithActor({ type: 'user' }, () =>
      linkRoute(
        new Request('http://localhost/api/reconciliation/bank/link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transaction_id: usdRow, account_number: '1982', journal_entry_id: entry }),
        }) as never,
        { params: Promise.resolve({}) } as never,
      ),
    )
    expect(linked.status).toBe(200)
    const { rows } = await getPool().query<{ journal_entry_id: string | null }>(
      'SELECT journal_entry_id FROM public.transactions WHERE id = $1',
      [usdRow],
    )
    expect(rows[0].journal_entry_id).toBe(entry)
  })
})
