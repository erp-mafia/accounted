/**
 * The third balance read against the real schema: the reader's column lists
 * go through PostgREST's grammar to Postgres, where a column that does not
 * exist fails. The unit tests mock the client and cannot see that: the reader
 * asked open_bank_rows for a ledger_account column the view never had, and
 * Konton silently lost the balance with unbooked rows.
 */
import { describe, expect, it } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { readUnbookedMovements } from '@/lib/reconciliation/unbooked-balance'
import { insertCashAccount, insertTransaction, seedCompany } from './fixtures'
import { createPgRest } from './postgrest-over-pg'

describe('readUnbookedMovements on the real schema', () => {
  it('sums the open bank rows per cash account, unassigned ones on the primary', async () => {
    const { companyId, userId } = await seedCompany()
    const primary = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const savings = await insertCashAccount({ companyId, ledgerAccount: '1940' })
    await insertTransaction({ companyId, userId, cashAccountId: primary, amount: -100 })
    await insertTransaction({ companyId, userId, cashAccountId: savings, amount: 250 })
    await insertTransaction({ companyId, userId, cashAccountId: null, amount: -40 })
    await insertTransaction({ companyId, userId, cashAccountId: primary, amount: -999, isIgnored: true })

    const rest = createPgRest({ role: 'authenticated', userId })
    const supabase = createClient('http://pg-real.invalid', 'pg-real-key', { global: { fetch: rest.fetch } })
    const moved = await readUnbookedMovements(
      supabase,
      companyId,
      [
        { cashAccountId: primary, ledgerAccount: '1930', currency: 'SEK', isPrimary: true },
        { cashAccountId: savings, ledgerAccount: '1940', currency: 'SEK' },
        { cashAccountId: null, ledgerAccount: '1630', currency: 'SEK' },
      ],
      '2026-12-23',
    )

    expect(rest.unsupported).toEqual([])
    expect(Object.fromEntries(moved.byCashAccount)).toEqual({ [primary]: -140, [savings]: 250 })
    expect(moved.skattekonto).toBe(0)
  })
})
