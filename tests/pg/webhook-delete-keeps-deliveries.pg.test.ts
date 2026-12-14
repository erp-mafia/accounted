import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'

/**
 * Deleting a webhook keeps its deliveries
 * (20261214004000_webhook_delete_keeps_finished_deliveries):
 * webhook_deliveries_webhook_id_fkey (ON DELETE SET NULL) detaches every
 * delivery from the deleted webhook, the delivered and dead ones included,
 * and a delivered or dead delivery stays exactly as it was apart from that
 * reference, its updated_at included (the time it finished). Nothing else
 * may detach a finished delivery: not while its webhook exists, not together
 * with another change, and not by moving it to another webhook.
 */

type Status = 'pending' | 'in_flight' | 'delivered' | 'failed' | 'dead'

const PAYLOAD = { invoice: { id: '5f0c8a1e-2b3c-4d5e-8f90-a1b2c3d4e5f6', status: 'paid', total: 1250.5 } }

let companyId: string

beforeAll(async () => {
  ;({ companyId } = await seedCompany())
})

async function insertWebhook(): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.webhooks (id, company_id, name, event_type, webhook_url, secret, active)
     VALUES ($1, $2, 'pg-test', 'invoice.paid', 'https://example.com/hook', $3, true)`,
    [id, companyId, `whsec_${randomUUID().replace(/-/g, '')}`],
  )
  return id
}

/**
 * A delivery queued and last written two days ago: inside the 30 days of the
 * nightly personal-details removal, so no other file's removal batch takes
 * it. Its next attempt is a day ahead, so no claim of due deliveries in
 * another file takes a live one.
 */
async function insertDelivery(webhookId: string, status: Status): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.webhook_deliveries
       (id, webhook_id, company_id, event_type, payload, api_version, status, attempts,
        response_status, response_body, error, request_id, created_at, updated_at, delivered_at, next_attempt_at)
     VALUES ($1, $2, $3, 'invoice.paid', $4::jsonb, '2026-05-12', $5, 1,
             $6, '{"received": true}', $7, 'whfan_pg-test',
             now() - interval '2 days', now() - interval '2 days',
             CASE WHEN $5 = 'delivered' THEN now() - interval '2 days' END,
             now() + interval '1 day')`,
    [
      id,
      webhookId,
      companyId,
      JSON.stringify(PAYLOAD),
      status,
      status === 'delivered' ? 200 : 500,
      status === 'delivered' ? null : 'HTTP 500',
    ],
  )
  return id
}

type Stored = { webhook_id: string | null; rest: Record<string, unknown> }

/** The delivery as stored: its webhook reference, and every other column. */
async function stored(id: string): Promise<Stored> {
  const { rows } = await getPool().query<Stored>(
    `SELECT webhook_id, to_jsonb(d) - 'webhook_id' AS rest FROM public.webhook_deliveries d WHERE id = $1`,
    [id],
  )
  return rows[0]!
}

/** As the v1 DELETE /webhooks/{id} route does it: the service role through PostgREST. */
async function deleteWebhook(webhookId: string): Promise<number> {
  return runAsServiceRole(async (client) => {
    const result = await client.query(`DELETE FROM public.webhooks WHERE company_id = $1 AND id = $2`, [
      companyId,
      webhookId,
    ])
    return result.rowCount ?? 0
  })
}

