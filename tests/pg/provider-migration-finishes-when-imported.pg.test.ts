import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { getClient } from './setup'

/**
 * A register import ends by itself when every record it noted was imported
 * (advance_provider_migration_job, current definition: 20261216162500): the
 * record stays noted with its reason and the next fetch can start. One that
 * did not come in still stops the job and can be retried.
 */
it('finishes a job whose noted records were all imported, and stops one with a record that did not come in', async () => {
  const client = await getClient()
  try {
    const sql = readFileSync(
      fileURLToPath(new URL('./sql/provider-migration-finishes-when-imported.sql', import.meta.url)),
      'utf8',
    )
    await expect(client.query(sql)).resolves.toBeDefined()
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
})
