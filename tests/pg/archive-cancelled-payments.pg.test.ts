import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCashAccount, insertCompanyMember, seedCompany } from './fixtures'

type Payer = { companyId: string; userId: string; cashAccountId: string }

async function seedPayer(): Promise<Payer> {
  const ctx = await seedCompany()
  const cashAccountId = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1930', iban: 'SE4550000000058398257466', source: 'enable_banking' })
  await getPool().query(`INSERT INTO public.chart_of_accounts
    (user_id,company_id,account_number,account_name,account_class,account_type,normal_balance)
    VALUES ($1,$2,'1930','Bank',1,'asset','debit'), ($1,$2,'2393','Loan',2,'liability','credit')
    ON CONFLICT (company_id, account_number) DO NOTHING`, [ctx.userId, ctx.companyId])
  return { ...ctx, cashAccountId }
}

/** A draft payment entered by hand: the order with the fewest things behind it. */
async function createOrder(ctx: Payer): Promise<string> {
  const { rows } = await getPool().query(
    `SELECT public.create_manual_payment_order($1, $2, $3::jsonb, 100, '2026-12-15'::date, 'bank_account', NULL, NULL,
       '8327', '9634568514', 'Anna Andersson', 'Test payment', '2393', $4, $5) AS result`,
    [ctx.companyId, ctx.cashAccountId, JSON.stringify({ iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Account', currency: 'SEK', bank_name: 'SEB' }), randomUUID(), ctx.userId],
  )
  expect(rows[0].result).toMatchObject({ ok: true })
  return rows[0].result.order.id as string
}

async function fixture(cancelled = true) {
  const ctx = await seedPayer(), orderId = await createOrder(ctx)
  if (cancelled) await getPool().query("UPDATE public.payment_orders SET status='cancelled',cancelled_at=now() WHERE id=$1", [orderId])
  return { ...ctx, orderId }
}
async function archive(ctx: { companyId: string; userId: string; orderId: string }, ids = [ctx.orderId]) {
  return (await getPool().query('SELECT public.archive_cancelled_payment_orders($1,$2,$3) AS result', [ctx.companyId,ctx.userId,ids])).rows[0].result
}
describe('cancelled payment worklist archive', () => {
  it('retains the order and history, preserves the first actor/time and deduplicates replay', async () => {
    const ctx = await fixture()
    expect(await archive(ctx, [ctx.orderId,ctx.orderId])).toEqual({ ok: true, archived: [ctx.orderId] })
    const before = (await getPool().query('SELECT * FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0]
    expect(before.status).toBe('cancelled'); expect(before.archived_by).toBe(ctx.userId)
    expect(before.archived_at).toBeTruthy()
    expect(await archive(ctx)).toMatchObject({ ok: true })
    expect((await getPool().query('SELECT * FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0]).toEqual(before)
    expect((await getPool().query("SELECT count(*)::int AS n FROM public.payment_order_events WHERE payment_order_id=$1 AND detail->>'action'='archived_cancelled_order'", [ctx.orderId])).rows[0].n).toBe(1)
    expect((await getPool().query('SELECT id FROM public.payment_orders WHERE company_id=$1 AND archived_at IS NULL', [ctx.companyId])).rows).toEqual([])
  })
  it('atomically rejects active, foreign and missing orders', async () => {
    const ctx = await fixture(), foreign = await fixture()
    const active = await createOrder(ctx)
    expect(await archive(ctx,[ctx.orderId,active])).toMatchObject({ ok: false, code: 'wrong_status' })
    for (const other of [foreign.orderId, randomUUID()]) expect(await archive(ctx,[ctx.orderId,other])).toMatchObject({ ok: false, code: 'not_found' })
    expect((await getPool().query('SELECT archived_at FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0].archived_at).toBeNull()
    await expect(getPool().query('UPDATE public.payment_orders SET archived_at=now(),archived_by=$2 WHERE id=$1',[active,ctx.userId])).rejects.toThrow()
  })
  it('rejects readers, nonmembers and browser RPC execution', async () => {
    const ctx = await fixture(), viewer = await insertAuthUser(), outsider = await insertAuthUser()
    await insertCompanyMember({ companyId: ctx.companyId, userId: viewer, role: 'viewer' })
    for (const userId of [viewer,outsider]) expect(await archive({ ...ctx,userId })).toMatchObject({ ok: false, code: 'forbidden' })
    await expect(withUserContext(ctx.userId, client => client.query('SELECT public.archive_cancelled_payment_orders($1,$2,$3)',[ctx.companyId,ctx.userId,[ctx.orderId]]))).rejects.toThrow(/permission denied/)
  })
})
