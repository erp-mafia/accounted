import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember } from './fixtures'
import { seedNorthmillTransfer as fixture, createNorthmillOrder as create } from './northmill-fixtures'

async function claim(ctx: { companyId: string; userId: string }, orderId: string, provider = 'northmill') {
  return (await getPool().query('SELECT public.claim_payment_orders_for_signing($1,$2,$3,$4) AS result',
    [ctx.companyId, [orderId], provider, ctx.userId])).rows[0].result
}

describe('durable Northmill transfer orders', () => {
  it('creates a shared draft for savings to business with both frozen mappings and audit', async () => {
    const ctx = await fixture(), result = await create(ctx)
    expect(result).toMatchObject({ ok: true, replayed: false, order: { purpose: 'account_transfer', provider: 'northmill',
      status: 'draft', payee_type: 'own_account', amount: 10, supplier_invoice_id: null, transfer_snapshot: ctx.plan } })
    const events = await getPool().query('SELECT event_type,to_status,actor_user_id,detail FROM public.payment_order_events WHERE payment_order_id=$1', [result.order.id])
    expect(events.rows).toEqual([{ event_type: 'created', to_status: 'draft', actor_user_id: ctx.userId,
      detail: { review_digest: ctx.plan.digest, kind: 'internal' } }])
  })
  it('keeps own accounts at another bank internal while using domestic bank routing', async () => {
    const ctx = await fixture()
    await getPool().query("UPDATE public.cash_accounts SET bank_name='Another bank' WHERE id=$1", [ctx.to])
    const row = (await getPool().query('SELECT updated_at::text AS revision FROM public.cash_accounts WHERE id=$1', [ctx.to])).rows[0]
    ctx.plan.to = { ...ctx.plan.to!, bank_name: 'Another bank', updated_at: row.revision }
    const result = await create(ctx)
    expect(result).toMatchObject({ ok: true, order: { payee_type: 'bank_account', payee_clearing: '9751', payee_account: '1234567', transfer_snapshot: { kind: 'internal' } } })
  })
  it('saves an external recipient without inventing a destination cash account', async () => {
    const ctx = await fixture('external'), result = await create(ctx)
    expect(result).toMatchObject({ ok: true, order: { payee_type: 'bank_account', payee_name: 'External recipient', transfer_snapshot: { to: null, kind: 'external' } } })
  })
  it('serializes concurrent replays and refuses changed payloads or duplicate new keys', async () => {
    const ctx = await fixture(), key = randomUUID()
    const results = await Promise.all([create(ctx, key), create(ctx, key)])
    expect(results.map(r => r.ok)).toEqual([true, true])
    expect(results[0].order.id).toBe(results[1].order.id)
    expect(results.map(r => r.replayed).sort()).toEqual([false, true])
    expect(await create(ctx)).toMatchObject({ ok: false, code: 'already_in_payment', order_id: results[0].order.id })
    expect(await create({ ...ctx, plan: { ...ctx.plan, amount_ore: 2000 } }, key)).toMatchObject({ ok: false, code: 'idempotency_mismatch' })
  })
  it('refuses changed mapping revisions, inactive chart mappings, and foreign accounts', async () => {
    const changed = await fixture()
    changed.plan.to!.updated_at = '2020-01-01T00:00:00Z'
    expect(await create(changed)).toMatchObject({ ok: false, code: 'mapping_changed' })
    const inactive = await fixture()
    await getPool().query("UPDATE public.chart_of_accounts SET is_active=false WHERE company_id=$1 AND account_number='1930'", [inactive.companyId])
    expect(await create(inactive)).toMatchObject({ ok: false, code: 'mapping_required' })
    const foreign = await fixture(), other = await fixture()
    foreign.plan.to = other.plan.to
    expect(await create(foreign)).toMatchObject({ ok: false, code: 'account_not_found' })
  })
  it('refuses viewer actors, sandbox companies and direct authenticated calls', async () => {
    const ctx = await fixture(), viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: ctx.companyId, userId: viewer, role: 'viewer' })
    await expect(create({ ...ctx, userId: viewer })).rejects.toMatchObject({ code: '42501' })
    await getPool().query('INSERT INTO public.company_settings(company_id,user_id,is_sandbox) VALUES ($1,$2,true) ON CONFLICT(company_id) DO UPDATE SET is_sandbox=true', [ctx.companyId, ctx.userId])
    expect(await create(ctx)).toMatchObject({ ok: false, code: 'sandbox' })
    await expect(withUserContext(ctx.userId, client => client.query('SELECT public.create_northmill_transfer_order($1,$2,$3,$4)',
      [ctx.companyId, ctx.userId, JSON.stringify(ctx.plan), randomUUID()]))).rejects.toMatchObject({ code: '42501' })
  })
  it('holds a payment made at the bank, never as something to approve or sign here', async () => {
    const ctx = await fixture()
    const insert = (purpose: string, status: string, payeeSource: string, payeeType = 'own_account') => getPool().query(`INSERT INTO public.payment_orders
      (company_id,user_id,purpose,status,amount,requested_execution_date,cash_account_id,debtor_snapshot,payee_type,payee_bankgiro,payee_name,payee_source,reference_type,reference,idempotency_key,provider,provider_payment_id)
      VALUES ($1,$2,$3,$4,10,current_date,$5,'{}',$6,'50501055','Payee',$7,'message','Test',$8,'northmill',$8) RETURNING id`,
    [ctx.companyId, ctx.userId, purpose, status, ctx.to, payeeType, payeeSource, randomUUID()])
    expect((await insert('bank_payment', 'accepted', 'bank')).rows).toHaveLength(1)
    expect((await insert('bank_payment', 'submitted', 'bank', 'bankgiro')).rows).toHaveLength(1)
    await expect(insert('bank_payment', 'approved', 'bank')).rejects.toMatchObject({ code: '23514' })
    await expect(insert('bank_payment', 'accepted', 'supplier')).rejects.toMatchObject({ code: '23514' })
    await expect(insert('account_transfer', 'accepted', 'bank')).rejects.toMatchObject({ code: '23514' })
  })
  it('freezes the full review even in draft and refuses inconsistent instruction columns', async () => {
    const ctx = await fixture(), { order } = await create(ctx)
    await expect(getPool().query("UPDATE public.payment_orders SET transfer_snapshot=jsonb_set(transfer_snapshot,'{message}','\"changed\"') WHERE id=$1", [order.id])).rejects.toMatchObject({ code: '23514' })
    await expect(getPool().query('UPDATE public.payment_orders SET amount=11 WHERE id=$1', [order.id])).rejects.toMatchObject({ code: '23514' })
    await expect(getPool().query("UPDATE public.payment_orders SET payee_name='Another recipient' WHERE id=$1", [order.id])).rejects.toMatchObject({ code: '23514' })
    const external = await fixture('external'), saved = await create(external)
    await expect(getPool().query("UPDATE public.payment_orders SET payee_account='7654321' WHERE id=$1", [saved.order.id])).rejects.toMatchObject({ code: '23514' })
  })
  it('rechecks mappings inside approval and claim even if the application check raced', async () => {
    const ctx = await fixture(), { order } = await create(ctx)
    await getPool().query("UPDATE public.cash_accounts SET name='Changed after review' WHERE id=$1", [ctx.to])
    await expect(getPool().query("UPDATE public.payment_orders SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1", [order.id, ctx.userId])).rejects.toMatchObject({ code: '23514' })
    const next = await fixture(), saved = await create(next)
    await getPool().query("UPDATE public.payment_orders SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1", [saved.order.id, next.userId])
    await getPool().query("UPDATE public.chart_of_accounts SET is_active=false WHERE company_id=$1 AND account_number='1930'", [next.companyId])
    await expect(claim(next, saved.order.id)).rejects.toMatchObject({ code: '23514' })
    expect((await getPool().query('SELECT status FROM public.payment_orders WHERE id=$1', [saved.order.id])).rows[0].status).toBe('approved')
    expect((await getPool().query('SELECT count(*)::int AS n FROM public.payment_order_batches WHERE company_id=$1', [next.companyId])).rows[0].n).toBe(0)
  })
  it('claims Northmill orders through the existing lifecycle and refuses another provider', async () => {
    const ctx = await fixture(), { order } = await create(ctx)
    await getPool().query("UPDATE public.payment_orders SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1", [order.id, ctx.userId])
    expect(await claim(ctx, order.id, 'open_payments')).toMatchObject({ ok: false, code: 'provider_mismatch' })
    const result = await claim(ctx, order.id)
    expect(result).toMatchObject({ ok: true, batch: { provider: 'northmill', status: 'created' }, orders: [{ status: 'submitted', provider: 'northmill' }] })
  })
})
