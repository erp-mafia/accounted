import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { seedCompany, setActiveCompany } from './fixtures'

// accounts_data names the bank accounts a connection syncs, by the provider's
// uid, and the sync reads each one with the platform's credentials into the
// connection's company. Only the server adds an account or an Enable Banking
// session to a connection (migration 20261207021000); a member session changes
// the accounts already there and stages connects.

type Account = { uid: string; currency: string; iban: string; enabled: boolean }

const account = (label: string): Account => ({
  uid: `${label}-${randomUUID()}`,
  currency: 'SEK',
  iban: `SE${String(Math.floor(Math.random() * 1e22)).padStart(22, '0')}`,
  enabled: true,
})

async function seedWriter(): Promise<{ userId: string; companyId: string }> {
  const { userId, companyId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  return { userId, companyId }
}

/** A connection as the callback leaves it: written outside RLS. */
async function seedConnection(params: {
  companyId: string
  userId: string
  accounts: Account[]
  status?: string
}): Promise<{ id: string; sessionId: string }> {
  const sessionId = randomUUID()
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.bank_connections
       (company_id, user_id, provider, bank_name, session_id, status, accounts_data, consent_expires)
     VALUES ($1, $2, 'seb-se', 'SEB', $3, $4, $5, now() + interval '90 days')
     RETURNING id`,
    [params.companyId, params.userId, sessionId, params.status ?? 'active', JSON.stringify(params.accounts)],
  )
  return { id: rows[0].id, sessionId }
}

async function storedAccounts(id: string): Promise<string[]> {
  const { rows } = await getPool().query<{ uid: string }>(
    `SELECT a->>'uid' AS uid FROM public.bank_connections b, jsonb_array_elements(b.accounts_data) a WHERE b.id = $1`,
    [id],
  )
  return rows.map((r) => r.uid)
}

// A statement expected to fail aborts the transaction: behind a savepoint the
// same session can go on. Returns the error's code and message, or null.
async function attempt(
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

describe('bank_connections: the server adds accounts and sessions', () => {
  it("refuses a writer who puts another company's bank accounts on a connection of their own", async () => {
    const other = await seedWriter()
    const otherAccounts = [account('other-a'), account('other-b')]
    const otherConnection = await seedConnection({ ...other, accounts: otherAccounts })

    const writer = await seedWriter()
    const own = await seedConnection({ ...writer, accounts: [account('own')] })

    await withUserContext(writer.userId, async (client) => {
      const inserted = await attempt(
        client,
        `INSERT INTO public.bank_connections
           (company_id, user_id, provider, bank_name, status, accounts_data, consent_expires)
         VALUES ($1, $2, 'seb-se', 'SEB', 'active', $3, now() + interval '90 days')`,
        [writer.companyId, writer.userId, JSON.stringify(otherAccounts)],
      )
      expect(inserted).toMatchObject({ code: '42501', message: expect.stringMatching(/accounts are written by the server only/) })

      const added = await attempt(
        client,
        `UPDATE public.bank_connections SET accounts_data = accounts_data || $2::jsonb WHERE id = $1`,
        [own.id, JSON.stringify([otherAccounts[0]])],
      )
      expect(added).toMatchObject({ code: '42501', message: expect.stringMatching(/accounts are written by the server only/) })

      const replaced = await attempt(
        client,
        `UPDATE public.bank_connections SET accounts_data = $2::jsonb WHERE id = $1`,
        [own.id, JSON.stringify(otherAccounts)],
      )
      expect(replaced).toMatchObject({ code: '42501' })
    })

    expect(await storedAccounts(otherConnection.id)).toEqual(otherAccounts.map((a) => a.uid))
    const { rows } = await getPool().query(
      `SELECT count(*)::int AS n FROM public.bank_connections b, jsonb_array_elements(b.accounts_data) a
        WHERE b.company_id = $1 AND a->>'uid' = ANY($2::text[])`,
      [writer.companyId, otherAccounts.map((a) => a.uid)],
    )
    expect(rows).toEqual([{ n: 0 }])
  })

  it('refuses a writer who sets an Enable Banking session on a connection', async () => {
    const other = await seedWriter()
    const otherConnection = await seedConnection({ ...other, accounts: [account('other')] })

    const writer = await seedWriter()
    const own = await seedConnection({ ...writer, accounts: [account('own')], status: 'expired' })

    await withUserContext(writer.userId, async (client) => {
      const inserted = await attempt(
        client,
        `INSERT INTO public.bank_connections (company_id, user_id, provider, bank_name, session_id, status)
         VALUES ($1, $2, 'seb-se', 'SEB', $3, 'pending')`,
        [writer.companyId, writer.userId, otherConnection.sessionId],
      )
      expect(inserted).toMatchObject({ code: '42501', message: expect.stringMatching(/session_id is written by the server only/) })

      const moved = await attempt(
        client,
        'UPDATE public.bank_connections SET session_id = $2 WHERE id = $1',
        [own.id, otherConnection.sessionId],
      )
      expect(moved).toMatchObject({ code: '42501', message: expect.stringMatching(/session_id is written by the server only/) })
    })
  })

  it('keeps the writes the app makes on the member session', async () => {
    const writer = await seedWriter()
    const accounts = [account('kept-a'), account('kept-b')]
    const connection = await seedConnection({ ...writer, accounts })

    await withUserContext(writer.userId, async (client) => {
      // Enable Banking connect: a pending row, before the bank has answered.
      const pending = await client.query(
        `INSERT INTO public.bank_connections
           (company_id, user_id, provider, bank_name, authorization_id, oauth_state, status, psu_type)
         VALUES ($1, $2, 'seb-se', 'SEB', $3, gen_random_uuid()::text, 'pending', 'business')
         RETURNING id`,
        [writer.companyId, writer.userId, randomUUID()],
      )
      expect(pending.rowCount).toBe(1)

      // Reconnect staging: the row keeps its session and accounts.
      const staged = await client.query(
        `UPDATE public.bank_connections
            SET oauth_state = gen_random_uuid()::text, status = 'expired', error_message = NULL
          WHERE id = $1`,
        [connection.id],
      )
      expect(staged.rowCount).toBe(1)

      // The picker and the sync result change the accounts already there.
      const toggled = await client.query(
        `UPDATE public.bank_connections
            SET accounts_data = (
              SELECT jsonb_agg(a || jsonb_build_object('enabled', a->>'uid' = $2, 'balance', 10))
                FROM jsonb_array_elements(accounts_data) a)
          WHERE id = $1`,
        [connection.id, accounts[0].uid],
      )
      expect(toggled.rowCount).toBe(1)

      // Dropping an account and clearing the session (supersede) are fine.
      const narrowed = await client.query(
        `UPDATE public.bank_connections SET accounts_data = $2::jsonb, session_id = NULL WHERE id = $1`,
        [connection.id, JSON.stringify([accounts[1]])],
      )
      expect(narrowed.rowCount).toBe(1)

      // Open Payments: connect and restart store the consent the server created.
      const consent = await client.query<{ id: string }>(
        `INSERT INTO public.bank_connections
           (company_id, user_id, provider, bank_name, bic, aggregator, session_id, status, psu_type)
         VALUES ($1, $2, 'open-payments', 'SEB', 'ESSESESS', 'open_payments', $3, 'pending', 'business')
         RETURNING id`,
        [writer.companyId, writer.userId, `consent-${randomUUID()}`],
      )
      const restarted = await client.query(
        'UPDATE public.bank_connections SET session_id = $2, authorization_id = NULL WHERE id = $1',
        [consent.rows[0].id, `consent-${randomUUID()}`],
      )
      expect(restarted.rowCount).toBe(1)
    })
  })

  it('lets the service role add the accounts and the session, as the callback does', async () => {
    const writer = await seedWriter()
    const accounts = [account('callback')]
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.bank_connections (company_id, user_id, provider, bank_name, status)
       VALUES ($1, $2, 'seb-se', 'SEB', 'pending') RETURNING id`,
      [writer.companyId, writer.userId],
    )

    await runAsServiceRole(async (client) => {
      await client.query(
        `UPDATE public.bank_connections
            SET session_id = $2, accounts_data = $3::jsonb, status = 'pending_selection'
          WHERE id = $1`,
        [rows[0].id, randomUUID(), JSON.stringify(accounts)],
      )
    })

    expect(await storedAccounts(rows[0].id)).toEqual(accounts.map((a) => a.uid))
  })
})
