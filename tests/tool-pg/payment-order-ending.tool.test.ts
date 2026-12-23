/**
 * gnubok_get_payment_order and gnubok_list_payment_orders over a real
 * PostgREST and Postgres: who cancelled a payment and how its latest BankID
 * ended unsigned, read from the order's history
 * (lib/payments/orders/order-ending.ts). The mocked tests vouch for how the
 * events are read; this one for the reads themselves (an or-filter over two
 * columns, an is-null, the columns named) and for the answer an agent gets.
 *
 * The first history is the one a real payment had: a BankID that ended
 * unsigned without a reason from the bank, the same order signed anew in a new
 * signing, and cancelled in Accounted while that BankID waited. The bank
 * answers CANC to such a cancel, the code it also gives a payment it closed.
 * The others each need an event the or-filter reads by its other column, or
 * by a name of its own.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const getOrder = tools.find((t) => t.name === 'gnubok_get_payment_order')!
const listOrders = tools.find((t) => t.name === 'gnubok_list_payment_orders')!

const DEBTOR = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }

type Ctx = { companyId: string; userId: string; cashAccountId: string }

async function payer(): Promise<Ctx> {
  const s = await seedCompany()
  const cashAccountId = await insertCashAccount({ companyId: s.companyId, ledgerAccount: '1930', iban: DEBTOR.iban, source: 'enable_banking' })
  await getPool().query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, n, 'Konto ' || n, c, t, b FROM (VALUES ('1930', 1, 'asset', 'debit'), ('2393', 2, 'liability', 'credit')) AS a(n, c, t, b)`,
    [s.userId, s.companyId],
  )
  return { companyId: s.companyId, userId: s.userId, cashAccountId }
}

/** A manual payment draft, made the way the app makes one. */
async function draft(ctx: Ctx): Promise<string> {
  const { rows } = await getPool().query<{ result: { ok: boolean; order?: { id: string } } }>(
    `SELECT public.create_manual_payment_order(
       $1, $2, $3::jsonb, 814, '2026-12-30'::date, 'bank_account', NULL, NULL, '8327', '9634568514', 'Anna Andersson',
       'Återbetalning lån', '2393', $4, $5) AS result`,
    [ctx.companyId, ctx.cashAccountId, JSON.stringify(DEBTOR), randomUUID(), ctx.userId],
  )
  expect(rows[0]!.result.ok).toBe(true)
  return rows[0]!.result.order!.id
}

async function signing(ctx: Ctx): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.payment_order_batches (id, company_id, user_id, provider, signing_target, status, order_count, total_amount, currency)
     VALUES ($1, $2, $3, 'open_payments', 'payment', 'failed', 1, 814, 'SEK')`,
    [id, ctx.companyId, ctx.userId],
  )
  return id
}

type Event = { order?: string; batch?: string; type: string; to?: string; detail?: Record<string, unknown>; at: string }

async function history(ctx: Ctx, events: Event[]): Promise<void> {
  for (const e of events) {
    await getPool().query(
      `INSERT INTO public.payment_order_events (company_id, payment_order_id, batch_id, event_type, to_status, actor_user_id, detail, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [ctx.companyId, e.order ?? null, e.batch ?? null, e.type, e.to ?? null, ctx.userId, JSON.stringify(e.detail ?? {}), e.at],
    )
  }
}

async function moveTo(orderId: string, status: 'approved' | 'cancelled', userId: string): Promise<void> {
  await getPool().query(
    status === 'approved'
      ? `UPDATE public.payment_orders SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1`
      : `UPDATE public.payment_orders SET status = 'cancelled', cancelled_by = $2, cancelled_at = now() WHERE id = $1`,
    [orderId, userId],
  )
}

const at = (hms: string) => `2026-12-20T${hms}+00:00`

let ctx: Ctx
let cancelledHere: string
let backToSign: string
let closedAtBank: string
let closedOnceSigned: string
let signedAgain: string
let startRefused: string

