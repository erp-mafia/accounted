/**
 * DELETE /api/v1/companies/{companyId}/webhooks/{id} over a real PostgREST and
 * Postgres: a webhook that has delivered events is deleted (204), and every
 * delivery to it stays, detached from it. The database's own rule is in
 * tests/pg/webhook-delete-keeps-deliveries.pg.test.ts.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

// The key, on the service role: the owner of the seeded company.
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => createToolPgClient(),
    validateApiKey: async () => ({
      userId: session.userId,
      companyId: session.companyId,
      apiKeyId: null,
      apiKeyName: 'Nyckel',
      scopes: ['webhooks:manage'],
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      serviceAccount: null,
    }),
  }
})

import { DELETE, GET } from '@/app/api/v1/companies/[companyId]/webhooks/[id]/route'

function call(method: 'GET' | 'DELETE', webhookId: string): Promise<Response> {
  const handler = method === 'GET' ? GET : DELETE
  return handler(
    new Request(`http://localhost/api/v1/companies/${session.companyId}/webhooks/${webhookId}`, {
      method,
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID() },
    }),
    { params: Promise.resolve({ companyId: session.companyId, id: webhookId }) },
  )
}

describe('DELETE /api/v1/companies/{companyId}/webhooks/{id} over PostgREST', () => {
  it('deletes a webhook that has delivered events and keeps its deliveries', async () => {
    const { userId, companyId } = await seedCompany()
    Object.assign(session, { userId, companyId })
    const webhookId = randomUUID()
    await getPool().query(
      `INSERT INTO public.webhooks (id, company_id, name, event_type, webhook_url, secret, active)
       VALUES ($1, $2, 'tool-pg', 'invoice.paid', 'https://example.com/hook', $3, true)`,
      [webhookId, companyId, `whsec_${randomUUID().replace(/-/g, '')}`],
    )
    // Next attempt a day ahead: no claim of due deliveries in another file takes the live one.
    await getPool().query(
      `INSERT INTO public.webhook_deliveries
         (webhook_id, company_id, event_type, payload, api_version, status, attempts, response_status,
          delivered_at, next_attempt_at)
       SELECT $1, $2, 'invoice.paid', '{"invoice": {"status": "paid"}}', '2026-05-12', s, 1,
              CASE WHEN s = 'delivered' THEN 200 ELSE 500 END,
              CASE WHEN s = 'delivered' THEN now() END, now() + interval '1 day'
         FROM unnest(ARRAY['delivered', 'dead', 'failed']) AS s`,
      [webhookId, companyId],
    )

    expect((await call('DELETE', webhookId)).status).toBe(204)

    expect((await call('GET', webhookId)).status).toBe(404)
    const { rows: deliveries } = await getPool().query(
      `SELECT webhook_id, status FROM public.webhook_deliveries WHERE company_id = $1 ORDER BY status`,
      [companyId],
    )
    expect(deliveries).toEqual([
      { webhook_id: null, status: 'dead' },
      { webhook_id: null, status: 'delivered' },
      { webhook_id: null, status: 'failed' },
    ])
    const { rows: audit } = await getPool().query(
      `SELECT description FROM public.audit_log
        WHERE company_id = $1 AND table_name = 'webhooks' AND action = 'DELETE' AND record_id = $2`,
      [companyId, webhookId],
    )
    expect(audit).toEqual([{ description: 'Webhook deleted: "tool-pg" (invoice.paid)' }])
  })
})
