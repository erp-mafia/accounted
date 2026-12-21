/**
 * Kvittojakten's worklist and an unbooked transfer between the company's own
 * accounts: money out of 1930 that came in on 1940 the same day has no
 * receipt anywhere, so the agent is told to book it as the transfer the
 * booking proposes (proposeOwnTransfers), not to search the mail for it.
 * The row stays on the list, as on the Underlag page, until it is booked.
 *
 * The worklist and the pairing run as the MCP tool runs them, on a real
 * supabase-js client over the pool (postgrest-over-pg.ts), signed in as the
 * company's owner, so the open-row view, the cash accounts and the pairing
 * rule are the database's own.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import { insertCashAccount, insertTransaction, seedCompany, setActiveCompany } from './fixtures'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { resolveAgentWorklist } from '@/lib/receipt-hunt/agent-worklist'
import { proposeOwnTransfers } from '@/lib/transactions/propose'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

/** Inside the worklist's twelve months back. */
const DAY = addDaysIso(todayIsoStockholm(), -3)

interface Books {
  companyId: string
  client: SupabaseClient
  unsupported: string[]
  rows: { transferOut: string; transferIn: string; purchase: string }
}

async function books(): Promise<Books> {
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
    transferOut: await insertTransaction({ companyId, userId, date: DAY, amount: -537.73, description: 'Income sorter', cashAccountId: cash1930 }),
    transferIn: await insertTransaction({ companyId, userId, date: DAY, amount: 537.73, description: 'Income sorter', cashAccountId: cash1940 }),
    purchase: await insertTransaction({ companyId, userId, date: DAY, amount: -299, description: 'Kortköp Kontorsbolaget', cashAccountId: cash1930 }),
  }
  const rest = createPgRest({ role: 'authenticated', userId })
  const client = createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
  return { companyId, client, unsupported: rest.unsupported, rows }
}

describe('Kvittojakten worklist: an unbooked transfer between own accounts', () => {
  it('tells the agent to book the transfer instead of searching the mail, and keeps it listed', async () => {
    const b = await books()

    const worklist = await resolveAgentWorklist(b.client, b.companyId, {
      ownTransfersOf: (ids) => proposeOwnTransfers(b.client, b.companyId, ids),
    })
    const item = (id: string) => worklist.items.find((i) => i.transaction_id === id)

    expect(item(b.rows.transferOut)).toMatchObject({ kind: 'transaction', mail_searchable: false, portal: null })
    expect(item(b.rows.transferOut)!.next_step).toMatch(
      new RegExp(`^Samma belopp kom in på 1940.* ${DAY}: bokför raden som överföring mellan egna konton, kontoutdraget är underlaget\\.$`),
    )
    // A purchase beside it is still searched for; money in is no purchase.
    expect(item(b.rows.purchase)).toMatchObject({ mail_searchable: true })
    expect(item(b.rows.transferIn)).toBeUndefined()
    expect(worklist.total_count).toBe(2)
    expect(b.unsupported).toEqual([])
  })

  it('sends the same row to the mail when the tool passes no pairing, as before', async () => {
    const b = await books()

    const worklist = await resolveAgentWorklist(b.client, b.companyId)

    expect(worklist.items.find((i) => i.transaction_id === b.rows.transferOut)).toMatchObject({ mail_searchable: true })
    expect(b.unsupported).toEqual([])
  })
})
