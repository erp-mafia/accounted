import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { it } from 'vitest'
import { getClient } from './setup'

it('marks at most 500 idle companies a call, oldest due first, with marks spread so they do not expire together', async () => {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(readFileSync(resolve(process.cwd(), 'tests/pg/sql/invoice-completion-idle-batch.sql'), 'utf8'))
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
})
