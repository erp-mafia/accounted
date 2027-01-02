import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { seedCompany, setActiveCompany } from './fixtures'

/**
 * Automatic reminders (migrations 20261027120300_reminders_automatic_mode.sql
 * and 20270102173000_reminders_first_automatic_and_promised_day.sql): only
 * Accounted sets company_settings.reminders_automatic_at/by/max_level, and
 * turning reminders off turns automatic off with them.
 */

async function seedSettings(): Promise<{ companyId: string; userId: string }> {
  const seeded = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, send_invoice_reminders) VALUES ($1, $2, true)`,
    [seeded.userId, seeded.companyId],
  )
  return seeded
}

async function automaticOf(companyId: string): Promise<{ at: Date | null; by: string | null }> {
  const { rows } = await getPool().query<{ reminders_automatic_at: Date | null; reminders_automatic_by: string | null }>(
    `SELECT reminders_automatic_at, reminders_automatic_by FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  return { at: rows[0]!.reminders_automatic_at, by: rows[0]!.reminders_automatic_by }
}

describe('company_settings.reminders_automatic_at (pg)', () => {
  it('is set by Accounted, and cleared when reminders are turned off', async () => {
    const { companyId, userId } = await seedSettings()
    await getPool().query(`UPDATE public.company_settings SET reminders_automatic_at = now(), reminders_automatic_by = $2 WHERE company_id = $1`, [companyId, userId])
    expect(await automaticOf(companyId)).toMatchObject({ by: userId })

    await getPool().query(`UPDATE public.company_settings SET send_invoice_reminders = false WHERE company_id = $1`, [companyId])
    expect(await automaticOf(companyId)).toEqual({ at: null, by: null })
  })

  it('stays off while reminders are off', async () => {
    const { companyId, userId } = await seedSettings()
    await getPool().query(`UPDATE public.company_settings SET send_invoice_reminders = false WHERE company_id = $1`, [companyId])
    await getPool().query(`UPDATE public.company_settings SET reminders_automatic_at = now(), reminders_automatic_by = $2 WHERE company_id = $1`, [companyId, userId])
    expect(await automaticOf(companyId)).toEqual({ at: null, by: null })
  })

  it("ignores a member's own write to it", async () => {
    const { companyId, userId } = await seedSettings()
    await setActiveCompany(userId, companyId)
    const written = await withUserContext(userId, async (client) => {
      await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`)
      await client.query(`UPDATE public.company_settings SET reminders_automatic_at = now(), reminders_automatic_by = $2 WHERE company_id = $1`, [companyId, userId])
      const { rows } = await client.query<{ reminders_automatic_at: Date | null }>(
        `SELECT reminders_automatic_at FROM public.company_settings WHERE company_id = $1`,
        [companyId],
      )
      return rows[0]?.reminders_automatic_at ?? null
    })
    expect(written).toBeNull()
  })
})

describe('company_settings.reminders_automatic_max_level (pg)', () => {
  const setLevel = (companyId: string, userId: string, level: number | null) =>
    getPool().query(
      `UPDATE public.company_settings
       SET reminders_automatic_at = now(), reminders_automatic_by = $2, reminders_automatic_max_level = $3 WHERE company_id = $1`,
      [companyId, userId, level],
    )
  async function levelOf(companyId: string): Promise<number | null> {
    const { rows } = await getPool().query<{ level: number | null }>(
      `SELECT reminders_automatic_max_level AS level FROM public.company_settings WHERE company_id = $1`,
      [companyId],
    )
    return rows[0]!.level
  }

  it('is the first level, every level, or nothing', async () => {
    const { companyId, userId } = await seedSettings()
    for (const level of [1, 3, null]) {
      await setLevel(companyId, userId, level)
      expect(await levelOf(companyId)).toBe(level)
    }
    await expect(setLevel(companyId, userId, 2)).rejects.toMatchObject({ code: '23514' })
  })

  it('is cleared when reminders are turned off, and stays off while they are', async () => {
    const { companyId, userId } = await seedSettings()
    await setLevel(companyId, userId, 1)
    await getPool().query(`UPDATE public.company_settings SET send_invoice_reminders = false WHERE company_id = $1`, [companyId])
    expect(await levelOf(companyId)).toBeNull()
    // The column alone fires the guard too.
    await getPool().query(`UPDATE public.company_settings SET reminders_automatic_max_level = 1 WHERE company_id = $1`, [companyId])
    expect(await levelOf(companyId)).toBeNull()
  })

  it("keeps a member's own write off it: the first step cannot be raised to every level", async () => {
    const { companyId, userId } = await seedSettings()
    await setLevel(companyId, userId, 1)
    await setActiveCompany(userId, companyId)
    const level = await withUserContext(userId, async (client) => {
      await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`)
      const written = await client.query(`UPDATE public.company_settings SET reminders_automatic_max_level = 3 WHERE company_id = $1`, [companyId])
      expect(written.rowCount).toBe(1)
      const { rows } = await client.query<{ level: number | null }>(
        `SELECT reminders_automatic_max_level AS level FROM public.company_settings WHERE company_id = $1`,
        [companyId],
      )
      return rows[0]!.level
    })
    expect(level).toBe(1)
  })

  it('reaches the daily run with the rest of the switch', async () => {
    const { companyId, userId } = await seedSettings()
    await getPool().query(`UPDATE public.company_settings SET reminders_enabled_at = COALESCE(reminders_enabled_at, now()) WHERE company_id = $1`, [companyId])
    await setLevel(companyId, userId, 1)
    const rows = await runAsServiceRole(async (client) => {
      const result = await client.query<{ company_id: string; reminders_automatic_max_level: number | null }>(
        `SELECT * FROM public.list_reminder_batch_companies()`,
      )
      return result.rows
    })
    expect(rows.find((row) => row.company_id === companyId)).toMatchObject({ reminders_automatic_max_level: 1 })
  })
})
