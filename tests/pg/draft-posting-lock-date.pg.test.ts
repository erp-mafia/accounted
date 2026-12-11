import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { insertBalancedLines, insertDraftJournalEntry, insertPostedJournalEntry, seedCompany, setActiveCompany } from './fixtures'
import { getPool, runAsServiceRole, withUserContext } from './setup'

/**
 * A draft is posted by the same lock date as a new verifikat is made by
 * (company_settings.bookkeeping_locked_through): one that was saved before
 * the lock date reached its day stays a draft, whatever posts it. A locked or
 * closed fiscal year refuses it too, and neither stands in the way of what is
 * no posting of a draft: a storno's original, a deleted storno's original, a
 * cancelled draft.
 */

type Company = Awaited<ReturnType<typeof seedCompany>>

const DAY = '2026-03-31'
const DAY_AFTER = '2026-04-01'
const LOCK_DATE = /Bokföringen är låst t\.o\.m\. 2026-03-31\. Kan inte skapa verifikation med datum 2026-03-31\./
const LOCKED_YEAR = /Cannot write to locked\/closed fiscal period/

async function company(): Promise<Company> {
  const seeded = await seedCompany()
  await setActiveCompany(seeded.userId, seeded.companyId)
  await getPool().query('INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)', [seeded.userId, seeded.companyId])
  return seeded
}

async function draft(c: Company, entryDate = DAY): Promise<string> {
  const id = await insertDraftJournalEntry({ ...c, entryDate })
  await insertBalancedLines(id)
  return id
}

const lockThrough = (c: Company, day: string | null) =>
  getPool().query('UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1', [c.companyId, day])

const lockYear = (c: Company) =>
  getPool().query('UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1', [c.fiscalPeriodId])

const closeYear = (c: Company) =>
  getPool().query('UPDATE public.fiscal_periods SET is_closed = true, closed_at = now(), locked_at = now() WHERE id = $1', [c.fiscalPeriodId])

async function statusOf(id: string): Promise<string> {
  const { rows } = await getPool().query<{ status: string }>('SELECT status FROM public.journal_entries WHERE id = $1', [id])
  return rows[0]!.status
}

/** The last number the sequence has given out, null before the first. */
async function lastNumber(c: Company): Promise<number | null> {
  const { rows } = await getPool().query<{ last_number: number }>(
    'SELECT last_number FROM public.voucher_sequences WHERE company_id = $1 AND fiscal_period_id = $2',
    [c.companyId, c.fiscalPeriodId],
  )
  return rows[0]?.last_number ?? null
}

const commit = (client: PoolClient, c: Company, id: string) =>
  client.query<{ voucher_number: number }>('SELECT * FROM public.commit_journal_entry($1, $2, $3, NULL, $4, $5)', [
    c.companyId,
    id,
    'user_accept',
    'user',
    'Test',
  ])

const commitReviewed = (client: PoolClient, c: Company, id: string, reviewer: string | null) =>
  client.query('SELECT * FROM public.commit_reviewed_journal_entry($1, $2, $3)', [c.companyId, id, reviewer])

const writePosted = (client: PoolClient, id: string, number: number) =>
  client.query(`UPDATE public.journal_entries SET status = 'posted', voucher_number = $2 WHERE id = $1`, [id, number])

/** The database's doors to a posted verifikat, for a draft that is already saved. */
const DOORS: Array<[door: string, post: (c: Company, id: string) => Promise<unknown>]> = [
  ['commit_journal_entry, a member', (c, id) => withUserContext(c.userId, (client) => commit(client, c, id))],
  ['commit_journal_entry, the server', (c, id) => runAsServiceRole((client) => commit(client, c, id))],
  ['commit_reviewed_journal_entry, a member', (c, id) => withUserContext(c.userId, (client) => commitReviewed(client, c, id, null))],
  ['commit_reviewed_journal_entry, the server', (c, id) => runAsServiceRole((client) => commitReviewed(client, c, id, c.userId))],
  ['a status written by the server', (c, id) => runAsServiceRole((client) => writePosted(client, id, 7))],
  [
    'a status written by a member, under a number the sequence has given out',
    async (c, id) => {
      await getPool().query(
        `INSERT INTO public.voucher_sequences (company_id, user_id, fiscal_period_id, voucher_series, last_number) VALUES ($1, $2, $3, 'A', 7)`,
        [c.companyId, c.userId, c.fiscalPeriodId],
      )
      await withUserContext(c.userId, (client) => writePosted(client, id, 7))
    },
  ],
]

