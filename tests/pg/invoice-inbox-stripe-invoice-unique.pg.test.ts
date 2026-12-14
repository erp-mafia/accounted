import { describe, it, expect } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool } from '@/tests/pg/setup'
import { seedCompany } from '@/tests/pg/fixtures'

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
      // Waits on the first transaction's index entry, as the second webhook
      // delivery does when both passed the lookup before either inserted.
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
})
