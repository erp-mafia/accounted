import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * The small-business exemption (migration
 * 20261201131000_company_settings_vat_small_business_exemption.sql): a
 * company registered for VAT never has it on, whoever writes the row, and
 * two settings saves that cross cannot leave both on.
 */

async function seedSettings(vatRegistered: boolean | null): Promise<string> {
  const { companyId, userId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, vat_registered, vat_small_business_exemption) VALUES ($1, $2, $3, true)`,
    [userId, companyId, vatRegistered],
  )
  return companyId
}

async function flagsOf(companyId: string): Promise<{ vat_registered: boolean | null; vat_small_business_exemption: boolean }> {
  const { rows } = await getPool().query<{ vat_registered: boolean | null; vat_small_business_exemption: boolean }>(
    `SELECT vat_registered, vat_small_business_exemption FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return rows[0]!
}

describe('company_settings.vat_small_business_exemption (pg)', () => {
  it('stays on for a company outside the VAT register', async () => {
    const companyId = await seedSettings(false)
    expect(await flagsOf(companyId)).toEqual({ vat_registered: false, vat_small_business_exemption: true })
  })

  it('is stored off for a registered company, or one whose registration is unknown', async () => {
    expect((await flagsOf(await seedSettings(true))).vat_small_business_exemption).toBe(false)
    expect((await flagsOf(await seedSettings(null))).vat_small_business_exemption).toBe(false)

    const companyId = await seedSettings(true)
    await getPool().query(`UPDATE public.company_settings SET vat_small_business_exemption = true WHERE company_id = $1`, [companyId])
    expect((await flagsOf(companyId)).vat_small_business_exemption).toBe(false)
  })

  it('is turned off when the company registers', async () => {
    const companyId = await seedSettings(false)
    await getPool().query(`UPDATE public.company_settings SET vat_registered = true WHERE company_id = $1`, [companyId])
    expect(await flagsOf(companyId)).toEqual({ vat_registered: true, vat_small_business_exemption: false })
  })

  it('cannot be left on by a save that crosses one registering the company', async () => {
    const companyId = await seedSettings(false)
    await getPool().query(`UPDATE public.company_settings SET vat_small_business_exemption = false WHERE company_id = $1`, [companyId])

    const registering = await getPool().connect()
    const exempting = await getPool().connect()
    try {
      const { rows } = await exempting.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await registering.query('BEGIN')
      await registering.query(`UPDATE public.company_settings SET vat_registered = true WHERE company_id = $1`, [companyId])
      // The second save starts while the row still reads unregistered and
      // waits on the first one's lock.
      const blocked = exempting.query(`UPDATE public.company_settings SET vat_small_business_exemption = true WHERE company_id = $1`, [companyId])
      for (let i = 0; i < 50; i++) {
        const waiting = await getPool().query(`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [rows[0]!.pid])
        if (waiting.rowCount) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await registering.query('COMMIT')
      await blocked
    } finally {
      registering.release()
      exempting.release()
    }

    expect(await flagsOf(companyId)).toEqual({ vat_registered: true, vat_small_business_exemption: false })
  })
})
