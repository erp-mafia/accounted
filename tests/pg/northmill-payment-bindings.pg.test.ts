import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedNorthmillTransfer, createNorthmillOrder } from './northmill-fixtures'
import { insertAuthUser, insertCompanyMember, insertTransaction, insertPostedBankJournalEntry } from './fixtures'

async function approved() {
  const ctx = await seedNorthmillTransfer(), result = await createNorthmillOrder(ctx)
  const orderId = result.order.id as string
  await getPool().query("UPDATE public.payment_orders SET status='approved',approved_at=now(),approved_by=$2 WHERE id=$1", [orderId, ctx.userId])
  return { ...ctx, orderId }
}
async function bind(ctx: { companyId: string; userId: string; orderId: string }, sessionId = randomUUID(), digest = 'a'.repeat(64)) {
  return (await getPool().query("SELECT public.bind_northmill_payment_session($1,$2,$3,$4,now()+interval '10 minutes',$5) AS result",
    [ctx.companyId, ctx.userId, ctx.orderId, sessionId, digest])).rows[0].result
}
async function paidPair() {
  const ctx = await approved()
  await getPool().query("SELECT public.claim_payment_orders_for_signing($1,$2,'northmill',$3)", [ctx.companyId, [ctx.orderId], ctx.userId])
  await getPool().query("UPDATE public.payment_orders SET provider_payment_id=id::text,provider_payment_product='northmill-native',status='accepted',signed_at=now() WHERE id=$1", [ctx.orderId])
  const debit = await insertTransaction({ companyId: ctx.companyId, userId: ctx.userId, cashAccountId: ctx.from, amount: -10, date: ctx.plan.execution_date })
  const credit = await insertTransaction({ companyId: ctx.companyId, userId: ctx.userId, cashAccountId: ctx.to, amount: 10, date: ctx.plan.execution_date })
  await getPool().query("UPDATE public.transactions SET import_source='csv_northmill' WHERE id=ANY($1)", [[debit, credit]])
  const journal = await insertPostedBankJournalEntry({ companyId: ctx.companyId, userId: ctx.userId, fiscalPeriodId: ctx.fiscalPeriodId,
    entryDate: ctx.plan.execution_date, transactionId: debit, lines: [
      { accountNumber: ctx.plan.from.ledger_account, debitAmount: 0, creditAmount: 10 },
      { accountNumber: ctx.plan.to!.ledger_account, debitAmount: 10, creditAmount: 0 },
    ] })
  await getPool().query('UPDATE public.transactions SET journal_entry_id=$2 WHERE id=ANY($1)', [[debit, credit], journal])
  return { ...ctx, debit, credit, journal }
}
async function settle(ctx: Awaited<ReturnType<typeof paidPair>>, credit = ctx.credit) {
  return (await getPool().query('SELECT public.settle_northmill_transfer($1,$2,$3,$4,$5) AS result',
    [ctx.companyId, ctx.userId, ctx.orderId, ctx.debit, credit])).rows[0].result
}

