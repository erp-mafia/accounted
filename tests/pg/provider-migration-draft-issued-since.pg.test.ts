import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { getClient } from './setup'

/**
 * A sales invoice an earlier import stored as a draft, and that the provider
 * says went out, stops being a draft when a later register job finds it again:
 * commit_provider_migration_records (current definition: 20261217070914) gives
 * it the status and the payment columns the import writes for a new row. One
 * the provider still calls a draft, one that is no longer the provider's
 * invoice (number, dates, customer), and one with a deduction or a payment here
 * stays a draft; nothing is booked and no payment row is made. An invoice the
 * import left part paid follows the provider when more is paid there.
 */
it('issues a stored draft the provider reports issued, and only that', async () => {
  const client = await getClient()
  try {
    const sql = readFileSync(
      fileURLToPath(new URL('./sql/provider-migration-draft-issued-since.sql', import.meta.url)),
      'utf8',
    )
    await expect(client.query(sql)).resolves.toBeDefined()
  } finally {
    // A lost connection fails the rollback too: drop the client, and let the
    // error that broke it be the one reported.
    const rolledBack = await client.query('ROLLBACK').then(() => true, () => false)
    client.release(!rolledBack)
  }
})
