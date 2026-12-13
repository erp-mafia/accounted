import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCashAccount, insertCompany } from './fixtures'
import { getPool } from './setup'

/**
 * Migration 20261203103100: every code in public.currencies can have an
 * invoice payee account. The payee default references public.currencies, and
 * the company_settings map the mirror writes from the defaults accepts the
 * same codes. CHF and CAD were refused by both before (500 on the payee
 * settings), and this test walks the whole currencies table, so a currency
 * added there without the map's list fails here.
 */

async function insertSettings(userId: string, companyId: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`,
    [userId, companyId],
  )
}

async function setDefault(companyId: string, currency: string, cashAccountId: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.invoice_payee_defaults (company_id, currency, cash_account_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (company_id, currency) DO UPDATE SET cash_account_id = EXCLUDED.cash_account_id`,
    [companyId, currency, cashAccountId],
  )
}

async function paymentAccounts(companyId: string): Promise<Record<string, Record<string, string>>> {
  const res = await getPool().query<{ invoice_payment_accounts: Record<string, Record<string, string>> }>(
    `SELECT invoice_payment_accounts FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return res.rows[0].invoice_payment_accounts
}

async function currencyCodes(): Promise<string[]> {
  const res = await getPool().query<{ code: string }>(`SELECT code FROM public.currencies ORDER BY sort_order, code`)
  return res.rows.map((row) => row.code)
}

async function companyWithPayeeAccount(currency: string) {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertSettings(userId, companyId)
  const account = await insertCashAccount({ companyId, ledgerAccount: '1923', currency })
  await getPool().query(
    `UPDATE public.cash_accounts
        SET payee_iban = 'SE4550000000058398257466', bic = 'SWEDSESS', invoice_payee = true
      WHERE id = $1`,
    [account],
  )
  return { companyId, account }
}

describe('invoice payee for every supported currency (20261203103100, 20261213114500)', () => {
  it('sets a payee default for each code in public.currencies and mirrors it into the map', async () => {
    const codes = await currencyCodes()
    expect(codes).toEqual(expect.arrayContaining(['SEK', 'CHF', 'CAD', 'AUD']))
    const { companyId, account } = await companyWithPayeeAccount('CHF')

    for (const code of codes) {
      await setDefault(companyId, code, account)
    }

    const map = await paymentAccounts(companyId)
    expect(Object.keys(map).sort()).toEqual([...codes].sort())
    expect(map.CHF).toEqual({ iban: 'SE4550000000058398257466', bic: 'SWEDSESS' })
    expect(map.CAD).toEqual({ iban: 'SE4550000000058398257466', bic: 'SWEDSESS' })

    // Clearing one default drops only that key.
    await getPool().query(
      `DELETE FROM public.invoice_payee_defaults WHERE company_id = $1 AND currency = 'CHF'`,
      [companyId],
    )
    const after = await paymentAccounts(companyId)
    expect(after.CHF).toBeUndefined()
    expect(after.CAD).toEqual({ iban: 'SE4550000000058398257466', bic: 'SWEDSESS' })
  })

  it('refuses a payee default in a code that is not in public.currencies', async () => {
    const { companyId, account } = await companyWithPayeeAccount('SEK')
    await expect(setDefault(companyId, 'XYZ', account)).rejects.toThrow(/invoice_payee_defaults_currency_fkey/)
  })

  it('takes a CHF or CAD entry written straight to the map, and still refuses an unknown code', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertSettings(userId, companyId)

    await getPool().query(
      `UPDATE public.company_settings
          SET invoice_payment_accounts = '{"CHF": {"iban": "CH9300762011623852957"}, "CAD": {"iban": "SE4550000000058398257466"}}'::jsonb
        WHERE company_id = $1`,
      [companyId],
    )
    expect((await paymentAccounts(companyId)).CHF).toEqual({ iban: 'CH9300762011623852957' })

    await expect(
      getPool().query(
        `UPDATE public.company_settings
            SET invoice_payment_accounts = '{"XYZ": {"iban": "SE4550000000058398257466"}}'::jsonb
          WHERE company_id = $1`,
        [companyId],
      ),
    ).rejects.toThrow(/company_settings_invoice_payment_account_currencies/)
  })
})