describe('deleting a webhook keeps its deliveries (pg)', () => {
  it('deletes a webhook with delivered and dead deliveries and keeps each one as it was, without the reference', async () => {
    const webhookId = await insertWebhook()
    const delivered = await insertDelivery(webhookId, 'delivered')
    const dead = await insertDelivery(webhookId, 'dead')
    const retrying = await insertDelivery(webhookId, 'failed')
    const deliveredBefore = await stored(delivered)
    const deadBefore = await stored(dead)

    expect(await deleteWebhook(webhookId)).toBe(1)

    const { rows: webhooks } = await getPool().query(`SELECT 1 FROM public.webhooks WHERE id = $1`, [webhookId])
    expect(webhooks).toEqual([])
    // Every other column as before, updated_at included: for a dead delivery
    // that is the time it died.
    expect(await stored(delivered)).toEqual({ webhook_id: null, rest: deliveredBefore.rest })
    expect(await stored(dead)).toEqual({ webhook_id: null, rest: deadBefore.rest })
    // A delivery still being retried is detached too, and goes dormant.
    expect(await stored(retrying)).toMatchObject({ webhook_id: null, rest: { status: 'failed' } })
  })

  it('detaches a finished delivery whose personal details were already taken out', async () => {
    const webhookId = await insertWebhook()
    const delivered = await insertDelivery(webhookId, 'delivered')
    await getPool().query(`UPDATE public.webhook_deliveries SET personal_details_removed_at = now() WHERE id = $1`, [
      delivered,
    ])
    const before = await stored(delivered)

    expect(await deleteWebhook(webhookId)).toBe(1)

    expect(await stored(delivered)).toEqual({ webhook_id: null, rest: before.rest })
  })

  it('stamps updated_at on the write that finishes a delivery, and not on the detach after it', async () => {
    const webhookId = await insertWebhook()
    const attempt = await insertDelivery(webhookId, 'in_flight')
    const queuedAt = String((await stored(attempt)).rest.updated_at)

    // As the dispatcher gives up on it.
    await getPool().query(
      `UPDATE public.webhook_deliveries SET status = 'dead', error = 'attempts_exhausted' WHERE id = $1`,
      [attempt],
    )
    const diedAt = String((await stored(attempt)).rest.updated_at)
    expect(Date.parse(diedAt)).toBeGreaterThan(Date.parse(queuedAt))

    expect(await deleteWebhook(webhookId)).toBe(1)
    expect((await stored(attempt)).rest.updated_at).toBe(diedAt)
  })

  it('never detaches a finished delivery from a webhook that exists, or with another change', async () => {
    const webhookId = await insertWebhook()
    const delivered = await insertDelivery(webhookId, 'delivered')
    const dead = await insertDelivery(webhookId, 'dead')
    const other = await insertWebhook()
    const before = await stored(delivered)

    for (const id of [delivered, dead]) {
      await expect(
        getPool().query(`UPDATE public.webhook_deliveries SET webhook_id = NULL WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: '23514' })
    }
    await expect(
      getPool().query(
        `UPDATE public.webhook_deliveries SET webhook_id = NULL, payload = '{"forged": true}' WHERE id = $1`,
        [delivered],
      ),
    ).rejects.toMatchObject({ code: '23514' })
    // Not in the statement that deletes the webhook either, where the trigger
    // already sees the webhook gone: neither another change with the detach,
    // nor a move to another webhook.
    await expect(
      getPool().query(
        `WITH gone AS (DELETE FROM public.webhooks WHERE id = $1 RETURNING id)
         UPDATE public.webhook_deliveries SET webhook_id = NULL, payload = '{"forged": true}'
          WHERE id = $2 AND EXISTS (SELECT 1 FROM gone)`,
        [webhookId, delivered],
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      getPool().query(
        `WITH gone AS (DELETE FROM public.webhooks WHERE id = $1 RETURNING id)
         UPDATE public.webhook_deliveries SET webhook_id = $3
          WHERE id = $2 AND EXISTS (SELECT 1 FROM gone)`,
        [webhookId, delivered, other],
      ),
    ).rejects.toMatchObject({ code: '23514' })

    expect(await stored(delivered)).toEqual(before)
    const { rows: webhooks } = await getPool().query(`SELECT 1 FROM public.webhooks WHERE id = $1`, [webhookId])
    expect(webhooks).toHaveLength(1)
  })

  it('keeps a detached finished delivery immutable', async () => {
    const webhookId = await insertWebhook()
    const delivered = await insertDelivery(webhookId, 'delivered')
    expect(await deleteWebhook(webhookId)).toBe(1)
    const detached = await stored(delivered)

    await expect(
      getPool().query(`UPDATE public.webhook_deliveries SET payload = '{"forged": true}' WHERE id = $1`, [delivered]),
    ).rejects.toMatchObject({ code: '23514' })
    // The reference does not come back, to the same or another webhook, and
    // there is no second detach.
    const other = await insertWebhook()
    await expect(
      getPool().query(`UPDATE public.webhook_deliveries SET webhook_id = $2 WHERE id = $1`, [delivered, other]),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      getPool().query(`UPDATE public.webhook_deliveries SET webhook_id = NULL WHERE id = $1`, [delivered]),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(getPool().query(`DELETE FROM public.webhook_deliveries WHERE id = $1`, [delivered])).rejects.toMatchObject(
      { code: '23514' },
    )

    expect(await stored(delivered)).toEqual(detached)
  })
})
