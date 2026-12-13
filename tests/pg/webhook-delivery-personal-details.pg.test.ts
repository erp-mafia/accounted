import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'

/**
 * A webhook delivery carries the event it sent, and what can name a person
 * leaves it 30 days after it was queued, as it leaves the event
 * (20261213233000_webhook_delivery_personal_details_after_30_days):
 * remove_event_personal_details takes the personal details out of delivered
 * and dead deliveries past 30 days, and out of those whose webhook was
 * deleted; a delivery the dispatcher may still send keeps its payload; and a
 * delivered or dead row stays immutable apart from that one change, which the
 * database writes itself.
 */

const INVOICE_ID = '5f0c8a1e-2b3c-4d5e-8f90-a1b2c3d4e5f6'
const CUSTOMER_ID = '0b6f3c2d-1e4a-4b5c-9d8e-7f6a5b4c3d2e'

/** An invoice.sent payload as the fan-out queues it: the invoice with its customer and lines. */
const PAYLOAD = {
  invoice: {
    id: INVOICE_ID,
    invoice_number: '2026-001',
    invoice_date: '2026-10-01',
    status: 'sent',
    currency: 'SEK',
    total: 1250.5,
    our_reference: 'Anna Andersson',
    customer: {
      id: CUSTOMER_ID,
      name: 'Anna Andersson',
      email: 'anna@example.se',
      address_line1: 'Storgatan 1',
      country: 'SE',
    },
    items: [{ description: 'Konsulttimmar', quantity: 2, unit_price: 500, account_number: '3001' }],
  },
}

/** What stays of it (event_data_without_personal_details): ids, dates, amounts, codes and BAS accounts. */
const PAYLOAD_KEPT = {
  invoice: {
    id: INVOICE_ID,
    invoice_number: null,
    invoice_date: '2026-10-01',
    status: 'sent',
    currency: 'SEK',
    total: 1250.5,
    our_reference: null,
    customer: {
      id: CUSTOMER_ID,
      name: null,
      email: null,
      address_line1: null,
      country: 'SE',
    },
    items: [{ description: null, quantity: 2, unit_price: 500, account_number: '3001' }],
  },
}

const PREVIOUS = { status: 'draft', our_reference: 'Bo Berg' }
const PREVIOUS_KEPT = { status: 'draft', our_reference: null }

/** A receiver's answer that echoes a name back. */
const RESPONSE_BODY = '{"received": true, "customer": "Anna Andersson"}'

type Status = 'pending' | 'in_flight' | 'delivered' | 'failed' | 'dead'

type DeliveryRow = {
  status: Status
  payload: unknown
  previous_attributes: unknown
  response_status: number | null
  response_body: string | null
  response_headers: unknown
  error: string | null
}

const DELIVERY_COLUMNS = 'status, payload, previous_attributes, response_status, response_body, response_headers, error'

async function asService<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return runAsServiceRole(async (client) => (await client.query(sql, params)).rows as T[])
}

async function removeBatch(limit = 1000): Promise<number> {
  const [{ n }] = await asService<{ n: number }>(`SELECT public.remove_event_personal_details($1) AS n`, [limit])
  return n
}

/** Run batches until none is left: rows other files committed are done first. */
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await removeBatch(10000)) === 0) return
  throw new Error('remove_event_personal_details did not finish')
}

async function insertWebhook(companyId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.webhooks (id, company_id, name, event_type, webhook_url, secret, active)
     VALUES ($1, $2, 'pg-test', 'invoice.sent', 'https://example.com/hook', $3, true)`,
    [id, companyId, `whsec_${randomUUID().replace(/-/g, '')}`],
  )
  return id
}

/**
 * A delivery queued `days` ago and last written then. Its next attempt is a
 * day ahead, so a claim of due deliveries in another file sharing the
 * database never takes it.
 */
async function insertDelivery(params: {
  webhookId: string
  companyId: string
  status: Status
  days: number
}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.webhook_deliveries
       (id, webhook_id, company_id, event_type, payload, previous_attributes, api_version, status, attempts,
        response_status, response_body, response_headers, error, request_id, created_at, updated_at, delivered_at,
        next_attempt_at)
     VALUES ($1, $2, $3, 'invoice.sent', $4::jsonb, $5::jsonb, '2026-05-12', $6, 1,
             $7, $8, '{"content-type": "application/json"}'::jsonb, $9, 'whfan_pg-test',
             now() - make_interval(days => $10), now() - make_interval(days => $10),
             CASE WHEN $6 = 'delivered' THEN now() - make_interval(days => $10) END,
             now() + interval '1 day')`,
    [
      id,
      params.webhookId,
      params.companyId,
      JSON.stringify(PAYLOAD),
      JSON.stringify(PREVIOUS),
      params.status,
      params.status === 'delivered' ? 200 : 500,
      RESPONSE_BODY,
      params.status === 'delivered' ? null : 'HTTP 500',
      params.days,
    ],
  )
  return id
}

