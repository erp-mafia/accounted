import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCashAccount, insertCompany, insertCompanyMember, setActiveCompany } from './fixtures'
import { getPool, withUserContext } from './setup'

/**
 * Migration 20261204141500: cash_accounts.payment_provider names the provider
 * whose balance an account is, so the Stripe feed finds its account wherever
 * it books (lib/cash-accounts/provider-balance.ts). The ledger change sets it
 * in the same UPDATE as the new number (lib/cash-accounts/ledger-change.ts),
 * as the owner or admin who makes the change.
 *
 * Migration 20261207030000: one marked account per provider, currency and
 * company, so a balance in another currency has an account of its own.
 */

async function seedCompany(role: 'owner' | 'admin' = 'owner') {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role })
  await setActiveCompany(userId, companyId)
  return { userId, companyId }
}

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

describe('cash_accounts.payment_provider', () => {
  it('moves the Stripe balance off 1686 and marks it in one UPDATE, as the company admin, logged as a routing change', async () => {
    const { userId, companyId } = await seedCompany('admin')
    const id = await insertCashAccount({ companyId, ledgerAccount: '1686' })

    await withUserContext(userId, async (client) => {
      const moved = await client.query(
        `UPDATE public.cash_accounts SET ledger_account = '1943', payment_provider = 'stripe'
          WHERE company_id = $1 AND id = $2 AND ledger_account = '1686' AND bank_connection_id IS NULL
          RETURNING ledger_account, payment_provider`,
        [companyId, id],
      )
      expect(moved.rows).toEqual([{ ledger_account: '1943', payment_provider: 'stripe' }])
      await client.query('RESET ROLE')
      const logged = await client.query(
        `SELECT old_state->>'ledger_account' AS old_ledger, new_state->>'ledger_account' AS new_ledger
           FROM public.audit_log WHERE table_name = 'cash_accounts' AND record_id = $1`,
        [id],
      )
      expect(logged.rows).toEqual([{ old_ledger: '1686', new_ledger: '1943' }])
    })
  })

  it('marks one Stripe balance per currency: a USD balance beside the SEK one, never a second in USD', async () => {
    const { companyId } = await seedCompany()
    const sek = await insertCashAccount({ companyId, ledgerAccount: '1686' })
    const usd = await insertCashAccount({ companyId, ledgerAccount: '1935', currency: 'USD' })
    const secondUsd = await insertCashAccount({ companyId, ledgerAccount: '1936', currency: 'USD' })
    const pool = getPool()

    await pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [sek])
    await pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [usd])
    const refused = await codeOf(pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [secondUsd]))
    expect(refused).toBe('23505')

    const marked = await pool.query(
      `SELECT currency FROM public.cash_accounts WHERE company_id = $1 AND payment_provider = 'stripe' ORDER BY currency`,
      [companyId],
    )
    expect(marked.rows.map((r: { currency: string }) => r.currency)).toEqual(['SEK', 'USD'])
  })

  it('takes the feed\'s insert of a marked balance in a new currency', async () => {
    const { companyId } = await seedCompany()
    const pool = getPool()
    await insertCashAccount({ companyId, ledgerAccount: '1686' })
    const inserted = await pool.query(
      `INSERT INTO public.cash_accounts
         (company_id, ledger_account, currency, name, enabled, is_primary, invoice_payee, source, payment_provider)
       VALUES ($1, '1935', 'USD', 'Stripe-saldo USD', true, false, false, 'manual', 'stripe')
       RETURNING payment_provider, currency`,
      [companyId],
    )
    expect(inserted.rows).toEqual([{ payment_provider: 'stripe', currency: 'USD' }])
  })

  it('marks one Stripe balance per company, and each company its own', async () => {
    const first = await seedCompany()
    const second = await seedCompany()
    const marked = await insertCashAccount({ companyId: first.companyId, ledgerAccount: '1943' })
    const other = await insertCashAccount({ companyId: first.companyId, ledgerAccount: '1686' })
    const elsewhere = await insertCashAccount({ companyId: second.companyId, ledgerAccount: '1686' })
    const pool = getPool()

    await pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [marked])
    expect(await codeOf(pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [other]))).toBe('23505')
    await pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [elsewhere])

    const rows = await pool.query(
      `SELECT id, payment_provider FROM public.cash_accounts WHERE id = ANY($1::uuid[]) ORDER BY ledger_account`,
      [[marked, other, elsewhere]],
    )
    expect(Object.fromEntries(rows.rows.map((r: { id: string; payment_provider: string | null }) => [r.id, r.payment_provider]))).toEqual({
      [marked]: 'stripe',
      [other]: null,
      [elsewhere]: 'stripe',
    })
  })

  it('never lets a bank connection take over the Stripe balance', async () => {
    // The bank picker takes over a manual row with no IBAN on the number it
    // is given (promote_psd2_cash_account): it must not take over the balance
    // and bind a bank's rows to it.
    const { userId, companyId } = await seedCompany()
    const pool = getPool()
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO public.bank_connections (user_id, company_id, provider, status, session_id)
       VALUES ($1, $2, 'seb-se', 'active', $3) RETURNING id`,
      [userId, companyId, randomUUID()],
    )
    const balance = await insertCashAccount({ companyId, ledgerAccount: '1943' })
    await pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [balance])

    expect(await codeOf(pool.query(
      `UPDATE public.cash_accounts SET bank_connection_id = $2, external_uid = 'acc-1' WHERE id = $1`,
      [balance, rows[0]!.id],
    ))).toBe('23514')
    const bankRow = await insertCashAccount({ companyId, ledgerAccount: '1930', bankConnectionId: rows[0]!.id, externalUid: 'acc-2' })
    expect(await codeOf(pool.query(`UPDATE public.cash_accounts SET payment_provider = 'stripe' WHERE id = $1`, [bankRow]))).toBe('23514')
  })

  it('names no provider it does not know', async () => {
    const { companyId } = await seedCompany()
    const id = await insertCashAccount({ companyId, ledgerAccount: '1686' })
    expect(await codeOf(getPool().query(`UPDATE public.cash_accounts SET payment_provider = 'klarna' WHERE id = $1`, [id]))).toBe('23514')
  })
})
