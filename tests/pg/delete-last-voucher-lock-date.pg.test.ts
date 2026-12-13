import { describe, expect, it, vi } from 'vitest'
import { insertAuthUser, insertCompanyMember, insertDraftJournalEntry, insertPostedJournalEntry, seedCompany } from './fixtures'
import { getPool, withUserContext } from './setup'

/**
 * Covers 20261211075112_delete_last_voucher_follows_lock_date.
 *
 * "Radera" on the last verifikat of a series follows the company's lock date
 * (company_settings.bookkeeping_locked_through) as it follows a locked or
 * closed fiscal year: a posted verifikat dated on or before it stays, with
 * the refusal a rättelse there gets. A draft is no verifikat, so it is
 * deleted whatever its date, and so is a storno dated after the lock date,
 * whatever date its original has (draft-posting-lock-date.pg.test.ts).
 */

type Company = Awaited<ReturnType<typeof seedCompany>>

const BEFORE = '2026-03-14'
const DAY = '2026-03-31'
const DAY_AFTER = '2026-04-01'
const LOCK_DATE = 'Bokföringen är låst t.o.m. 2026-03-31: använd rättelseverifikat (storno).'

async function company(): Promise<Company> {
  const c = await seedCompany()
  await getPool().query('INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)', [c.userId, c.companyId])
  return c
}

/** The one posted verifikat of the company's series, so its last. */
const lastVoucher = (c: Company, entryDate: string) => insertPostedJournalEntry({ ...c, entryDate, voucherNumber: 1 })

const lockThrough = (c: Company, day: string | null) =>
  getPool().query('UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1', [c.companyId, day])

/** delete_last_voucher as a signed-in user, the owner unless another is named; rolled back afterwards. */
function remove(c: Company, entryId: string, userId = c.userId): Promise<Record<string, unknown>> {
  return withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ result: Record<string, unknown> }>(
      'SELECT public.delete_last_voucher($1, $2) AS result',
      [c.companyId, entryId],
    )
    return rows[0]!.result
  })
}

describe('deleting the last verifikat of a series', () => {
  it.each([
    ['before the lock date', BEFORE],
    ['on the lock date', DAY],
  ])('refuses one dated %s', async (_when, entryDate) => {
    const c = await company()
    const id = await lastVoucher(c, entryDate)
    await lockThrough(c, DAY)

    await expect(remove(c, id)).rejects.toMatchObject({ code: 'P0001', message: LOCK_DATE })
  })

  it('refuses an admin as it refuses the owner', async () => {
    const c = await company()
    const id = await lastVoucher(c, DAY)
    const admin = await insertAuthUser()
    await insertCompanyMember({ companyId: c.companyId, userId: admin, role: 'admin' })
    await lockThrough(c, DAY)

    await expect(remove(c, id, admin)).rejects.toThrow(LOCK_DATE)
  })

  it('deletes one dated the day after the lock date', async () => {
    const c = await company()
    const id = await lastVoucher(c, DAY_AFTER)
    await lockThrough(c, DAY)

    expect(await remove(c, id)).toMatchObject({ deleted: true, voucher_number: 1 })
  })

  it('deletes one in a company with no lock date', async () => {
    const c = await company()
    const id = await lastVoucher(c, BEFORE)

    expect(await remove(c, id)).toMatchObject({ deleted: true, voucher_number: 1 })
  })

  it('deletes it when the lock date has been moved back before it', async () => {
    const c = await company()
    const id = await lastVoucher(c, DAY)
    await lockThrough(c, DAY)
    await lockThrough(c, '2026-03-30')

    expect(await remove(c, id)).toMatchObject({ deleted: true, voucher_number: 1 })
  })

  it("is not held by another company's lock date", async () => {
    const [mine, theirs] = [await company(), await company()]
    const id = await lastVoucher(mine, DAY)
    await lockThrough(theirs, DAY)

    expect(await remove(mine, id)).toMatchObject({ deleted: true, voucher_number: 1 })
  })

  it('deletes a draft dated before the lock date', async () => {
    const c = await company()
    const id = await insertDraftJournalEntry({ ...c, entryDate: BEFORE })
    await lockThrough(c, DAY)

    expect(await remove(c, id)).toMatchObject({ deleted: true, was_draft: true })
  })

  it('keeps the answer of a locked or closed fiscal year, whatever the lock date', async () => {
    const c = await company()
    const id = await lastVoucher(c, DAY)
    await lockThrough(c, DAY)

    await getPool().query('UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1', [c.fiscalPeriodId])
    await expect(remove(c, id)).rejects.toThrow('Cannot delete voucher in a locked fiscal period')

    await getPool().query('UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1', [c.fiscalPeriodId])
    await expect(remove(c, id)).rejects.toThrow('Cannot delete voucher in a closed fiscal period')
  })

  it.each([
    ['a verifikat', (c: Company) => lastVoucher(c, DAY_AFTER)],
    ['a draft', (c: Company) => insertDraftJournalEntry({ ...c, entryDate: DAY_AFTER })],
  ])('lowers the delete flag once %s is gone', async (_what, make) => {
    const c = await company()
    const id = await make(c)

    const flag = await withUserContext(c.userId, async (client) => {
      await client.query('SELECT public.delete_last_voucher($1, $2)', [c.companyId, id])
      const { rows } = await client.query<{ flag: string }>(`SELECT current_setting('gnubok.allow_delete', true) AS flag`)
      return rows[0]!.flag
    })
    expect(flag).toBe('')
  })

  it('reads a lock date that is being saved as the delete begins', async () => {
    const c = await company()
    const id = await lastVoucher(c, DAY)
    const saver = await getPool().connect()
    try {
      // The save holds the fiscal years (guard_sie_company_lock_date), so the delete waits for it.
      await saver.query('BEGIN')
      await saver.query('UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1', [c.companyId, DAY])
      const refused = expect(remove(c, id)).rejects.toThrow(LOCK_DATE)
      await vi.waitFor(
        async () => {
          const { rows } = await getPool().query(
            `SELECT 1 FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%delete_last_voucher%' AND datname = current_database()`,
          )
          expect(rows).toHaveLength(1)
        },
        { timeout: 10_000 },
      )
      await saver.query('COMMIT')
      await refused
    } finally {
      await saver.query('ROLLBACK').catch(() => {})
      saver.release()
    }
  })
})
