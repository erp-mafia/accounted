import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'
import { getPool, runAsServiceRole, withUserContext } from './setup'

/**
 * Covers 20261216193000_nyehandel_connections, the platform checks of
 * 20261216193100 and 20261216193200, and the obligation branch of
 * 20261216193400:
 *   1. members read their company's rows, never the credential columns
 *      (credential-columns.pg.test.ts holds the catalog side of that), and a
 *      stranger reads none;
 *   2. nobody inserts or deletes through the API role;
 *   3. a member updates what the shared feed routes write on the session, and
 *      nothing else; a viewer updates nothing;
 *   4. only the server makes a row active, and an active row has credentials;
 *   5. one store is active in one company at a time, a company has several;
 *   6. the Orders page and the store settings take the platform.
 */

const uniqueStore = (): string => randomUUID()

async function insertActive(companyId: string, userId: string, store = uniqueStore()): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.nyehandel_connections
       (company_id, user_id, store_identifier, status, client_id_encrypted, client_secret_encrypted, connected_at)
     VALUES ($1, $2, $3, 'active', 'enc:id', 'enc:secret', now()) RETURNING id`,
    [companyId, userId, store],
  )
  return rows[0].id
}

/** One statement per user context: a refused statement aborts the transaction. */
const runAs = (userId: string, sql: string, params: unknown[]) =>
  withUserContext(userId, async (client) => (await client.query(sql, params)).rowCount)

describe('nyehandel_connections: what a member reaches', () => {
  it('reads its own rows without the credentials; a stranger reads none', async () => {
    const { userId, companyId } = await seedCompany()
    const { userId: strangerId } = await seedCompany()
    await insertActive(companyId, userId)
    const read = 'SELECT id, store_identifier, status FROM public.nyehandel_connections WHERE company_id = $1'
    expect(await runAs(userId, read, [companyId])).toBe(1)
    expect(await runAs(strangerId, read, [companyId])).toBe(0)
    for (const column of ['client_id_encrypted', 'client_secret_encrypted', '*']) {
      await expect(
        runAs(userId, `SELECT ${column} FROM public.nyehandel_connections WHERE company_id = $1`, [companyId]),
      ).rejects.toMatchObject({ code: '42501' })
    }
  })

  it('never inserts or deletes a row', async () => {
    const { userId, companyId } = await seedCompany()
    const id = await insertActive(companyId, userId)
    await expect(
      runAs(
        userId,
        `INSERT INTO public.nyehandel_connections (company_id, user_id, store_identifier, status)
         VALUES ($1, $2, $3, 'revoked')`,
        [companyId, userId, uniqueStore()],
      ),
    ).rejects.toMatchObject({ code: '42501' })
    await expect(runAs(userId, 'DELETE FROM public.nyehandel_connections WHERE id = $1', [id])).rejects.toMatchObject({
      code: '42501',
    })
  })

  it('writes what the feed routes write: the switch, the cursor, disconnect', async () => {
    const { userId, companyId } = await seedCompany()
    const id = await insertActive(companyId, userId)
    expect(
      await runAs(
        userId,
        `UPDATE public.nyehandel_connections
            SET transaction_sync_enabled = true, last_order_synced_at = now(), error_message = NULL
          WHERE id = $1`,
        [id],
      ),
    ).toBe(1)
    expect(
      await runAs(
        userId,
        `UPDATE public.nyehandel_connections
            SET status = 'revoked', client_id_encrypted = NULL, client_secret_encrypted = NULL,
                sync_resume = NULL, disconnected_at = now()
          WHERE id = $1`,
        [id],
      ),
    ).toBe(1)
  })

  it.each([
    ['store_identifier', `'another-store'`],
    ['company_id', 'gen_random_uuid()'],
    ['user_id', 'gen_random_uuid()'],
    ['connected_at', 'now()'],
    ['late_pass_after_id', '1'],
  ])('cannot change %s', async (column, value) => {
    const { userId, companyId } = await seedCompany()
    const id = await insertActive(companyId, userId)
    await expect(
      runAs(userId, `UPDATE public.nyehandel_connections SET ${column} = ${value} WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('a viewer changes nothing', async () => {
    const { userId, companyId } = await seedCompany()
    const viewerId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewerId, role: 'viewer' })
    const id = await insertActive(companyId, userId)
    await expect(
      runAs(viewerId, 'UPDATE public.nyehandel_connections SET transaction_sync_enabled = true WHERE id = $1', [id]),
    ).rejects.toThrow()
  })
})

