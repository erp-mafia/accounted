import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { bankLegRefusal, loadBankAnchor } from '@/lib/core/bookkeeping/inline-rattelse-bank-leg'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { insertCashAccount, insertTransaction, seedCompany } from './fixtures'
import { createPgRest } from './postgrest-over-pg'
import { getClient, getPool } from './setup'

/**
 * The dry run of an inline rättelse asks what correct_entry_lines_inline
 * refuses on a bank account (inline-rattelse-bank-leg.ts). Each case puts the
 * same rättelse to both and holds the two answers together: a rule changed in
 * the function alone fails here.
 */

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}
const rest = createPgRest({ role: 'service_role' })
const supabase = createServiceRoleClient('http://pg-real.invalid', 'pg-real-key', {
  global: { fetch: rest.fetch },
  realtime: { transport: UnusedRealtimeTransport as never },
})
afterEach(() => {
  expect(rest.unsupported.splice(0)).toEqual([])
})

interface Seed {
  companyId: string
  userId: string
  entryId: string
  sourceType: string
  sourceId: string | null
}

/** A posted verifikat 5010 / 1930 of `booked` kr out, and how the bank row of -1000 kr points at it. */
async function seed(options: {
  booked?: number
  bank: 'direct' | 'direct_without_cash_account' | 'other_account' | 'part' | 'origin_only' | 'none'
}): Promise<Seed> {
  const { companyId, userId, fiscalPeriodId } = await seedCompany()
  const db = getPool()
  await db.query(
    `INSERT INTO chart_of_accounts(company_id,user_id,account_number,account_name,account_class,account_type,normal_balance)
     SELECT $1,$2,number,'Test '||number,substr(number,1,1)::int,'expense','debit' FROM unnest(ARRAY['1930','1931','5010','6570']) number`,
    [companyId, userId],
  )
  const cash = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const other = await insertCashAccount({ companyId, ledgerAccount: '1931' })
  const booked = options.booked ?? 1000
  const entryId = randomUUID()
  await db.query(
    `INSERT INTO journal_entries(id,company_id,user_id,fiscal_period_id,entry_date,description,status,source_type,voucher_number)
     VALUES($1,$2,$3,$4,'2026-06-01','PG inline bank leg','draft','manual',0)`,
    [entryId, companyId, userId, fiscalPeriodId],
  )
  await db.query(
    `INSERT INTO journal_entry_lines(journal_entry_id,account_number,debit_amount,credit_amount,sort_order)
     VALUES($1,'5010',$2,0,0),($1,'1930',0,$2,1)`,
    [entryId, booked],
  )
  await db.query('SELECT commit_journal_entry($1,$2)', [companyId, entryId])
  const cashAccountId = options.bank === 'direct_without_cash_account' ? null : options.bank === 'other_account' ? other : cash
  // Written past the binding guards: verifikat linked before they existed look like this, and the rule is asked of them too.
  const client = await getClient()
  let sourceType = 'manual'
  let sourceId: string | null = null
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    if (options.bank !== 'none') {
      const direct = options.bank === 'direct' || options.bank === 'direct_without_cash_account' || options.bank === 'other_account'
      const transactionId = await insertTransaction({ companyId, userId, amount: -1000, cashAccountId })
      if (direct) await client.query('UPDATE transactions SET journal_entry_id=$2 WHERE id=$1', [transactionId, entryId])
      if (options.bank === 'part') {
        await client.query(
          `INSERT INTO transaction_voucher_links(company_id,transaction_id,journal_entry_id,role,allocated_amount,user_id)
           VALUES($1,$2,$3,'bank_line',-400,$4)`,
          [companyId, transactionId, entryId, userId],
        )
      }
      if (options.bank === 'origin_only') {
        sourceType = 'bank_transaction'
        sourceId = transactionId
        await client.query('UPDATE journal_entries SET source_type=$2, source_id=$3 WHERE id=$1', [entryId, sourceType, sourceId])
      }
    }
    await client.query('COMMIT')
  } finally {
    client.release()
  }
  return { companyId, userId, entryId, sourceType, sourceId }
}

type Added = { account_number: string; debit_amount?: number; credit_amount?: number }

