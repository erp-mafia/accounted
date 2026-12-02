import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * The invoice PDF layout (migration 20261201224712_company_settings_invoice_layout.sql):
 * every company starts on the standard layout, and the column holds only the
 * layouts the renderer knows.
 */

async function seedSettings(): Promise<string> {
  const { companyId, userId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`,
    [userId, companyId],
  )
  return companyId
}

async function layoutOf(companyId: string): Promise<string> {
  const { rows } = await getPool().query<{ invoice_layout: string }>(
    `SELECT invoice_layout FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return rows[0]!.invoice_layout
}

describe('company_settings.invoice_layout (pg)', () => {
  it('starts on the standard layout', async () => {
    expect(await layoutOf(await seedSettings())).toBe('standard')
  })

  it('takes each layout the renderer knows', async () => {
    const companyId = await seedSettings()
    for (const layout of ['letter', 'centered', 'standard']) {
      await getPool().query(`UPDATE public.company_settings SET invoice_layout = $2 WHERE company_id = $1`, [companyId, layout])
      expect(await layoutOf(companyId)).toBe(layout)
    }
  })

  it('refuses a layout it does not know, and no layout at all', async () => {
    const companyId = await seedSettings()
    await expect(
      getPool().query(`UPDATE public.company_settings SET invoice_layout = 'modern' WHERE company_id = $1`, [companyId]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'company_settings_invoice_layout_check' })
    await expect(
      getPool().query(`UPDATE public.company_settings SET invoice_layout = NULL WHERE company_id = $1`, [companyId]),
    ).rejects.toMatchObject({ code: '23502' })
    expect(await layoutOf(companyId)).toBe('standard')
  })
})