describe('a draft saved before the lock date reached its day', () => {
  it.each(DOORS)('stays a draft: %s', async (_door, post) => {
    const c = await company()
    const id = await draft(c)
    await lockThrough(c, DAY)

    await expect(post(c, id)).rejects.toThrow(LOCK_DATE)
    expect(await statusOf(id)).toBe('draft')
  })

  it('uses no voucher number, and takes the next one when the lock date is moved back', async () => {
    const c = await company()
    const [first, second] = [await draft(c), await draft(c)]
    await runAsServiceRole((client) => commit(client, c, first))
    await lockThrough(c, DAY)

    await expect(runAsServiceRole((client) => commit(client, c, second))).rejects.toThrow(LOCK_DATE)
    expect(await lastNumber(c)).toBe(1)

    await lockThrough(c, '2026-03-30')
    const { rows } = await runAsServiceRole((client) => commit(client, c, second))
    expect(rows).toEqual([{ voucher_number: 2 }])
  })

  it('is judged on its own day: the day after the lock date is posted', async () => {
    const c = await company()
    const [onTheDay, theDayAfter] = [await draft(c, DAY), await draft(c, DAY_AFTER)]
    await lockThrough(c, DAY)

    await expect(runAsServiceRole((client) => commit(client, c, onTheDay))).rejects.toThrow(LOCK_DATE)
    await runAsServiceRole((client) => commit(client, c, theDayAfter))

    expect([await statusOf(onTheDay), await statusOf(theDayAfter)]).toEqual(['draft', 'posted'])
  })

  it('is posted on a day moved past the lock date', async () => {
    const c = await company()
    const id = await draft(c)
    await lockThrough(c, DAY)

    await runAsServiceRole(async (client) => {
      await client.query('UPDATE public.journal_entries SET entry_date = $2 WHERE id = $1', [id, DAY_AFTER])
      await commit(client, c, id)
    })

    expect(await statusOf(id)).toBe('posted')
  })

  it("is not held by another company's lock date", async () => {
    const [mine, theirs] = [await company(), await company()]
    const id = await draft(mine)
    await lockThrough(theirs, DAY)

    await runAsServiceRole((client) => commit(client, mine, id))

    expect(await statusOf(id)).toBe('posted')
  })
})

describe('a draft saved before its year was locked or closed', () => {
  it.each(DOORS)('stays a draft in a locked year: %s', async (_door, post) => {
    const c = await company()
    const id = await draft(c)
    await lockYear(c)

    await expect(post(c, id)).rejects.toThrow(LOCKED_YEAR)
    expect(await statusOf(id)).toBe('draft')
  })

  it.each(DOORS)('stays a draft in a closed year: %s', async (_door, post) => {
    const c = await company()
    const id = await draft(c)
    await closeYear(c)

    await expect(post(c, id)).rejects.toThrow(LOCKED_YEAR)
    expect(await statusOf(id)).toBe('draft')
  })
})

describe('what is no posting of a draft, behind the lock date', () => {
  /** A posted verifikat on DAY, behind the lock date, and a storno draft of it on the day after. */
  async function reversalBehindTheLockDate() {
    const c = await company()
    const originalId = await insertPostedJournalEntry({ ...c, entryDate: DAY, voucherNumber: 1 })
    await getPool().query(
      `INSERT INTO public.voucher_sequences (company_id, user_id, fiscal_period_id, voucher_series, last_number) VALUES ($1, $2, $3, 'A', 1)`,
      [c.companyId, c.userId, c.fiscalPeriodId],
    )
    await lockThrough(c, DAY)
    const stornoId = await insertDraftJournalEntry({ ...c, entryDate: DAY_AFTER, sourceType: 'storno' })
    await getPool().query('UPDATE public.journal_entries SET reverses_id = $2 WHERE id = $1', [stornoId, originalId])
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       SELECT $1, account_number, credit_amount, debit_amount FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
      [stornoId, originalId],
    )
    await runAsServiceRole(async (client) => {
      await commit(client, c, stornoId)
      await client.query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [originalId, stornoId])
    })
    return { c, originalId, stornoId }
  }

  it('a verifikat is still reversed, by a storno after the lock date', async () => {
    const { originalId, stornoId } = await reversalBehindTheLockDate()

    expect([await statusOf(originalId), await statusOf(stornoId)]).toEqual(['reversed', 'posted'])
  })

  it('and stands again when that storno, the last of its series, is deleted', async () => {
    const { c, originalId, stornoId } = await reversalBehindTheLockDate()

    const status = await withUserContext(c.userId, async (client) => {
      await client.query('SELECT public.delete_last_voucher($1, $2)', [c.companyId, stornoId])
      const { rows } = await client.query<{ status: string }>('SELECT status FROM public.journal_entries WHERE id = $1', [originalId])
      return rows[0]!.status
    })

    expect(status).toBe('posted')
  })

  it('a draft is cancelled', async () => {
    const c = await company()
    const id = await draft(c)
    await lockThrough(c, DAY)

    await runAsServiceRole((client) => client.query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1`, [id]))

    expect(await statusOf(id)).toBe('cancelled')
  })
})
