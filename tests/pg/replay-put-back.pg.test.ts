import { readFileSync } from 'node:fs'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient } from './setup'

// put_back() brings a bug in a database function back for the nightly replay
// (scripts/replay/put-back.sql), as an edit of the function as it is today.
// Lines that main has rewritten must stop it: a quiet miss would put nothing
// back, and the replay would blame the check.

async function onSample<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(readFileSync('scripts/replay/put-back.sql', 'utf8'))
    await client.query(`CREATE FUNCTION public.replay_sample(a int, b int) RETURNS int
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $body$ SELECT a + a * b $body$`)
    return await run(client)
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

const putBack = (client: PoolClient, ...pairs: string[]) =>
  client.query(`SELECT pg_temp.put_back('public.replay_sample(int, int)', VARIADIC $1::text[])`, [pairs])

describe('put_back', () => {
  it('changes the lines it is given and leaves the rest of the function alone', async () => {
    const { rows } = await onSample(async (client) => {
      await putBack(client, 'a * b', 'a - b', 'SELECT a', 'SELECT 10')
      return client.query(
        `SELECT replay_sample(3, 2) AS answer, prosecdef, provolatile, proconfig
           FROM pg_proc WHERE oid = 'public.replay_sample(int, int)'::regprocedure`,
      )
    })
    expect(rows).toEqual([{ answer: 11, prosecdef: true, provolatile: 's', proconfig: ['search_path=public'] }])
  })

  it.each([
    ['not there', 'a * 7'],
    ['there more than once', 'a'],
  ])('refuses lines that are %s', async (_what, lines) => {
    await expect(onSample((client) => putBack(client, lines, 'b'))).rejects.toThrow('no longer has the lines')
  })
})
