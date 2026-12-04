import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

/**
 * The project row on the invoice PDF (migration
 * 20261203230000_invoice_show_project.sql): off for every company until it
 * turns it on, a plain on/off, and written by a member of the company under
 * RLS like the other invoice layout switches.
 */

async function seedSettings(): Promise<{ companyId: string; userId: string }> {
  const { companyId, userId } = await seedCompany()
  // seedCompany() does not create company_settings (create_company_with_owner does).
  await getPool().query(`INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`, [userId, companyId])
  return { companyId, userId }
}

async function showProjectOf(companyId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ invoice_show_project: boolean }>(
    `SELECT invoice_show_project FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return rows[0]!.invoice_show_project
}

describe('company_settings.invoice_show_project (pg)', () => {
  it('is off for a new company', async () => {
    const { companyId } = await seedSettings()
    expect(await showProjectOf(companyId)).toBe(false)
  })

  it('refuses null: the PDF reads a plain on/off', async () => {
    const { companyId } = await seedSettings()
    await expect(
      getPool().query(`UPDATE public.company_settings SET invoice_show_project = NULL WHERE company_id = $1`, [companyId]),
    ).rejects.toMatchObject({ code: '23502' })
    expect(await showProjectOf(companyId)).toBe(false)
  })

  it('is written by a member of the company under RLS, and not by anyone else', async () => {
    const { companyId, userId } = await seedSettings()
    const stranger = await seedCompany()

    const own = await withUserContext(userId, (client) =>
      client.query(
        `UPDATE public.company_settings SET invoice_show_project = true WHERE company_id = $1 RETURNING invoice_show_project`,
        [companyId],
      ),
    )
    expect(own.rows).toEqual([{ invoice_show_project: true }])

    const foreign = await withUserContext(stranger.userId, (client) =>
      client.query(`UPDATE public.company_settings SET invoice_show_project = false WHERE company_id = $1`, [companyId]),
    )
    expect(foreign.rowCount).toBe(0)
    // withUserContext rolls its transaction back: the member's write above is
    // proven by its RETURNING, and nothing is left behind.
    expect(await showProjectOf(companyId)).toBe(false)
  })
})
