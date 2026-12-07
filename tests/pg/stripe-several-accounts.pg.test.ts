import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCashAccount, insertCompany, insertCompanyMember, setActiveCompany } from './fixtures'
import { getPool } from './setup'

/**
 * Migration 20261207160000: a company connects several Stripe accounts, and
 * each account's balance is a cash account of its own per currency
 * (cash_accounts.payment_provider_account).
 */

async function seedCompany() {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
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

// Committed inserts persist across runs and the account index is global.
const account = () => `acct_pg_${randomUUID().slice(0, 12)}`

async function activate(companyId: string, userId: string, stripeAccountId: string) {
  return getPool().query(
    `INSERT INTO public.stripe_connections (company_id, user_id, status, stripe_account_id)
     VALUES ($1, $2, 'active', $3) RETURNING id`,
    [companyId, userId, stripeAccountId],
  )
}

async function mark(id: string, stripeAccountId: string | null) {
  return getPool().query(
    `UPDATE public.cash_accounts SET payment_provider = 'stripe', payment_provider_account = $2 WHERE id = $1`,
    [id, stripeAccountId],
  )
}

describe('several Stripe accounts in one company', () => {
  it('holds an active connection for each of two Stripe accounts', async () => {
    const { userId, companyId } = await seedCompany()
    await activate(companyId, userId, account())
    await activate(companyId, userId, account())
    const { rows } = await getPool().query(
      `SELECT count(*)::int AS n FROM public.stripe_connections WHERE company_id = $1 AND status = 'active'`,
      [companyId],
    )
    expect(rows[0].n).toBe(2)
  })

  it('refuses the same Stripe account active twice in one company', async () => {
    const { userId, companyId } = await seedCompany()
    const acct = account()
    await activate(companyId, userId, acct)
    expect(await codeOf(activate(companyId, userId, acct))).toBe('23505')
  })

  it('gives each Stripe account its own balance in a currency, and never two to one account', async () => {
    const { companyId } = await seedCompany()
    const [first, second] = [account(), account()]
    const firstSek = await insertCashAccount({ companyId, ledgerAccount: '1686' })
    const secondSek = await insertCashAccount({ companyId, ledgerAccount: '1931' })
    const secondAgain = await insertCashAccount({ companyId, ledgerAccount: '1935' })

    await mark(firstSek, first)
    await mark(secondSek, second)
    expect(await codeOf(mark(secondAgain, second))).toBe('23505')

    const { rows } = await getPool().query(
      `SELECT ledger_account, payment_provider_account FROM public.cash_accounts
        WHERE company_id = $1 AND payment_provider = 'stripe' ORDER BY ledger_account`,
      [companyId],
    )
    expect(rows).toEqual([
      { ledger_account: '1686', payment_provider_account: first },
      { ledger_account: '1931', payment_provider_account: second },
    ])
  })

  it('still refuses a second unstamped balance in one currency', async () => {
    const { companyId } = await seedCompany()
    const one = await insertCashAccount({ companyId, ledgerAccount: '1686' })
    const two = await insertCashAccount({ companyId, ledgerAccount: '1931' })
    await mark(one, null)
    expect(await codeOf(mark(two, null))).toBe('23505')
  })

  it('stamps an unstamped balance with its account, as the connection of a second account does', async () => {
    const { companyId } = await seedCompany()
    const acct = account()
    const legacy = await insertCashAccount({ companyId, ledgerAccount: '1686' })
    await mark(legacy, null)
    await mark(legacy, acct)
    const { rows } = await getPool().query(`SELECT payment_provider_account FROM public.cash_accounts WHERE id = $1`, [legacy])
    expect(rows).toEqual([{ payment_provider_account: acct }])
  })

  it('names an account only on a balance marked with its provider', async () => {
    const { companyId } = await seedCompany()
    const plain = await insertCashAccount({ companyId, ledgerAccount: '1940' })
    expect(await codeOf(getPool().query(
      `UPDATE public.cash_accounts SET payment_provider_account = $2 WHERE id = $1`,
      [plain, account()],
    ))).toBe('23514')
  })
})