async function deliveryRow(id: string): Promise<DeliveryRow> {
  const { rows } = await getPool().query<DeliveryRow>(
    `SELECT ${DELIVERY_COLUMNS} FROM public.webhook_deliveries WHERE id = $1`,
    [id],
  )
  return rows[0]!
}

/** The last write of the delivery itself: for a dead row, the time it died, which the dispatcher reads. */
async function updatedAt(id: string): Promise<string> {
  const { rows } = await getPool().query<{ updated_at: string }>(
    `SELECT updated_at::text AS updated_at FROM public.webhook_deliveries WHERE id = $1`,
    [id],
  )
  return rows[0]!.updated_at
}

async function removedAt(id: string): Promise<boolean> {
  const { rows } = await getPool().query<{ removed: boolean }>(
    `SELECT personal_details_removed_at IS NOT NULL AS removed FROM public.webhook_deliveries WHERE id = $1`,
    [id],
  )
  return rows[0]!.removed
}

/** A row as queued, with the status and outcome it reached. */
function asQueued(status: Status): DeliveryRow {
  return {
    status,
    payload: PAYLOAD,
    previous_attributes: PREVIOUS,
    response_status: status === 'delivered' ? 200 : 500,
    response_body: RESPONSE_BODY,
    response_headers: { 'content-type': 'application/json' },
    error: status === 'delivered' ? null : 'HTTP 500',
  }
}

/** The same row once its personal details are out: the outcome stays, the receiver's text goes. */
function asKept(status: Status): DeliveryRow {
  return { ...asQueued(status), payload: PAYLOAD_KEPT, previous_attributes: PREVIOUS_KEPT, response_body: null }
}

let companyId: string

beforeAll(async () => {
  ;({ companyId } = await seedCompany())
})

describe('remove_event_personal_details on webhook_deliveries (pg)', () => {
  it('takes personal details out of delivered and dead deliveries past 30 days and keeps their outcome', async () => {
    await drain()
    const webhookId = await insertWebhook(companyId)
    const delivered = await insertDelivery({ webhookId, companyId, status: 'delivered', days: 31 })
    const dead = await insertDelivery({ webhookId, companyId, status: 'dead', days: 400 })
    const recent = await insertDelivery({ webhookId, companyId, status: 'delivered', days: 29 })
    // Still retried by the dispatcher, which sends the payload.
    const retrying = await insertDelivery({ webhookId, companyId, status: 'failed', days: 40 })
    const diedAt = await updatedAt(dead)
    const deliveredAt = await updatedAt(delivered)

    await removeBatch()

    expect(await deliveryRow(delivered)).toEqual(asKept('delivered'))
    expect(await deliveryRow(dead)).toEqual(asKept('dead'))
    // The removal is not a write of the delivery: a dead row still says when it died.
    expect(await updatedAt(dead)).toBe(diedAt)
    expect(await updatedAt(delivered)).toBe(deliveredAt)
    expect(await deliveryRow(recent)).toEqual(asQueued('delivered'))
    expect(await deliveryRow(retrying)).toEqual(asQueued('failed'))
    expect(await removedAt(delivered)).toBe(true)
    expect(await removedAt(recent)).toBe(false)

    // Done is done: the next night finds nothing.
    expect(await removeBatch()).toBe(0)
  })

  it('takes them out of a delivery whose webhook was deleted, which nothing sends again', async () => {
    await drain()
    const webhookId = await insertWebhook(companyId)
    const dormant = await insertDelivery({ webhookId, companyId, status: 'failed', days: 40 })
    await getPool().query(`DELETE FROM public.webhooks WHERE id = $1`, [webhookId])

    expect(await removeBatch()).toBe(1)
    expect(await deliveryRow(dormant)).toEqual(asKept('failed'))
  })

  it('keeps them out when an attempt in flight at the removal ends afterwards', async () => {
    await drain()
    const webhookId = await insertWebhook(companyId)
    const inFlight = await insertDelivery({ webhookId, companyId, status: 'in_flight', days: 40 })
    await getPool().query(`DELETE FROM public.webhooks WHERE id = $1`, [webhookId])
    expect(await removeBatch()).toBe(1)

    // The dispatcher writes the outcome of the attempt, the receiver's text with it.
    await getPool().query(
      `UPDATE public.webhook_deliveries
          SET status = 'delivered', attempts = 2, response_status = 200, response_body = $2,
              payload = $3::jsonb, delivered_at = now(), error = NULL
        WHERE id = $1`,
      [inFlight, RESPONSE_BODY, JSON.stringify(PAYLOAD)],
    )

    expect(await deliveryRow(inFlight)).toEqual({ ...asKept('delivered'), error: null })
    expect(await removedAt(inFlight)).toBe(true)
  })

  it('does at most p_limit deliveries per call, oldest first', async () => {
    await drain()
    const webhookId = await insertWebhook(companyId)
    const oldest = await insertDelivery({ webhookId, companyId, status: 'delivered', days: 90 })
    const middle = await insertDelivery({ webhookId, companyId, status: 'dead', days: 60 })
    const newest = await insertDelivery({ webhookId, companyId, status: 'delivered', days: 45 })

    expect(await removeBatch(2)).toBe(2)
    expect(await removedAt(oldest)).toBe(true)
    expect(await removedAt(middle)).toBe(true)
    expect(await removedAt(newest)).toBe(false)
    expect(await removeBatch(2)).toBe(1)
    expect(await removedAt(newest)).toBe(true)
  })
})