describe('nyehandel_connections: going live', () => {
  it('a member cannot make a revoked row active again, even with ciphertext of its own', async () => {
    const { userId, companyId } = await seedCompany()
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.nyehandel_connections (company_id, user_id, store_identifier, status)
       VALUES ($1, $2, $3, 'revoked') RETURNING id`,
      [companyId, userId, uniqueStore()],
    )
    await expect(
      runAs(
        userId,
        `UPDATE public.nyehandel_connections
            SET status = 'active', client_id_encrypted = 'x', client_secret_encrypted = 'y' WHERE id = $1`,
        [rows[0].id],
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('the server inserts an active row, with both credentials or not at all', async () => {
    const { userId, companyId } = await seedCompany()
    const insert = (secret: string | null) =>
      runAsServiceRole((client) =>
        client.query(
          `INSERT INTO public.nyehandel_connections
             (company_id, user_id, store_identifier, status, client_id_encrypted, client_secret_encrypted)
           VALUES ($1, $2, $3, 'active', 'enc:id', $4)`,
          [companyId, userId, uniqueStore(), secret],
        ),
      )
    await expect(insert('enc:secret')).resolves.toMatchObject({ rowCount: 1 })
    await expect(insert(null)).rejects.toMatchObject({ code: '23514' })
  })

  it('refuses an identifier that is not the scope the server writes', async () => {
    const { userId, companyId } = await seedCompany()
    for (const store of ['UPPER', ' padded', 'two words', '', 'a\nb']) {
      await expect(insertActive(companyId, userId, store)).rejects.toMatchObject({ code: '23514' })
    }
  })

  it('one store is active in one company at a time; a company has several stores', async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    const store = uniqueStore()
    const id = await insertActive(a.companyId, a.userId, store)
    await insertActive(a.companyId, a.userId)
    await expect(insertActive(b.companyId, b.userId, store)).rejects.toMatchObject({ code: '23505' })
    await getPool().query(`UPDATE public.nyehandel_connections SET status = 'revoked' WHERE id = $1`, [id])
    await expect(insertActive(b.companyId, b.userId, store)).resolves.toBeTruthy()
  })
})

describe('what counts a connected store', () => {
  it('package_open_obligations keeps Kassa och webbshop in use until it is disconnected', async () => {
    const { userId, companyId } = await seedCompany()
    const open = async () => {
      const { rows } = await getPool().query<{ open: string[] }>(
        `SELECT public.package_open_obligations($1, 'pos-and-webshop') AS open`,
        [companyId],
      )
      return rows[0].open ?? []
    }
    expect(await open()).not.toContain('active_webshop_connection')
    const id = await insertActive(companyId, userId)
    expect(await open()).toContain('active_webshop_connection')
    await getPool().query(`UPDATE public.nyehandel_connections SET status = 'revoked' WHERE id = $1`, [id])
    expect(await open()).not.toContain('active_webshop_connection')
  })
})

describe('webshop platform nyehandel', () => {
  it('webshop_orders and webshop_store_settings take the platform', async () => {
    const { userId, companyId } = await seedCompany()
    const store = uniqueStore()
    const order = await getPool().query(
      `INSERT INTO public.webshop_orders
         (company_id, user_id, platform, store_scope, row_type, external_id, platform_order_id, order_number,
          status, is_paid, order_date, paid_date, currency, total, total_tax, total_sek, exchange_rate,
          vat_breakdown, customer_country, customer_country_taxed)
       VALUES ($1, $2, 'nyehandel', $3, 'order', $4, '1001', '#000123',
               'deliverable', true, '2026-12-16', '2026-12-16', 'SEK', 503.42, 68.22, 503.42, 1,
               '[{"rate":25,"net":221.6,"tax":55.4},{"rate":6,"net":213.6,"tax":12.82}]'::jsonb, 'SE', true)
       RETURNING platform`,
      [companyId, userId, store, `nyehandel_${store}_order_1001`],
    )
    expect(order.rows).toEqual([{ platform: 'nyehandel' }])
    const settings = await getPool().query(
      `INSERT INTO public.webshop_store_settings (company_id, user_id, platform, store_scope)
       VALUES ($1, $2, 'nyehandel', $3) RETURNING platform`,
      [companyId, userId, store],
    )
    expect(settings.rows).toEqual([{ platform: 'nyehandel' }])
  })

  it('both checks are validated', async () => {
    const { rows } = await getPool().query(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conname IN ('webshop_orders_platform_check', 'webshop_store_settings_platform_check')
        ORDER BY conname`,
    )
    expect(rows).toEqual([
      { conname: 'webshop_orders_platform_check', convalidated: true },
      { conname: 'webshop_store_settings_platform_check', convalidated: true },
    ])
  })
})
