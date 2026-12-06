import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

/**
 * The receipts series (migration
 * 20261204160000_company_settings_receipt_voucher_series.sql): blank for every
 * company until it sets one, one letter A-Z when set, and written by a member
 * of the company under RLS like the other series settings.
 */

async function seedSettings(): Promise<{ companyId: string; userId: string }> {
  const { companyId, userId } = await seedCompany()
  // seedCompany() does not create company_settings (create_company_with_owner does).
  await getPool().query(`INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`, [userId, companyId])
  return { companyId, userId }
}

async function receiptSeriesOf(companyId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ receipt_voucher_series: string | null }>(
    `SELECT receipt_voucher_series FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return rows[0]!.receipt_voucher_series
}

describe('company_settings.receipt_voucher_series (pg)', () => {
  it('is blank for a new company: every voucher follows its type', async () => {
    const { companyId } = await seedSettings()
    expect(await receiptSeriesOf(companyId)).toBeNull()
  })

  it('takes one letter A-Z and can be cleared again', async () => {
    const { companyId } = await seedSettings()
    await getPool().query(`UPDATE public.company_settings SET receipt_voucher_series = 'K' WHERE company_id = $1`, [companyId])
    expect(await receiptSeriesOf(companyId)).toBe('K')
    await getPool().query(`UPDATE public.company_settings SET receipt_voucher_series = NULL WHERE company_id = $1`, [companyId])
    expect(await receiptSeriesOf(companyId)).toBeNull()
  })

  it.each(['k', 'KV', '', '1'])('refuses %j: a series is one letter A-Z', async (value) => {
    const { companyId } = await seedSettings()
    await expect(
      getPool().query(`UPDATE public.company_settings SET receipt_voucher_series = $2 WHERE company_id = $1`, [companyId, value]),
    ).rejects.toMatchObject({ code: '23514' })
    expect(await receiptSeriesOf(companyId)).toBeNull()
  })

  it('is written by a member of the company under RLS, and not by anyone else', async () => {
    const { companyId, userId } = await seedSettings()
    const stranger = await seedCompany()

    const own = await withUserContext(userId, (client) =>
      client.query(
        `UPDATE public.company_settings SET receipt_voucher_series = 'K' WHERE company_id = $1 RETURNING receipt_voucher_series`,
        [companyId],
      ),
    )
    expect(own.rows).toEqual([{ receipt_voucher_series: 'K' }])

    const foreign = await withUserContext(stranger.userId, (client) =>
      client.query(`UPDATE public.company_settings SET receipt_voucher_series = 'Q' WHERE company_id = $1`, [companyId]),
    )
    expect(foreign.rowCount).toBe(0)
    // withUserContext rolls its transaction back: the member's write above is
    // proven by its RETURNING, and nothing is left behind.
    expect(await receiptSeriesOf(companyId)).toBeNull()
  })
})
