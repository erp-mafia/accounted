import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { seedCompany } from './fixtures'

// An active stripe_connections row is the proof that a company owns a Stripe
// account: the balance sync and "Synka nu" read that account's transactions
// with the platform key and import them into the row's company. Only the
// OAuth callback, on the service role, binds the account and activates the
// row (migration 20261207020000). A member stages and leaves connections and
// switches their sync; nothing more.

// The (stripe_account_id, livemode) index is global and pool inserts persist
// between runs: every account id is fresh.
const accountId = (): string => `acct_pg${randomUUID().replace(/-/g, '').slice(0, 16)}`

async function seedActiveConnection(companyId: string, userId: string, account: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.stripe_connections
       (company_id, user_id, status, stripe_account_id, livemode, connected_at, transaction_sync_enabled)
     VALUES ($1, $2, 'active', $3, true, now(), true)
     RETURNING id`,
    [companyId, userId, account],
  )
  return rows[0].id
}

async function connectionRow(id: string): Promise<{ status: string; stripe_account_id: string | null } | undefined> {
  const { rows } = await getPool().query<{ status: string; stripe_account_id: string | null }>(
    'SELECT status, stripe_account_id FROM public.stripe_connections WHERE id = $1',
    [id],
  )
  return rows[0]
}

// A statement expected to fail aborts the transaction: run it behind a
// savepoint so the same user context can try the next one. Returns the
// error's code and message, or null when the statement went through.
async function refused(
  client: PoolClient,
  sql: string,
  params: unknown[],
): Promise<{ code: unknown; message: string } | null> {
  await client.query('SAVEPOINT attempt')
  try {
    await client.query(sql, params)
    return null
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown }
    return { code, message: String(message) }
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT attempt')
  }
}

describe('stripe_connections: the server binds the account and activates', () => {
  it("refuses a writer who adds an active connection to another company's Stripe account", async () => {
    const victim = await seedCompany()
    const account = accountId()
    await seedActiveConnection(victim.companyId, victim.userId, account)
    const writer = await seedCompany()

    // livemode false keeps the (account, livemode) index from noticing the
    // victim's row: only the trigger stands in the way.
    await withUserContext(writer.userId, async (client) => {
      await expect(
        client.query(
          `INSERT INTO public.stripe_connections
             (company_id, user_id, status, stripe_account_id, livemode, transaction_sync_enabled)
           VALUES ($1, $2, 'active', $3, false, true)`,
          [writer.companyId, writer.userId, account],
        ),
      ).rejects.toMatchObject({ code: '42501' })
    })

    const { rows } = await getPool().query(
      'SELECT company_id FROM public.stripe_connections WHERE stripe_account_id = $1',
      [account],
    )
    expect(rows).toEqual([{ company_id: victim.companyId }])
  })

  it('refuses a writer who names an account or activates a row of their own', async () => {
    const { userId, companyId } = await seedCompany()

    await withUserContext(userId, async (client) => {
      const named = await refused(
        client,
        `INSERT INTO public.stripe_connections (company_id, user_id, status, stripe_account_id, livemode)
         VALUES ($1, $2, 'pending', $3, true)`,
        [companyId, userId, accountId()],
      )
      expect(named).toMatchObject({ code: '42501', message: expect.stringMatching(/written by the server only/) })

      const activeWithoutAccount = await refused(
        client,
        `INSERT INTO public.stripe_connections (company_id, user_id, status, livemode)
         VALUES ($1, $2, 'active', true)`,
        [companyId, userId],
      )
      expect(activeWithoutAccount).toMatchObject({
        code: '42501',
        message: expect.stringMatching(/activated by the server only/),
      })

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO public.stripe_connections (company_id, user_id, status, oauth_state, livemode)
         VALUES ($1, $2, 'pending', gen_random_uuid(), true) RETURNING id`,
        [companyId, userId],
      )
      const pendingId = rows[0].id

      const promoted = await refused(
        client,
        `UPDATE public.stripe_connections SET status = 'active', stripe_account_id = $2, oauth_state = NULL WHERE id = $1`,
        [pendingId, accountId()],
      )
      expect(promoted).toMatchObject({ code: '42501' })

      const activatedOnly = await refused(
        client,
        `UPDATE public.stripe_connections SET status = 'active' WHERE id = $1`,
        [pendingId],
      )
      expect(activatedOnly).toMatchObject({ code: '42501', message: expect.stringMatching(/activated by the server only/) })
    })
  })

  it('refuses a writer who points their active connection at another account', async () => {
    const { userId, companyId } = await seedCompany()
    const own = accountId()
    const id = await seedActiveConnection(companyId, userId, own)

    await withUserContext(userId, async (client) => {
      await expect(
        client.query('UPDATE public.stripe_connections SET stripe_account_id = $2 WHERE id = $1', [id, accountId()]),
      ).rejects.toMatchObject({ code: '42501' })
    })
    expect(await connectionRow(id)).toEqual({ status: 'active', stripe_account_id: own })
  })

  it('refuses a writer who revives a disconnected connection', async () => {
    const { userId, companyId } = await seedCompany()
    const account = accountId()
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.stripe_connections (company_id, user_id, status, stripe_account_id, livemode, disconnected_at)
       VALUES ($1, $2, 'revoked', $3, true, now()) RETURNING id`,
      [companyId, userId, account],
    )

    await withUserContext(userId, async (client) => {
      await expect(
        client.query(`UPDATE public.stripe_connections SET status = 'active' WHERE id = $1`, [rows[0].id]),
      ).rejects.toMatchObject({ code: '42501' })
    })
    expect(await connectionRow(rows[0].id)).toEqual({ status: 'revoked', stripe_account_id: account })
  })

  it('keeps the writes the app makes on the member session', async () => {
    const { userId, companyId } = await seedCompany()
    const activeAccount = accountId()
    const activeId = await seedActiveConnection(companyId, userId, activeAccount)

    await withUserContext(userId, async (client) => {
      // /connect: a stale pending attempt is superseded, a new one staged.
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO public.stripe_connections (company_id, user_id, status, oauth_state, livemode, return_origin)
         VALUES ($1, $2, 'pending', gen_random_uuid(), true, 'https://app.accounted.se') RETURNING id`,
        [companyId, userId],
      )
      const superseded = await client.query(
        `UPDATE public.stripe_connections
            SET status = 'error', error_message = 'Superseded by new connection attempt', oauth_state = NULL
          WHERE id = $1`,
        [rows[0].id],
      )
      expect(superseded.rowCount).toBe(1)

      // The panel's nightly switch, and a backfill moving the cursor.
      const toggled = await client.query(
        `UPDATE public.stripe_connections SET transaction_sync_enabled = false WHERE id = $1 AND status = 'active'`,
        [activeId],
      )
      expect(toggled.rowCount).toBe(1)
      const cursor = await client.query(
        `UPDATE public.stripe_connections SET last_balance_txn_synced_at = now() - interval '30 days', error_message = NULL
          WHERE id = $1 AND status = 'active'`,
        [activeId],
      )
      expect(cursor.rowCount).toBe(1)

      // Disconnect.
      const revoked = await client.query(
        `UPDATE public.stripe_connections
            SET status = 'revoked', oauth_state = NULL, error_message = NULL, disconnected_at = now()
          WHERE id = $1`,
        [activeId],
      )
      expect(revoked.rowCount).toBe(1)

      const { rows: after } = await client.query(
        'SELECT status, stripe_account_id FROM public.stripe_connections WHERE id = $1',
        [activeId],
      )
      expect(after).toEqual([{ status: 'revoked', stripe_account_id: activeAccount }])
    })
  })

  it('lets the service role bind the account and activate, as the OAuth callback does', async () => {
    const { userId, companyId } = await seedCompany()
    const account = accountId()

    const id = await runAsServiceRole(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO public.stripe_connections (company_id, user_id, status, oauth_state, livemode)
         VALUES ($1, $2, 'pending', gen_random_uuid(), true) RETURNING id`,
        [companyId, userId],
      )
      await client.query(
        `UPDATE public.stripe_connections
            SET status = 'active', stripe_account_id = $2, oauth_state = NULL, connected_at = now(),
                transaction_sync_enabled = true
          WHERE id = $1 AND status = 'pending'`,
        [rows[0].id, account],
      )
      return rows[0].id
    })

    expect(await connectionRow(id)).toEqual({ status: 'active', stripe_account_id: account })
  })
})
