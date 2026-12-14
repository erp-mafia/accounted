import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool } from '@/tests/pg/setup'
import { seedCompany } from '@/tests/pg/fixtures'

const MIGRATION_SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/20261214213500_invoice_inbox_stripe_invoice_unique.sql'),
  'utf8',
)

async function indexPredicate(client: PoolClient): Promise<string | null> {
  const { rows } = await client.query<{ def: string }>(
    `SELECT indexdef AS def FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = 'idx_invoice_inbox_stripe_invoice_unique'`,
  )
  return rows[0]?.def ?? null
}

/**
 * Migration 20261214213500: one inbox item per company for each paid Stripe
 * subscription invoice. src/lib/stripe/billing-invoice-inbox.ts looks for an
 * earlier item, then inserts after a Stripe call, a download and an upload;
 * the index is what stops two deliveries at the same moment from both filing.
 */
describe('invoice_inbox_items: one item per Stripe invoice', () => {
  function insertItem(
    client: PoolClient,
    companyId: string,
    userId: string,
    stripeInvoiceId: string | null,
    createdAt?: string,
  ) {
    const context = stripeInvoiceId
      ? { intake_source: 'system', stripe_invoice_id: stripeInvoiceId, stripe_invoice_number: 'TEST-0001' }
      : { intake_source: 'system' }
    return client.query<{ id: string }>(
      `INSERT INTO public.invoice_inbox_items
         (company_id, user_id, status, source, channel_context, created_at)
       VALUES ($1, $2, 'received', 'upload', $3::jsonb, coalesce($4::timestamptz, now()))
       RETURNING id`,
      [companyId, userId, JSON.stringify(context), createdAt ?? null],
    )
  }

  it('lets one of two concurrent deliveries file the invoice; the other gets a unique violation', async () => {
    const { companyId, userId } = await seedCompany()
    const invoiceId = `in_race_${companyId}`
    const first = await getClient()
    const second = await getClient()
    try {
      await first.query('BEGIN')
      await second.query('BEGIN')
      await insertItem(first, companyId, userId, invoiceId)
      // The second webhook delivery, which passed the lookup before either
      // inserted: it waits on the first transaction's index entry if it gets
      // there before the commit, and fails with 23505 either way.
      const racing = insertItem(second, companyId, userId, invoiceId).then(
        () => null,
        (error: { code?: string }) => error,
      )
      await first.query('COMMIT')
      expect((await racing)?.code).toBe('23505')
      await second.query('ROLLBACK')

      const { rows } = await getPool().query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.invoice_inbox_items
          WHERE company_id = $1 AND channel_context->>'stripe_invoice_id' = $2`,
        [companyId, invoiceId],
      )
      expect(rows[0].n).toBe('1')
    } finally {
      await first.query('ROLLBACK').catch(() => {})
      await second.query('ROLLBACK').catch(() => {})
      first.release()
      second.release()
      await getPool().query(
        `DELETE FROM public.invoice_inbox_items WHERE company_id = $1 AND channel_context->>'stripe_invoice_id' = $2`,
        [companyId, invoiceId],
      )
    }
  })

  it('limits only the same invoice in the same company', async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await insertItem(client, a.companyId, a.userId, 'in_shared')
      // Another company's item for the same invoice id, another invoice, and
      // items from doors that carry no Stripe invoice id all stand.
      await insertItem(client, b.companyId, b.userId, 'in_shared')
      await insertItem(client, a.companyId, a.userId, 'in_other')
      await insertItem(client, a.companyId, a.userId, null)
      await insertItem(client, a.companyId, a.userId, null)

      await client.query('SAVEPOINT repeat')
      await expect(insertItem(client, a.companyId, a.userId, 'in_shared')).rejects.toMatchObject({ code: '23505' })
      await client.query('ROLLBACK TO SAVEPOINT repeat')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('leaves items filed before the index alone, so the build never fails on an older duplicate', async () => {
    const { companyId, userId } = await seedCompany()
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await insertItem(client, companyId, userId, 'in_before', '2026-12-01T10:00:00Z')
      await insertItem(client, companyId, userId, 'in_before', '2026-12-01T10:00:01Z')
      const { rows } = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.invoice_inbox_items
          WHERE company_id = $1 AND channel_context->>'stripe_invoice_id' = 'in_before'`,
        [companyId],
      )
      expect(rows[0].n).toBe('2')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('starts at 2026-12-14 on a database with no duplicate', async () => {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL TimeZone = 'UTC'`)
      expect(await indexPredicate(client)).toContain(`created_at >= '2026-12-14 00:00:00+00'`)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('still builds when a race made a duplicate after the cutoff but before the migration ran', async () => {
    const { companyId, userId } = await seedCompany()
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL TimeZone = 'UTC'`)
      // The state the migration meets: no index yet, and a duplicate pair
      // filed on 2026-12-14 by the race the index exists to stop.
      await client.query('DROP INDEX public.idx_invoice_inbox_stripe_invoice_unique')
      const kept = await insertItem(client, companyId, userId, 'in_window', '2026-12-14T10:00:00Z')
      const spare = await insertItem(client, companyId, userId, 'in_window', '2026-12-14T10:00:01Z')

      await client.query(MIGRATION_SQL)

      // Built from 2026-12-14, leaving out only the later copy.
      const predicate = await indexPredicate(client)
      expect(predicate).toContain(`created_at >= '2026-12-14 00:00:00+00'`)
      expect(predicate).toContain(spare.rows[0].id)
      expect(predicate).not.toContain(kept.rows[0].id)
      const { rows } = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.invoice_inbox_items
          WHERE company_id = $1 AND channel_context->>'stripe_invoice_id' = 'in_window'`,
        [companyId],
      )
      expect(rows[0].n).toBe('2')

      // Items filed after the migration are held unique.
      await insertItem(client, companyId, userId, 'in_after')
      await client.query('SAVEPOINT repeat')
      await expect(insertItem(client, companyId, userId, 'in_after')).rejects.toMatchObject({ code: '23505' })
      await client.query('ROLLBACK TO SAVEPOINT repeat')

      // So are items stamped earlier than the newest copy, as an insert whose
      // transaction began before it would be, and a third copy of the pair.
      await insertItem(client, companyId, userId, 'in_early', '2026-12-14T10:00:00.5Z')
      await client.query('SAVEPOINT early')
      await expect(
        insertItem(client, companyId, userId, 'in_early', '2026-12-14T10:00:00.6Z'),
      ).rejects.toMatchObject({ code: '23505' })
      await client.query('ROLLBACK TO SAVEPOINT early')
      await client.query('SAVEPOINT third')
      await expect(insertItem(client, companyId, userId, 'in_window')).rejects.toMatchObject({ code: '23505' })
      await client.query('ROLLBACK TO SAVEPOINT third')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })
})
