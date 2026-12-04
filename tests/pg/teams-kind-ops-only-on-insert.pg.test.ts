import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261204150000_teams_kind_ops_only_on_insert.sql: a user session
// creates personal teams only, and a byrå team is made on the ops path. What
// a byrå team is decides the byrå price a client company pays on its own
// subscription (lib/byra-billing/client-price.ts) and the multi_user seed.
// The UPDATE guard is tested in teams-kind-deterministic-attachment.pg.test.ts.

async function failureOf(fn: () => Promise<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await fn()
    return {}
  } catch (err) {
    return { code: (err as { code?: string }).code, message: (err as { message?: string }).message }
  }
}

describe('teams.kind ops-only on INSERT', () => {
  it('refuses a byrå team created from a user session with 42501', async () => {
    const user = await insertAuthUser()

    const { code, message } = await failureOf(() =>
      withUserContext(user, (client) =>
        client.query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Min byrå', $2, 'byra')`, [
          randomUUID(),
          user,
        ]),
      ),
    )

    expect(code).toBe('42501')
    expect(message).toMatch(/ops-managed/)
  })

  it('lets a user session create a personal team, by default and by name', async () => {
    const user = await insertAuthUser()

    await withUserContext(user, async (client) => {
      const byDefault = await client.query(`INSERT INTO public.teams (id, name, created_by) VALUES ($1, 'Personal', $2)`, [
        randomUUID(),
        user,
      ])
      expect(byDefault.rowCount).toBe(1)
      const named = await client.query(
        `INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Personal', $2, 'personal')`,
        [randomUUID(), user],
      )
      expect(named.rowCount).toBe(1)
    })
  })

  it('allows a byrå team on the ops path (no auth context)', async () => {
    const owner = await insertAuthUser()

    const { rows } = await getPool().query<{ kind: string }>(
      `INSERT INTO public.teams (name, created_by, kind) VALUES ('Byrå', $1, 'byra') RETURNING kind`,
      [owner],
    )

    expect(rows[0]!.kind).toBe('byra')
  })
})
