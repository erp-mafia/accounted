import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * The size of the logo on the invoice PDF (migration
 * 20261229074633_company_settings_invoice_logo_size.sql): every company
 * starts on the size it has always had, and the column holds only the sizes
 * the renderer knows.
 */

async function seedSettings(): Promise<string> {
  const { companyId, userId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`,
    [userId, companyId],
  )
  return companyId
}

async function sizeOf(companyId: string): Promise<string> {
  const { rows } = await getPool().query<{ invoice_logo_size: string }>(
    `SELECT invoice_logo_size FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return rows[0]!.invoice_logo_size
}

describe('company_settings.invoice_logo_size (pg)', () => {
  it('starts on the standard size', async () => {
    expect(await sizeOf(await seedSettings())).toBe('standard')
  })

  it('takes each size the renderer knows', async () => {
    const companyId = await seedSettings()
    for (const size of ['small', 'large', 'standard']) {
      await getPool().query(`UPDATE public.company_settings SET invoice_logo_size = $2 WHERE company_id = $1`, [companyId, size])
      expect(await sizeOf(companyId)).toBe(size)
    }
  })

  it('refuses a size it does not know, and no size at all', async () => {
    const companyId = await seedSettings()
    await expect(
      getPool().query(`UPDATE public.company_settings SET invoice_logo_size = 'huge' WHERE company_id = $1`, [companyId]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'company_settings_invoice_logo_size_check' })
    await expect(
      getPool().query(`UPDATE public.company_settings SET invoice_logo_size = NULL WHERE company_id = $1`, [companyId]),
    ).rejects.toMatchObject({ code: '23502' })
    expect(await sizeOf(companyId)).toBe('standard')
  })
})