beforeAll(async () => {
  ctx = await payer()
  cancelledHere = await draft(ctx)
  backToSign = await draft(ctx)
  closedAtBank = await draft(ctx)
  closedOnceSigned = await draft(ctx)
  signedAgain = await draft(ctx)
  startRefused = await draft(ctx)
  const [first, second, other] = [await signing(ctx), await signing(ctx), await signing(ctx)]

  await moveTo(cancelledHere, 'approved', ctx.userId)
  await moveTo(cancelledHere, 'cancelled', ctx.userId)
  await history(ctx, [
    { order: cancelledHere, batch: first, type: 'submitted', to: 'submitted', at: at('13:47:10') },
    { batch: first, type: 'signing_started', detail: { method: 'same_device' }, at: at('13:47:13') },
    { batch: first, type: 'error', detail: { code: 'SCA_FAILED', stage: 'signing' }, at: at('13:50:15') },
    { order: cancelledHere, batch: first, type: 'released', to: 'approved', detail: { reason: 'SCA_FAILED' }, at: at('13:50:16') },
    { order: cancelledHere, batch: second, type: 'submitted', to: 'submitted', at: at('14:54:50') },
    { batch: second, type: 'signing_started', detail: { method: 'same_device' }, at: at('14:55:08') },
    { order: cancelledHere, type: 'cancel_requested', at: at('14:56:36') },
    { order: cancelledHere, type: 'cancelled', to: 'cancelled', detail: { provider_payment_id: 'p-2' }, at: at('14:56:42') },
  ])

  await moveTo(backToSign, 'approved', ctx.userId)
  await history(ctx, [
    { order: backToSign, batch: other, type: 'submitted', to: 'submitted', at: at('13:04:00') },
    { batch: other, type: 'signing_started', detail: { method: 'qr' }, at: at('13:04:01') },
    { batch: other, type: 'error', detail: { code: 'SIGNING_SESSION_EXPIRED', stage: 'signing' }, at: at('13:04:31') },
    { order: backToSign, batch: other, type: 'released', to: 'approved', detail: { reason: 'SIGNING_SESSION_EXPIRED' }, at: at('13:04:32') },
  ])

  for (const order of [closedAtBank, closedOnceSigned, signedAgain, startRefused]) await moveTo(order, 'approved', ctx.userId)
  for (const order of [closedAtBank, closedOnceSigned, signedAgain]) await moveTo(order, 'cancelled', ctx.userId)
  const [third, fourth, fifth, sixth, seventh] = [await signing(ctx), await signing(ctx), await signing(ctx), await signing(ctx), await signing(ctx)]
  await history(ctx, [
    // Nobody asked: the bank closed it, or someone did in the online bank.
    { order: closedAtBank, batch: third, type: 'submitted', to: 'submitted', at: at('15:00:00') },
    { order: closedAtBank, type: 'status_changed', to: 'cancelled', at: at('15:20:00') },
    // A cancel the bank did not carry out: the payment was signed after it, and closed later.
    { order: closedOnceSigned, batch: fourth, type: 'submitted', to: 'submitted', at: at('15:00:00') },
    { batch: fourth, type: 'signing_started', detail: { method: 'qr' }, at: at('15:00:01') },
    { order: closedOnceSigned, type: 'cancel_requested', at: at('15:01:00') },
    { order: closedOnceSigned, type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled' }, at: at('15:01:02') },
    { order: closedOnceSigned, type: 'status_changed', to: 'accepted', at: at('15:02:00') },
    { order: closedOnceSigned, type: 'status_changed', to: 'cancelled', at: at('18:00:00') },
    // A cancel the bank carried out only after the same payment was put in a new signing.
    { order: signedAgain, batch: fifth, type: 'submitted', to: 'submitted', at: at('15:00:00') },
    { order: signedAgain, type: 'cancel_requested', at: at('15:01:00') },
    { order: signedAgain, batch: sixth, type: 'rebatched', at: at('15:05:00') },
    { order: signedAgain, type: 'status_changed', to: 'cancelled', at: at('15:20:00') },
    // BankID the bank refused for good to start: the code is on the order it was let go from, not on the signing.
    { order: startRefused, batch: seventh, type: 'submitted', to: 'submitted', at: at('15:00:00') },
    { order: startRefused, batch: seventh, type: 'released', to: 'approved', detail: { reason: 'PSU_RIGHTS_MISSING' }, at: at('15:00:03') },
  ])
})

describe('who cancelled a payment, and how its latest BankID ended (real PostgREST)', () => {
  it('names a person for a cancel made in Accounted, and no BankID failure from an earlier signing', async () => {
    const order = (await getOrder.execute({ payment_order_id: cancelledHere }, ctx.companyId, ctx.userId, supabase as never)) as Record<string, unknown>

    expect(order).toMatchObject({ payment_order_id: cancelledHere, status: 'cancelled', cancelled_by: 'person', last_signing_failure: null })
  })

  it('gives the bank code and the time of a BankID that ended unsigned on an order back to approved', async () => {
    const order = (await getOrder.execute({ payment_order_id: backToSign }, ctx.companyId, ctx.userId, supabase as never)) as Record<string, unknown>
    const failure = order.last_signing_failure as { code: string; at: string }

    expect(order).toMatchObject({ status: 'approved', cancelled_by: null })
    expect(failure.code).toBe('SIGNING_SESSION_EXPIRED')
    expect(Date.parse(failure.at)).toBe(Date.parse(at('13:04:31')))
  })

  it('answers the same in the list', async () => {
    const result = (await listOrders.execute({ status: 'all' }, ctx.companyId, ctx.userId, supabase as never)) as {
      payment_orders: Array<Record<string, unknown>>
    }
    const byId = new Map(result.payment_orders.map((o) => [o.payment_order_id, o]))

    expect(byId.get(cancelledHere)).toMatchObject({ cancelled_by: 'person', last_signing_failure: null })
    expect(byId.get(backToSign)).toMatchObject({ cancelled_by: null, last_signing_failure: { code: 'SIGNING_SESSION_EXPIRED' } })
    expect(byId.get(closedAtBank)).toMatchObject({ cancelled_by: 'at_bank', last_signing_failure: null })
    expect(byId.get(closedOnceSigned)).toMatchObject({ cancelled_by: 'at_bank', last_signing_failure: null })
    expect(byId.get(signedAgain)).toMatchObject({ cancelled_by: 'person', last_signing_failure: null })
    expect(byId.get(startRefused)).toMatchObject({ cancelled_by: null, last_signing_failure: { code: 'PSU_RIGHTS_MISSING' } })
  })
})
