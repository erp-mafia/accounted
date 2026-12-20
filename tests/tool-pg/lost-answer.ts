/**
 * Clients whose connection fails at a chosen point, over a real PostgREST and
 * Postgres: the database carries the request out, and the answer never comes
 * back. What the caller makes of that is what the tests that use them ask.
 */
import type { OperationContext } from '@/lib/operations/types'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Picks = (method: string, url: string) => boolean

const silent = { warn() {}, error() {}, info() {}, debug() {} } as never

export const contextOf = (company: { companyId: string; userId: string }, supabase: unknown): OperationContext => ({
  supabase: supabase as never,
  companyId: company.companyId,
  userId: company.userId,
  log: silent,
})

/** A client that loses the answer to the first request `lost` names, once the database has carried it out. */
export function clientLosing(lost: Picks) {
  let done = false
  return createToolPgClient({
    afterResponse: async (method, url) => {
      if (done || !lost(method, url)) return
      done = true
      throw new Error('the connection was dropped')
    },
  })
}

/** A client whose process is gone once the first request `last` names is answered: no later request is sent. */
export function clientDyingAfter(last: Picks) {
  let dead = false
  return createToolPgClient({
    beforeRequest: async () => {
      if (dead) throw new Error('the process is gone')
    },
    afterResponse: async (method, url) => {
      if (last(method, url)) dead = true
    },
  })
}

/** A client that stops before the nth request `held` names is sent, until it is released. */
export function clientHeldAt(held: Picks, nth = 1) {
  let seen = 0
  let arrive!: () => void
  let release!: () => void
  const reached = new Promise<void>((resolve) => (arrive = resolve))
  const released = new Promise<void>((resolve) => (release = resolve))
  const client = createToolPgClient({
    beforeRequest: async (method, url) => {
      if (!held(method, url) || (seen += 1) !== nth) return
      arrive()
      await released
    },
  })
  return { client, reached, release }
}

/** Runs one statement with triggers off: rows as time or the code before could leave them. */
export async function withTriggersOff(sql: string, params: unknown[]) {
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query('SET LOCAL session_replication_role = replica')
    await connection.query(sql, params)
    await connection.query('COMMIT')
  } finally {
    connection.release()
  }
}

/** Posted verifikat of the company whose text begins so. */
export async function standing(company: { companyId: string }, description: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND description LIKE $2 AND status = 'posted'`,
    [company.companyId, `${description}%`],
  )
  return rows[0]!.n
}