/** The database's answer to striking the verifikat's `strike` line and adding `added`: its refusal, or null. Rolled back. */
async function databaseRefuses(s: Seed, strike: string[], added: Added[]): Promise<string | null> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query<{ id: string }>(
      'SELECT id FROM journal_entry_lines WHERE journal_entry_id=$1 AND account_number = ANY($2)',
      [s.entryId, strike],
    )
    await client.query('SELECT correct_entry_lines_inline($1,$2,$3,$4,$5)', [
      s.companyId,
      s.entryId,
      rows.map((r) => r.id),
      JSON.stringify(added),
      s.userId,
    ])
    return null
  } catch (error) {
    return (error as Error).message
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

/** The dry run's answer for each account whose net the rättelse changes. */
async function dryRunRefuses(s: Seed, changed: Record<string, number>): Promise<string | null> {
  const anchor = await loadBankAnchor(supabase, s.companyId, { id: s.entryId, source_type: s.sourceType, source_id: s.sourceId })
  expect(anchor).not.toBeNull()
  for (const [account, netAfter] of Object.entries(changed)) {
    const refusal = bankLegRefusal(anchor!, account, netAfter)
    if (refusal) return refusal
  }
  return null
}

const NOT_AT_ALL = /kan inte ändras: verifikationen är kopplad till en banktransaktion/
const NOT_SO = /kan inte ändras så: verifikationen är kopplad till en banktransaktion på/

describe('the bank side of an inline rättelse: the dry run answers as the commit (pg)', () => {
  const MOVE_BANK = { strike: ['1930'], added: [{ account_number: '1931', credit_amount: 1000 }], changed: { '1930': 0, '1931': -1000 } }

  it.each(['direct', 'direct_without_cash_account'] as const)('refuses moving a linked bank leg to another bank account (%s)', async (bank) => {
    const s = await seed({ bank })
    expect(await databaseRefuses(s, MOVE_BANK.strike, MOVE_BANK.added)).toMatch(/verifikationen är kopplad till en banktransaktion/)
    expect(await dryRunRefuses(s, MOVE_BANK.changed)).toMatch(/verifikationen är kopplad till en banktransaktion/)
  })

  it('refuses a bank amount other than the bank\'s, and allows the bank\'s own', async () => {
    const s = await seed({ booked: 900, bank: 'direct' })
    const to = (amount: number) => [{ account_number: '1930', credit_amount: amount }, { account_number: '5010', debit_amount: amount }]
    expect(await databaseRefuses(s, ['1930', '5010'], to(950))).toMatch(NOT_SO)
    expect(await dryRunRefuses(s, { '1930': -950, '5010': 950 })).toMatch(NOT_SO)
    expect(await databaseRefuses(s, ['1930', '5010'], to(1000))).toBeNull()
    expect(await dryRunRefuses(s, { '1930': -1000, '5010': 1000 })).toBeNull()
  })

  it('refuses a change of an account the linked bank row does not sit on', async () => {
    const s = await seed({ booked: 900, bank: 'other_account' })
    const added = [{ account_number: '1930', credit_amount: 1000 }, { account_number: '5010', debit_amount: 1000 }]
    expect(await databaseRefuses(s, ['1930', '5010'], added)).toMatch(NOT_AT_ALL)
    expect(await dryRunRefuses(s, { '1930': -1000, '5010': 1000 })).toMatch(NOT_AT_ALL)
  })

  it('measures a verifikat that books part of a bank row against its part', async () => {
    const s = await seed({ booked: 300, bank: 'part' })
    const to = (amount: number) => [{ account_number: '1930', credit_amount: amount }, { account_number: '5010', debit_amount: amount }]
    expect(await databaseRefuses(s, ['1930', '5010'], to(1000))).toMatch(NOT_SO)
    expect(await dryRunRefuses(s, { '1930': -1000, '5010': 1000 })).toMatch(NOT_SO)
    expect(await databaseRefuses(s, ['1930', '5010'], to(400))).toBeNull()
    expect(await dryRunRefuses(s, { '1930': -400, '5010': 400 })).toBeNull()
  })

  it('refuses any change of the bank account when the bank row it was booked from no longer points back', async () => {
    const s = await seed({ bank: 'origin_only' })
    expect(await databaseRefuses(s, MOVE_BANK.strike, MOVE_BANK.added)).toMatch(NOT_AT_ALL)
    expect(await dryRunRefuses(s, MOVE_BANK.changed)).toMatch(NOT_AT_ALL)
  })

  it('allows it on a verifikat no bank row is linked to, and a change of the cost account on any', async () => {
    const unlinked = await seed({ bank: 'none' })
    expect(await databaseRefuses(unlinked, MOVE_BANK.strike, MOVE_BANK.added)).toBeNull()
    expect(await dryRunRefuses(unlinked, MOVE_BANK.changed)).toBeNull()
    const linked = await seed({ bank: 'direct' })
    expect(await databaseRefuses(linked, ['5010'], [{ account_number: '6570', debit_amount: 1000 }])).toBeNull()
    expect(await dryRunRefuses(linked, { '5010': 0, '6570': 1000 })).toBeNull()
  })
})
