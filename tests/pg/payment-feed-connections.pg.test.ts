import { randomBytes, randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'

/**
 * pg-real coverage for the payment feeds migrations:
 *   - 20261214205500_payment_feed_connections.sql: members read, never write;
 *     the connection handle is withheld from members; one live connection per
 *     merchant; status, end time and handle stay consistent; the feeds and
 *     the jsonb columns hold their shapes;
 *   - 20261214205600_webshop_payouts_payment_feed_platforms.sql and its
 *     validation (20261214205700): webshop_payouts takes a payment feed's
 *     platforms, still refuses a platform nobody writes, and is validated.
 */

const handle = () => `pf_${randomBytes(30).toString('base64url')}`

async function insertConnection(
  companyId: string,
  overrides: { merchantRef?: string; status?: string; feeds?: string[] } = {},
): Promise<string> {
  const status = overrides.status ?? 'active'
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.payment_feed_connections
       (company_id, provider, provider_name, merchant_ref, merchant_name, feeds, accounts, connection_handle, status, ended_at)
     VALUES ($1, 'examplepay', 'Examplepay', $2, 'Exempelbutiken AB', $3::text[],
             '[{"ref":"acc-sek","currency":"SEK","name":"SEK"}]'::jsonb, $4, $5,
             CASE WHEN $5 = 'disconnected' THEN now() END)
     RETURNING id`,
    [
      companyId,
      overrides.merchantRef ?? randomUUID().slice(0, 16),
      overrides.feeds ?? ['transactions', 'payouts'],
      status === 'disconnected' ? null : handle(),
      status,
    ],
  )
  return rows[0].id
}

/** One statement per context: a refused statement aborts the transaction. */
async function expectRefusedAs(userId: string, sql: string, params: unknown[] = [], code = '42501'): Promise<void> {
  await expect(withUserContext(userId, (client) => client.query(sql, params))).rejects.toMatchObject({ code })
}

async function expectRefused(sql: string, params: unknown[], code: string): Promise<void> {
  await expect(getPool().query(sql, params), sql).rejects.toMatchObject({ code })
}

describe('payment_feed_connections: what a member may do', () => {
  let ownerA: string
  let viewerA: string
  let ownerB: string
  let connectionA: string
  let connectionB: string

  beforeAll(async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    ownerA = a.userId
    ownerB = b.userId
    viewerA = await insertAuthUser()
    await insertCompanyMember({ companyId: a.companyId, userId: viewerA, role: 'viewer' })
    connectionA = await insertConnection(a.companyId)
    connectionB = await insertConnection(b.companyId)
  })

  it("reads its own company's connections, never another company's", async () => {
    for (const userId of [ownerA, viewerA]) {
      const seen = await withUserContext(userId, async (client) =>
        (await client.query<{ id: string }>('SELECT id FROM public.payment_feed_connections')).rows.map((r) => r.id),
      )
      expect(seen).toContain(connectionA)
      expect(seen).not.toContain(connectionB)
    }
    const other = await withUserContext(ownerB, (client) => client.query<{ id: string }>('SELECT id FROM public.payment_feed_connections'))
    expect(other.rows.map((r) => r.id)).not.toContain(connectionA)
  })

  it('never shows a member the connection handle, while every other column stays readable', async () => {
    const pool = getPool()
    const { rows: columns } = await pool.query<{ attname: string }>(
      `SELECT attname FROM pg_attribute
        WHERE attrelid = 'public.payment_feed_connections'::regclass AND attnum > 0 AND NOT attisdropped`,
    )
    for (const { attname } of columns) {
      const { rows } = await pool.query<{ member: boolean; anon: boolean; server: boolean }>(
        `SELECT has_column_privilege('authenticated', 'public.payment_feed_connections'::regclass, $1, 'SELECT') AS member,
                has_column_privilege('anon', 'public.payment_feed_connections'::regclass, $1, 'SELECT') AS anon,
                has_column_privilege('service_role', 'public.payment_feed_connections'::regclass, $1, 'SELECT') AS server`,
        [attname],
      )
      expect(rows[0], attname).toEqual({ member: attname !== 'connection_handle', anon: false, server: true })
    }
    await expectRefusedAs(ownerA, 'SELECT connection_handle FROM public.payment_feed_connections')
    await expectRefusedAs(ownerA, 'SELECT * FROM public.payment_feed_connections')
    const server = await runAsServiceRole((client) =>
      client.query<{ connection_handle: string }>('SELECT connection_handle FROM public.payment_feed_connections WHERE id = $1', [connectionA]),
    )
    expect(server.rows[0].connection_handle).toMatch(/^pf_/)
  })

  it('writes nothing as a member: every write goes through the server', async () => {
    await expectRefusedAs(
      ownerA,
      `INSERT INTO public.payment_feed_connections (company_id, provider, provider_name, merchant_ref, feeds, connection_handle)
       SELECT company_id, 'examplepay', 'Examplepay', 'other-merchant', ARRAY['payouts'], $1
         FROM public.payment_feed_connections WHERE id = $2`,
      [handle(), connectionA],
    )
    await expectRefusedAs(ownerA, `UPDATE public.payment_feed_connections SET settings = '{"payouts_from":"2026-12-01"}' WHERE id = $1`, [connectionA])
    await expectRefusedAs(ownerA, `UPDATE public.payment_feed_connections SET cursors = '{}' WHERE id = $1`, [connectionA])
    await expectRefusedAs(ownerA, 'DELETE FROM public.payment_feed_connections WHERE id = $1', [connectionA])
    const { rows } = await getPool().query<{ anon: boolean }>(
      `SELECT has_any_column_privilege('anon', 'public.payment_feed_connections'::regclass, 'SELECT') AS anon`,
    )
    expect(rows[0].anon).toBe(false)
  })

  it('lets the server write the row', async () => {
    const updated = await runAsServiceRole((client) =>
      client.query<{ settings: unknown }>(
        `UPDATE public.payment_feed_connections SET settings = '{"payouts_from":"2026-12-01"}' WHERE id = $1 RETURNING settings`,
        [connectionA],
      ),
    )
    expect(updated.rows[0].settings).toEqual({ payouts_from: '2026-12-01' })
  })
})

describe('payment_feed_connections: one live connection per merchant', () => {
  it('refuses a second live connection to the same merchant, and allows one after the first ended', async () => {
    const { companyId } = await seedCompany()
    const merchantRef = `merchant-${randomUUID().slice(0, 8)}`
    const first = await insertConnection(companyId, { merchantRef })
    await expect(insertConnection(companyId, { merchantRef })).rejects.toMatchObject({ code: '23505' })
    // A connection that waits for a person to connect again is still the live one.
    await getPool().query(`UPDATE public.payment_feed_connections SET status = 'reconnect_required' WHERE id = $1`, [first])
    await expect(insertConnection(companyId, { merchantRef })).rejects.toMatchObject({ code: '23505' })
    await getPool().query(
      `UPDATE public.payment_feed_connections SET status = 'disconnected', ended_at = now(), connection_handle = NULL WHERE id = $1`,
      [first],
    )
    await expect(insertConnection(companyId, { merchantRef })).resolves.toEqual(expect.any(String))
  })

  it('lets two companies connect the same merchant reference', async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    const merchantRef = `merchant-${randomUUID().slice(0, 8)}`
    await insertConnection(a.companyId, { merchantRef })
    await expect(insertConnection(b.companyId, { merchantRef })).resolves.toEqual(expect.any(String))
  })

  it('keeps status, end time and handle consistent', async () => {
    const { companyId } = await seedCompany()
    const id = await insertConnection(companyId)
    // A live connection needs a handle, also while it waits for a reconnect; ended iff disconnected.
    await expectRefused('UPDATE public.payment_feed_connections SET connection_handle = NULL WHERE id = $1', [id], '23514')
    await expectRefused(
      `UPDATE public.payment_feed_connections SET status = 'reconnect_required', connection_handle = NULL WHERE id = $1`,
      [id],
      '23514',
    )
    await expectRefused(`UPDATE public.payment_feed_connections SET status = 'disconnected' WHERE id = $1`, [id], '23514')
    await expectRefused('UPDATE public.payment_feed_connections SET ended_at = now() WHERE id = $1', [id], '23514')
    await expectRefused(`UPDATE public.payment_feed_connections SET route = 'direct' WHERE id = $1`, [id], '23514')
    await expectRefused(`UPDATE public.payment_feed_connections SET status = 'connecting' WHERE id = $1`, [id], '23514')
    // An ended row may keep its handle while the end at Connect is owed.
    await expect(
      getPool().query(`UPDATE public.payment_feed_connections SET status = 'disconnected', ended_at = now() WHERE id = $1`, [id]),
    ).resolves.toMatchObject({ rowCount: 1 })
  })

  it('holds the shapes of feeds, accounts, settings and cursors', async () => {
    const { companyId } = await seedCompany()
    const id = await insertConnection(companyId, { feeds: ['payouts'] })
    await expectRefused(`UPDATE public.payment_feed_connections SET feeds = '{}'::text[] WHERE id = $1`, [id], '23514')
    await expectRefused(`UPDATE public.payment_feed_connections SET feeds = ARRAY['orders'] WHERE id = $1`, [id], '23514')
    await expectRefused(`UPDATE public.payment_feed_connections SET accounts = '{}'::jsonb WHERE id = $1`, [id], '23514')
    await expectRefused(`UPDATE public.payment_feed_connections SET settings = '[]'::jsonb WHERE id = $1`, [id], '23514')
    await expectRefused(`UPDATE public.payment_feed_connections SET cursors = '[]'::jsonb WHERE id = $1`, [id], '23514')
    await expectRefused(`UPDATE public.payment_feed_connections SET provider = 'Example Pay' WHERE id = $1`, [id], '23514')
  })
})

describe("webshop_payouts: a payment feed's platforms", () => {
  const insertPayout = (companyId: string, userId: string, platform: string) =>
    getPool().query(
      `INSERT INTO public.webshop_payouts
         (company_id, user_id, platform, store_scope, external_id, payout_date, currency, amount, lines)
       VALUES ($1, $2, $3, 'M100', $4, '2026-12-02', 'SEK', 1200.00, '[{"kind":"sale","amount":1200}]'::jsonb)
       RETURNING platform`,
      [companyId, userId, platform, `${platform}_M100_payout_${randomUUID()}`],
    )

  it('takes each platform of the list, and the ones it held before', async () => {
    const { userId, companyId } = await seedCompany()
    for (const platform of ['kustom', 'shopify', 'api', 'klarna', 'svea', 'nexi', 'sumup', 'walley', 'qliro']) {
      expect((await insertPayout(companyId, userId, platform)).rows, platform).toEqual([{ platform }])
    }
  })

  it('still refuses a platform nobody writes', async () => {
    const { userId, companyId } = await seedCompany()
    await expect(insertPayout(companyId, userId, 'woocommerce')).rejects.toMatchObject({ code: '23514' })
    await expect(insertPayout(companyId, userId, 'examplepay')).rejects.toMatchObject({ code: '23514' })
  })

  it('is validated: every stored row holds a listed platform', async () => {
    const { rows } = await getPool().query(
      `SELECT conname, convalidated FROM pg_constraint WHERE conname = 'webshop_payouts_platform_check'`,
    )
    expect(rows).toEqual([{ conname: 'webshop_payouts_platform_check', convalidated: true }])
  })

  it('a member reads a feed payout of the company', async () => {
    const { userId, companyId } = await seedCompany()
    await insertPayout(companyId, userId, 'klarna')
    const read = await withUserContext(userId, (client) =>
      client.query<{ platform: string }>('SELECT platform FROM public.webshop_payouts WHERE company_id = $1', [companyId]),
    )
    expect(read.rows).toEqual([{ platform: 'klarna' }])
  })
})
