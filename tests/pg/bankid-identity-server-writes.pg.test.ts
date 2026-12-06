import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// bankid_identities and bankid_enrichment are the proof of whose personnummer
// a login is and which companies that person signs for. Only the server
// writes them (migration 20261207004500): the TIC extension's BankID handlers
// and the auth callback, on the service role. A signed-in or anonymous caller
// reads their own rows and writes none.

const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex')

async function seedIdentity(userId: string): Promise<string> {
  const hash = hashOf(`pn-${randomUUID()}`)
  await getPool().query(
    `INSERT INTO public.bankid_identities (user_id, personal_number_hash, personal_number_enc, email_verified_at)
     VALUES ($1, $2, '\\x00'::bytea, now())`,
    [userId, hash],
  )
  return hash
}

async function seedEnrichment(userId: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.bankid_enrichment (user_id, company_roles) VALUES ($1, '[]'::jsonb)`,
    [userId],
  )
}

async function identityRow(userId: string): Promise<{ personal_number_hash: string } | undefined> {
  const { rows } = await getPool().query<{ personal_number_hash: string }>(
    'SELECT personal_number_hash FROM public.bankid_identities WHERE user_id = $1',
    [userId],
  )
  return rows[0]
}

// The anon role as PostgREST presents a request without a login. Rolls back.
async function asAnon<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', '{"role":"anon"}', true)`)
    await client.query(`SELECT set_config('request.jwt.claim.role', 'anon', true)`)
    await client.query('SET LOCAL ROLE anon')
    return await fn(client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

describe('bankid_identities: written by the server only', () => {
  it('refuses a signed-in person who adds a BankID identity to their own login', async () => {
    const userId = await insertAuthUser()

    await withUserContext(userId, async (client) => {
      await expect(
        client.query(
          `INSERT INTO public.bankid_identities (user_id, personal_number_hash, personal_number_enc, email_verified_at)
           VALUES ($1, $2, '\\x00'::bytea, now())`,
          [userId, hashOf(`pn-${randomUUID()}`)],
        ),
      ).rejects.toThrow(/permission denied/i)
    })
    expect(await identityRow(userId)).toBeUndefined()
  })

  it('refuses a signed-in person who changes their own identity', async () => {
    const userId = await insertAuthUser()
    const hash = await seedIdentity(userId)

    await withUserContext(userId, async (client) => {
      await expect(
        client.query(
          'UPDATE public.bankid_identities SET personal_number_hash = $2 WHERE user_id = $1',
          [userId, hashOf(`pn-${randomUUID()}`)],
        ),
      ).rejects.toThrow(/permission denied/i)
    })
    expect((await identityRow(userId))?.personal_number_hash).toBe(hash)
  })

  it('refuses a signed-in person who deletes their own identity: unlinking is the server route', async () => {
    const userId = await insertAuthUser()
    const hash = await seedIdentity(userId)

    await withUserContext(userId, async (client) => {
      await expect(
        client.query('DELETE FROM public.bankid_identities WHERE user_id = $1', [userId]),
      ).rejects.toThrow(/permission denied/i)
    })
    expect((await identityRow(userId))?.personal_number_hash).toBe(hash)
  })

  it('refuses the anon role', async () => {
    const userId = await insertAuthUser()

    await asAnon(async (client) => {
      await expect(
        client.query(
          `INSERT INTO public.bankid_identities (user_id, personal_number_hash, personal_number_enc, email_verified_at)
           VALUES ($1, $2, '\\x00'::bytea, now())`,
          [userId, hashOf(`pn-${randomUUID()}`)],
        ),
      ).rejects.toThrow(/permission denied/i)
    })
    expect(await identityRow(userId)).toBeUndefined()
  })

  it("still lets a person read their own identity, and not another person's", async () => {
    const userA = await insertAuthUser()
    const userB = await insertAuthUser()
    const hashA = await seedIdentity(userA)
    await seedIdentity(userB)

    await withUserContext(userA, async (client) => {
      const { rows } = await client.query<{ user_id: string; personal_number_hash: string }>(
        'SELECT user_id, personal_number_hash FROM public.bankid_identities',
      )
      expect(rows).toEqual([{ user_id: userA, personal_number_hash: hashA }])
    })
  })

  it('keeps every write for the service role, which the BankID handlers use', async () => {
    const userId = await insertAuthUser()
    const hash = hashOf(`pn-${randomUUID()}`)

    await runAsServiceRole(async (client) => {
      await client.query(
        `INSERT INTO public.bankid_identities (user_id, personal_number_hash, personal_number_enc)
         VALUES ($1, $2, '\\x00'::bytea)`,
        [userId, hash],
      )
      await client.query('UPDATE public.bankid_identities SET email_verified_at = now() WHERE user_id = $1', [userId])
    })
    expect((await identityRow(userId))?.personal_number_hash).toBe(hash)

    await runAsServiceRole(async (client) => {
      await client.query('DELETE FROM public.bankid_identities WHERE user_id = $1', [userId])
    })
    expect(await identityRow(userId)).toBeUndefined()
  })
})

describe('bankid_enrichment: written by the server only', () => {
  it('refuses a signed-in person who changes or deletes their own register roles', async () => {
    const userId = await insertAuthUser()
    await seedEnrichment(userId)

    await withUserContext(userId, async (client) => {
      await client.query('SAVEPOINT attempt')
      await expect(
        client.query(
          `UPDATE public.bankid_enrichment SET company_roles = '[{"companyRegistrationNumber":"5560000001"}]'::jsonb WHERE user_id = $1`,
          [userId],
        ),
      ).rejects.toThrow(/permission denied/i)
      await client.query('ROLLBACK TO SAVEPOINT attempt')
      await expect(
        client.query('DELETE FROM public.bankid_enrichment WHERE user_id = $1', [userId]),
      ).rejects.toThrow(/permission denied/i)
    })

    const { rows } = await getPool().query<{ company_roles: unknown }>(
      'SELECT company_roles FROM public.bankid_enrichment WHERE user_id = $1',
      [userId],
    )
    expect(rows).toEqual([{ company_roles: [] }])
  })
})