describe('a delivered or dead delivery stays immutable (pg)', () => {
  it('allows one update, setting personal_details_removed_at, and writes what stays itself', async () => {
    const webhookId = await insertWebhook(companyId)
    const id = await insertDelivery({ webhookId, companyId, status: 'delivered', days: 1 })

    await expect(
      getPool().query(`UPDATE public.webhook_deliveries SET payload = '{"forged": true}' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' })
    // The marker cannot carry another change with it.
    await expect(
      getPool().query(
        `UPDATE public.webhook_deliveries SET personal_details_removed_at = now(), payload = '{"forged": true}' WHERE id = $1`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      getPool().query(
        `UPDATE public.webhook_deliveries SET personal_details_removed_at = now(), status = 'pending' WHERE id = $1`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23514' })
    expect(await deliveryRow(id)).toEqual(asQueued('delivered'))

    await getPool().query(`UPDATE public.webhook_deliveries SET personal_details_removed_at = now() WHERE id = $1`, [id])
    expect(await deliveryRow(id)).toEqual(asKept('delivered'))

    // Once set, nothing changes it, the marker included.
    await expect(
      getPool().query(`UPDATE public.webhook_deliveries SET personal_details_removed_at = now() WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      getPool().query(`UPDATE public.webhook_deliveries SET personal_details_removed_at = NULL WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      getPool().query(`UPDATE public.webhook_deliveries SET payload = $2::jsonb WHERE id = $1`, [id, JSON.stringify(PAYLOAD)]),
    ).rejects.toMatchObject({ code: '23514' })

    // Deleting is refused as before.
    await expect(getPool().query(`DELETE FROM public.webhook_deliveries WHERE id = $1`, [id])).rejects.toMatchObject({
      code: '23514',
    })
  })

  it('keeps a live delivery mutable, and the marker still comes alone there', async () => {
    const webhookId = await insertWebhook(companyId)
    const id = await insertDelivery({ webhookId, companyId, status: 'pending', days: 0 })

    await expect(
      getPool().query(
        `UPDATE public.webhook_deliveries SET personal_details_removed_at = now(), status = 'in_flight' WHERE id = $1`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23514' })

    const claimed = await getPool().query(`UPDATE public.webhook_deliveries SET status = 'in_flight' WHERE id = $1`, [id])
    expect(claimed.rowCount).toBe(1)
    expect((await deliveryRow(id)).payload).toEqual(PAYLOAD)
  })
})
