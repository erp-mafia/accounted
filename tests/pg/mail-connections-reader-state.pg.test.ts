/**
 * pg-real coverage for 20261216204400_mail_connections_reader_state.sql: the
 * mail reader's state on a connected mailbox (src/extensions/general/mail/
 * lib/mail-reader-state.ts). The lease is one conditional UPDATE, so of two
 * runs that claim a mailbox together exactly one wins; the release only gives
 * back the lease the run holds; the cursor is bounded the way the Connect
 * contract bounds it; and the table stays service-role only.
 */
import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'

async function seedMailbox(): Promise<{ userId: string; companyId: string; id: string }> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.mail_connections
       (company_id, provider, email_address, connected_by, encrypted_refresh_token, scopes, status)
     VALUES ($1, 'gmail', $2, $3, 'enc-refresh', ARRAY['https://www.googleapis.com/auth/gmail.readonly'], 'active')
     RETURNING id`,
    [companyId, `ekonomi-${randomUUID().slice(0, 8)}@example.test`, userId],
  )
  return { userId, companyId, id: rows[0]!.id }
}

/** The reader's claim, as mail-reader-state.ts sends it: answers the rows it took. */
const CLAIM = `UPDATE public.mail_connections
                  SET reader_lease_until = $3::timestamptz
                WHERE id = $1 AND company_id = $2 AND reader_lease_until <= $4::timestamptz
            RETURNING id`

async function failureOf(fn: () => Promise<unknown>): Promise<{ code?: string }> {
  try {
    await fn()
    return {}
  } catch (err) {
    return { code: (err as { code?: string }).code }
  }
}

describe('mail_connections reader state', () => {
  it('starts every mailbox free, with no position, no failure and no wait', async () => {
    const { id } = await seedMailbox()
    const { rows } = await getPool().query(
      `SELECT reader_consented_at, reader_cursor, reader_last_read_at, reader_last_attempt_at, reader_last_error_code,
              reader_last_error_at, reader_next_read_at, reader_failures, reader_newest_filed_at, reader_page_filed,
              reader_lease_until = 'epoch'::timestamptz AS free
         FROM public.mail_connections WHERE id = $1`,
      [id],
    )
    // No consent until the person who connected the mailbox gives one: never read on a schedule.
    expect(rows[0]).toEqual({
      reader_consented_at: null,
      reader_cursor: null,
      reader_last_read_at: null,
      reader_last_attempt_at: null,
      reader_last_error_code: null,
      reader_last_error_at: null,
      reader_next_read_at: null,
      reader_failures: {},
      reader_newest_filed_at: null,
      reader_page_filed: [],
      free: true,
    })
  })

  it('lets exactly one of two runs that claim a mailbox together hold it', async () => {
    const { companyId, id } = await seedMailbox()
    const now = new Date()
    const until = new Date(now.getTime() + 6 * 60_000).toISOString()
    const claim = () =>
      runAsServiceRole(async (client) => (await client.query(CLAIM, [id, companyId, until, now.toISOString()])).rowCount)
    const taken = await Promise.all([claim(), claim()])
    expect([...taken].sort()).toEqual([0, 1])
  })

  it('refuses a claim for the mailbox under another company', async () => {
    const { id } = await seedMailbox()
    const other = await seedMailbox()
    const now = new Date()
    const taken = await runAsServiceRole(async (client) =>
      (await client.query(CLAIM, [id, other.companyId, new Date(now.getTime() + 60_000).toISOString(), now.toISOString()])).rowCount,
    )
    expect(taken).toBe(0)
  })

  it('frees a lease that ran out, and gives back only the lease a run holds', async () => {
    const { companyId, id } = await seedMailbox()
    const past = new Date(Date.now() - 60_000).toISOString()
    await getPool().query(`UPDATE public.mail_connections SET reader_lease_until = $2 WHERE id = $1`, [id, past])

    const now = new Date()
    const mine = new Date(now.getTime() + 6 * 60_000).toISOString()
    const claimed = await runAsServiceRole(async (client) => (await client.query(CLAIM, [id, companyId, mine, now.toISOString()])).rowCount)
    expect(claimed).toBe(1)

    const release = (heldUntil: string) =>
      runAsServiceRole(async (client) =>
        (
          await client.query(
            `UPDATE public.mail_connections SET reader_lease_until = 'epoch'
              WHERE id = $1 AND company_id = $2 AND reader_lease_until = $3::timestamptz`,
            [id, companyId, heldUntil],
          )
        ).rowCount,
      )
    expect(await release(past)).toBe(0)
    expect(await release(mine)).toBe(1)
  })

  it('stores a cursor of up to 512 characters and refuses an empty or longer one', async () => {
    const { id } = await seedMailbox()
    const set = (cursor: string) =>
      runAsServiceRole((client) => client.query(`UPDATE public.mail_connections SET reader_cursor = $2 WHERE id = $1`, [id, cursor]))
    await set('c'.repeat(512))
    expect((await failureOf(() => set(''))).code).toBe('23514')
    expect((await failureOf(() => set('c'.repeat(513)))).code).toBe('23514')
  })

  it('keeps the failures an object of counts', async () => {
    const { id } = await seedMailbox()
    const set = (failures: string) =>
      runAsServiceRole((client) => client.query(`UPDATE public.mail_connections SET reader_failures = $2::jsonb WHERE id = $1`, [id, failures]))
    await set('{"18c0ffee00000001": 2}')
    expect((await failureOf(() => set('[1, 2]'))).code).toBe('23514')
  })

  it('keeps the held answer\'s filed ids to one answer\'s worth', async () => {
    const { id } = await seedMailbox()
    const set = (count: number) =>
      runAsServiceRole((client) =>
        client.query(`UPDATE public.mail_connections SET reader_page_filed = $2::text[] WHERE id = $1`, [
          id,
          Array.from({ length: count }, (_, i) => `m${i}`),
        ]),
      )
    await set(100)
    expect((await failureOf(() => set(101))).code).toBe('23514')
  })

  it('adds its constraints only once: the guarded block runs again without an error', async () => {
    const { rows } = await getPool().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_constraint
        WHERE conrelid = 'public.mail_connections'::regclass
          AND conname IN ('mail_connections_reader_cursor_length', 'mail_connections_reader_failures_object', 'mail_connections_reader_page_filed_bounded')`,
    )
    expect(rows[0]!.n).toBe(3)
  })

  it('shows a member of the company none of the reader state', async () => {
    const { userId, companyId } = await seedMailbox()
    const visible = await withUserContext(userId, async (client) => {
      const { rows } = await client.query(
        `SELECT reader_consented_at, reader_cursor, reader_lease_until FROM public.mail_connections WHERE company_id = $1`,
        [companyId],
      )
      return rows
    })
    expect(visible).toEqual([])
  })
})
