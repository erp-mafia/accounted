import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'

// companies.tic_snapshot and tic_snapshot_fetched_at hold what the company
// register answered. The server stores it, with the service role
// (src/lib/company/registry-snapshot.ts); a session reads it.

const ANSWER = { companyName: 'Test AB', legalEntityType: 'AB', isCeased: false }
const FETCHED_AT = '2026-12-01T08:00:00.000Z'
const SERVER_ONLY = { code: '42501', message: 'companies.tic_snapshot is written by the server only' }

/** A company with a stored answer, its owner, and an admin. */
async function companyWithAnswer() {
  const { userId: ownerId, companyId } = await seedCompany()
  const adminId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: adminId, role: 'admin' })
  await runAsServiceRole((client) =>
    client.query('UPDATE public.companies SET tic_snapshot = $2::jsonb, tic_snapshot_fetched_at = $3 WHERE id = $1', [
      companyId,
      JSON.stringify(ANSWER),
      FETCHED_AT,
    ]),
  )
  return { ownerId, adminId, companyId }
}

/** Runs a statement behind a savepoint: its error, or how many rows it wrote. */
async function attempt(client: PoolClient, sql: string, params: unknown[]): Promise<{ code: unknown; message: string } | { rows: number }> {
  await client.query('SAVEPOINT attempt')
  try {
    const { rowCount } = await client.query(sql, params)
    await client.query('RELEASE SAVEPOINT attempt')
    return { rows: rowCount ?? 0 }
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT attempt')
    const { code, message } = error as { code?: unknown; message?: unknown }
    return { code, message: String(message) }
  }
}

async function stored(client: Pick<PoolClient, 'query'>, companyId: string) {
  const { rows } = await client.query<{ tic_snapshot: unknown; tic_snapshot_fetched_at: Date | null }>(
    'SELECT tic_snapshot, tic_snapshot_fetched_at FROM public.companies WHERE id = $1',
    [companyId],
  )
  return { answer: rows[0]!.tic_snapshot, fetchedAt: rows[0]!.tic_snapshot_fetched_at?.toISOString() ?? null }
}

describe("companies: the register's answer is stored by the server", () => {
  it.each(['ownerId', 'adminId'] as const)('a session leaves the answer and its date as they are (%s)', async (who) => {
    const company = await companyWithAnswer()

    await withUserContext(company[who], async (client) => {
      for (const [set, value] of [
        ['tic_snapshot = $2::jsonb', JSON.stringify({ companyName: 'Annat AB' })],
        ['tic_snapshot = $2::jsonb', null],
        ['tic_snapshot_fetched_at = $2::timestamptz', '2026-12-02T08:00:00.000Z'],
        ['tic_snapshot_fetched_at = $2::timestamptz', null],
      ] as const) {
        expect(await attempt(client, `UPDATE public.companies SET ${set} WHERE id = $1`, [company.companyId, value])).toEqual(SERVER_ONLY)
      }
      expect(await stored(client, company.companyId)).toEqual({ answer: ANSWER, fetchedAt: FETCHED_AT })
    })
  })

  it('a session starts a company without an answer', async () => {
    const userId = await insertAuthUser()

    await withUserContext(userId, async (client) => {
      const insert = (columns: string, values: string, params: unknown[]) =>
        attempt(
          client,
          `INSERT INTO public.companies (id, name, entity_type, created_by${columns}) VALUES ($1, 'Test AB', 'aktiebolag', $2${values})`,
          [randomUUID(), userId, ...params],
        )
      expect(await insert(', tic_snapshot', ', $3::jsonb', [JSON.stringify(ANSWER)])).toEqual(SERVER_ONLY)
      expect(await insert(', tic_snapshot_fetched_at', ', now()', [])).toEqual(SERVER_ONLY)
      expect(await insert('', '', [])).toEqual({ rows: 1 })
      expect(await insert(', tic_snapshot, tic_snapshot_fetched_at', ', NULL, NULL', [])).toEqual({ rows: 1 })
    })
  })

  it('an upsert from a session leaves the answer as it is too', async () => {
    const { ownerId, companyId } = await companyWithAnswer()

    await withUserContext(ownerId, async (client) => {
      expect(
        await attempt(
          client,
          `INSERT INTO public.companies (id, name, entity_type, created_by) VALUES ($1, 'Test AB', 'aktiebolag', $2)
           ON CONFLICT (id) DO UPDATE SET tic_snapshot_fetched_at = now()`,
          [companyId, ownerId],
        ),
      ).toEqual(SERVER_ONLY)
      expect(await stored(client, companyId)).toEqual({ answer: ANSWER, fetchedAt: FETCHED_AT })
    })
  })

  it('a session keeps writing the other columns, and may send the answer back unchanged', async () => {
    const { ownerId, companyId } = await companyWithAnswer()

    await withUserContext(ownerId, async (client) => {
      expect(await attempt(client, "UPDATE public.companies SET name = 'Nytt namn AB' WHERE id = $1", [companyId])).toEqual({ rows: 1 })
      expect(
        await attempt(
          client,
          "UPDATE public.companies SET name = 'Nyare namn AB', tic_snapshot = $2::jsonb, tic_snapshot_fetched_at = $3 WHERE id = $1",
          [companyId, JSON.stringify(ANSWER), FETCHED_AT],
        ),
      ).toEqual({ rows: 1 })
    })
  })

  it('the server stores, replaces and clears the answer', async () => {
    const { companyId } = await companyWithAnswer()
    expect(await stored(getPool() as never, companyId)).toEqual({ answer: ANSWER, fetchedAt: FETCHED_AT })

    const next = { ...ANSWER, companyName: 'Nytt namn AB' }
    await runAsServiceRole((client) =>
      client.query('UPDATE public.companies SET tic_snapshot = $2::jsonb, tic_snapshot_fetched_at = $3 WHERE id = $1', [
        companyId,
        JSON.stringify(next),
        '2026-12-03T08:00:00.000Z',
      ]),
    )
    expect(await stored(getPool() as never, companyId)).toEqual({ answer: next, fetchedAt: '2026-12-03T08:00:00.000Z' })

    await runAsServiceRole((client) =>
      client.query('UPDATE public.companies SET tic_snapshot = NULL, tic_snapshot_fetched_at = NULL WHERE id = $1', [companyId]),
    )
    expect(await stored(getPool() as never, companyId)).toEqual({ answer: null, fetchedAt: null })
  })

  it('an owner who starts the company over takes its answer along', async () => {
    const { ownerId, companyId } = await companyWithAnswer()

    await withUserContext(ownerId, async (client) => {
      const { rows } = await client.query<{ result: { ok: boolean; replacement_company_id?: string } }>(
        "SELECT public.reset_company_for_migration($1, 'Test AB', 'The first migration used the wrong fiscal periods.', true, true) AS result",
        [companyId],
      )
      expect(rows[0]!.result.ok).toBe(true)
      expect(await stored(client, rows[0]!.result.replacement_company_id!)).toEqual({ answer: ANSWER, fetchedAt: FETCHED_AT })
    })
  })
})