describe('private Northmill browser bindings', () => {
  it('binds only a writer and a same-company native order, preserving an active session', async () => {
    const ctx = await approved(), session = randomUUID()
    expect(await bind(ctx, session)).toBe(true)
    expect(await bind(ctx, session)).toBe(true)
    expect(await bind(ctx, randomUUID())).toBe(false)
    expect(await bind(ctx, session, 'b'.repeat(64))).toBe(false)
    const foreign = await approved()
    expect(await bind({ ...ctx, companyId: foreign.companyId, userId: foreign.userId })).toBe(false)
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: ctx.companyId, userId: viewer, role: 'viewer' })
    await expect(bind({ ...ctx, userId: viewer })).rejects.toMatchObject({ code: '42501' })
  })
  it('recovers a lost create handle only after the same owned session verified the native instruction', async () => {
    const ctx = await approved(), session = randomUUID(), digest = 'a'.repeat(64)
    expect(await bind(ctx, session)).toBe(true)
    await getPool().query("SELECT public.claim_payment_orders_for_signing($1,$2,'northmill',$3)", [ctx.companyId, [ctx.orderId], ctx.userId])
    await getPool().query("UPDATE public.payment_orders SET outcome_unknown_at=now() WHERE id=$1", [ctx.orderId])
    const recover = async (sessionId = session) => (await getPool().query('SELECT public.recover_northmill_payment_handle($1,$2,$3,$4,$5) AS result',
      [ctx.companyId, ctx.userId, ctx.orderId, sessionId, digest])).rows[0].result
    expect(await recover()).toBe(false)
    await getPool().query('UPDATE public.payment_order_native_bindings SET bound_digest=$2,native_account_id=$3 WHERE payment_order_id=$1', [ctx.orderId, digest, 'verified-source'])
    expect(await recover(randomUUID())).toBe(false)
    expect(await recover()).toBe(true)
    expect(await recover()).toBe(false)
    expect((await getPool().query('SELECT provider_payment_id,provider_payment_product,outcome_unknown_at,status FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0])
      .toEqual({ provider_payment_id: ctx.orderId, provider_payment_product: 'northmill-native', outcome_unknown_at: null, status: 'submitted' })
    await expect(withUserContext(ctx.userId, c => c.query('SELECT public.recover_northmill_payment_handle($1,$2,$3,$4,$5)',
      [ctx.companyId, ctx.userId, ctx.orderId, session, digest]))).rejects.toMatchObject({ code: '42501' })
  })
  it('keeps digests and sessions private and refuses direct authenticated execution', async () => {
    const ctx = await approved(); await bind(ctx)
    await expect(withUserContext(ctx.userId, c => c.query('SELECT * FROM public.payment_order_native_bindings'))).rejects.toMatchObject({ code: '42501' })
    await expect(withUserContext(ctx.userId, c => c.query("SELECT public.bind_northmill_payment_session($1,$2,$3,$4,now()+interval '10 minutes',$5)",
      [ctx.companyId, ctx.userId, ctx.orderId, randomUUID(), 'a'.repeat(64)]))).rejects.toMatchObject({ code: '42501' })
  })
  it('allows a new session after expiry without changing the order instruction', async () => {
    const ctx = await approved(); expect(await bind(ctx)).toBe(true)
    await getPool().query("UPDATE public.payment_order_native_bindings SET expires_at=now()-interval '1 second' WHERE payment_order_id=$1", [ctx.orderId])
    expect(await bind(ctx)).toBe(true)
    expect((await getPool().query('SELECT transfer_snapshot FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0].transfer_snapshot).toEqual(ctx.plan)
  })
})
describe('two bank legs settle a native own-account transfer', () => {
  it('links both legs of a posted transfer without creating or changing any voucher, and replays once', async () => {
    const ctx = await paidPair()
    const before = (await getPool().query('SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id=$1', [ctx.companyId])).rows[0].n
    expect(await settle(ctx)).toEqual({ ok: true })
    expect(await settle(ctx)).toEqual({ ok: true })
    const order = (await getPool().query('SELECT status,matched_transaction_id,matched_credit_transaction_id,matched_at FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0]
    expect(order).toMatchObject({ status: 'executed', matched_transaction_id: ctx.debit, matched_credit_transaction_id: ctx.credit })
    expect(order.matched_at).toBeTruthy()
    expect((await getPool().query('SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id=$1', [ctx.companyId])).rows[0].n).toBe(before)
    expect((await getPool().query("SELECT count(*)::int AS n FROM public.payment_order_events WHERE payment_order_id=$1 AND event_type='matched'", [ctx.orderId])).rows[0].n).toBe(1)
  })
  it('refuses another company, another account, one bank leg, and a row before the execution date', async () => {
    const ctx = await paidPair(), foreign = await paidPair()
    expect(await settle(ctx, foreign.credit)).toMatchObject({ ok: false, code: 'not_found' })
    expect(await settle(ctx, ctx.debit)).toMatchObject({ ok: false, code: 'not_settleable' })
    await getPool().query("UPDATE public.transactions SET date=date-1 WHERE id=$1", [ctx.credit])
    expect(await settle(ctx)).toMatchObject({ ok: false, code: 'bank_legs_differ' })
  })
  it('clears both evidence links when a bank date or source changes after settlement', async () => {
    const ctx = await paidPair()
    expect(await settle(ctx)).toEqual({ ok: true })
    await getPool().query("UPDATE public.transactions SET date=date-1 WHERE id=$1", [ctx.credit])
    expect((await getPool().query('SELECT matched_transaction_id,matched_credit_transaction_id FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0])
      .toEqual({ matched_transaction_id: null, matched_credit_transaction_id: null })
    expect(await settle(ctx)).toMatchObject({ ok: false, code: 'bank_legs_differ' })
  })
  it('requires both booked legs and clears the match when a bank link is undone', async () => {
    const ctx = await paidPair()
    await getPool().query('UPDATE public.transactions SET journal_entry_id=NULL WHERE id=$1', [ctx.credit])
    expect(await settle(ctx)).toMatchObject({ ok: false, code: 'bank_legs_differ' })
    await getPool().query('UPDATE public.transactions SET journal_entry_id=$2 WHERE id=$1', [ctx.credit, ctx.journal])
    expect(await settle(ctx)).toEqual({ ok: true })
    await getPool().query('UPDATE public.transactions SET journal_entry_id=NULL WHERE id=$1', [ctx.credit])
    expect((await getPool().query('SELECT status,matched_transaction_id,matched_credit_transaction_id,matched_at FROM public.payment_orders WHERE id=$1', [ctx.orderId])).rows[0])
      .toEqual({ status: 'executed', matched_transaction_id: null, matched_credit_transaction_id: null, matched_at: null })
  })
})

describe('native supplier invoice sources', () => {
  it('creates a Northmill-bound invoice draft from the business account and rechecks its source at approval', async () => {
    const ctx = await seedNorthmillTransfer(), supplier = randomUUID(), invoice = randomUUID()
    await getPool().query("INSERT INTO public.suppliers(id,user_id,company_id,name,bankgiro) VALUES($1,$2,$3,'Fixture supplier','50501055')", [supplier, ctx.userId, ctx.companyId])
    await getPool().query(`INSERT INTO public.supplier_invoices(id,user_id,company_id,supplier_id,arrival_number,supplier_invoice_number,invoice_date,due_date,subtotal,vat_amount,total,remaining_amount,status,currency)
      VALUES($1,$2,$3,$4,1,'NATIVE-1',$5,$5,10,0,10,10,'approved','SEK')`, [invoice, ctx.userId, ctx.companyId, supplier, ctx.plan.execution_date])
    const payload = { supplier_invoice_id: invoice, amount: 10, currency: 'SEK', requested_execution_date: ctx.plan.execution_date,
      cash_account_id: ctx.to, debtor_snapshot: { iban: '', bic: '', name: ctx.plan.to!.name, currency: 'SEK', bank_name: 'Northmill', northmill: ctx.plan.to },
      payee_type: 'bankgiro', payee_bankgiro: '50501055', payee_name: 'Fixture supplier', payee_source: 'supplier', reference_type: 'message', reference: 'NATIVE-1', idempotency_key: randomUUID() }
    const result = (await getPool().query('SELECT public.create_payment_orders($1,$2::jsonb,$3) AS result', [ctx.companyId, JSON.stringify([payload]), ctx.userId])).rows[0].result
    expect(result).toMatchObject({ ok: true, orders: [{ provider: 'northmill', status: 'draft' }] })
    await getPool().query("UPDATE public.cash_accounts SET name='Changed after preparation' WHERE id=$1", [ctx.to])
    await expect(getPool().query("UPDATE public.payment_orders SET status='approved',approved_at=now(),approved_by=$2 WHERE id=$1", [result.orders[0].id, ctx.userId])).rejects.toMatchObject({ code: '23514' })
  })
})
