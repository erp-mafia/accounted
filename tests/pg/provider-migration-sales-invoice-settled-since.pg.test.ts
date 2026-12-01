import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { getClient } from './setup'

/**
 * A sales invoice an earlier import stored while it was open, and that the
 * customer has paid at the provider since, takes the provider's settlement
 * when a later register job finds it again: commit_provider_migration_records
 * (current definition: 20261201193000) keeps the stored header and writes
 * only the payment state the import writes for a new row. One still open at
 * the provider, and one whose payment something here decided (a payment row,
 * a credit note, a deduction, a write-off, an autogiro debit), stays as it
 * is; nothing is booked and no payment row is made.
 */
it('settles a stored sales invoice the provider reports paid since the earlier import', async () => {
  const client = await getClient()
  try {
    const sql = readFileSync(
      fileURLToPath(new URL('./sql/provider-migration-sales-invoice-settled-since.sql', import.meta.url)),
      'utf8',
    )
    await expect(client.query(sql)).resolves.toBeDefined()
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
})
