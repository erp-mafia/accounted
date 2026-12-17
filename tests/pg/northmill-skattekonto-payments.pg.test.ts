import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertCashAccount, seedCompany } from './fixtures'

// 20261214100000_northmill_skattekonto_payments: a skattekonto order whose
// debtor snapshot names a Northmill source is bound to the Northmill provider
// on insert and on the same-day addition that re-addresses an unbound draft
// (a bound one refuses another bank: provider is written once), and its frozen
// source is checked at approval like a supplier payment's.
// 20261214110000_northmill_manual_payments: the same for a manual payment.

const OCR = '1655446688087'
const SEB = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }

async function seed() {
  const ctx = await seedCompany()
  await getPool().query(`INSERT INTO public.chart_of_accounts
    (user_id,company_id,account_number,account_name,account_class,account_type,normal_balance)
    VALUES ($1,$2,'1930','Northmill',1,'asset','debit'), ($1,$2,'1931','SEB',1,'asset','debit')`, [ctx.userId, ctx.companyId])
  const northmillAccount = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1930' })
  const sebAccount = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1931', iban: SEB.iban, source: 'enable_banking' })
  await getPool().query(`UPDATE public.cash_accounts SET bank_name='Northmill Bank', name='Företagskonto',
    clearing_number='9751', account_number='1234567' WHERE id=$1`, [northmillAccount])
  return { ...ctx, northmillAccount, sebAccount }
}

async function northmillDebtor(accountId: string) {
  const { rows } = await getPool().query('SELECT *,updated_at::text AS revision FROM public.cash_accounts WHERE id=$1', [accountId])
  const row = rows[0]
  const source = { cash_account_id: accountId, updated_at: row.revision, ledger_account: row.ledger_account, name: row.name,
    bank_name: row.bank_name, iban: null, clearing: row.clearing_number, account: row.account_number, native_ocr: null }
  return { iban: '', bban: null, bic: '', name: row.name, currency: 'SEK', bank_name: row.bank_name, psu_type: 'business', northmill: source }
}

async function createTaxOrder(ctx: { companyId: string; userId: string }, accountId: string, debtor: unknown, date = '2026-11-11') {
  const { rows } = await getPool().query(
    'SELECT public.create_skattekonto_payment_order($1, $2, $3::jsonb, $4, $5::date, $6, $7, $8) AS result',
    [ctx.companyId, accountId, JSON.stringify(debtor), 1000, date, OCR, randomUUID(), ctx.userId],
  )
  return rows[0].result as { ok: boolean; code?: string; order?: { id: string } }
}

async function providerOf(orderId: string) {
  return (await getPool().query('SELECT provider FROM public.payment_orders WHERE id=$1', [orderId])).rows[0].provider as string | null
}

describe('Northmill skattekonto payments', () => {
  it('binds an order from a Northmill account to Northmill, and one from another bank to none', async () => {
    const ctx = await seed()
    const native = await createTaxOrder(ctx, ctx.northmillAccount, await northmillDebtor(ctx.northmillAccount))
    expect(native.ok).toBe(true)
    expect(await providerOf(native.order!.id)).toBe('northmill')

    const other = await createTaxOrder(ctx, ctx.sebAccount, SEB, '2026-11-12')
    expect(other.ok).toBe(true)
    expect(await providerOf(other.order!.id)).toBeNull()
  })

  it('binds an unbound draft on a same-day addition from Northmill, and keeps a bound one bound', async () => {
    const ctx = await seed()
    const first = await createTaxOrder(ctx, ctx.sebAccount, SEB)
    expect(await providerOf(first.order!.id)).toBeNull()

    const added = await createTaxOrder(ctx, ctx.northmillAccount, await northmillDebtor(ctx.northmillAccount))
    expect(added.order!.id).toBe(first.order!.id)
    expect(await providerOf(first.order!.id)).toBe('northmill')

    // provider is written once: the bound draft refuses another bank's account and keeps its own.
    await expect(createTaxOrder(ctx, ctx.sebAccount, SEB)).rejects.toThrow(/bound to Northmill/)
    expect(await providerOf(first.order!.id)).toBe('northmill')
    // Another day is a payment of its own.
    const otherDay = await createTaxOrder(ctx, ctx.sebAccount, SEB, '2026-11-13')
    expect(otherDay.order!.id).not.toBe(first.order!.id)
    expect(await providerOf(otherDay.order!.id)).toBeNull()
  })

  it('refuses a snapshot that does not match the Northmill account, and an approval after the account changed', async () => {
    const ctx = await seed()
    const stale = await northmillDebtor(ctx.northmillAccount)
    await expect(createTaxOrder(ctx, ctx.northmillAccount, { ...stale, northmill: { ...stale.northmill, ledger_account: '1931' } }))
      .rejects.toThrow(/Northmill debtor mapping changed/)

    const created = await createTaxOrder(ctx, ctx.northmillAccount, stale)
    await getPool().query("UPDATE public.cash_accounts SET name='Bytt namn', updated_at=now()+interval '1 second' WHERE id=$1", [ctx.northmillAccount])
    await expect(getPool().query("UPDATE public.payment_orders SET status='approved', approved_at=now(), approved_by=$2 WHERE id=$1",
      [created.order!.id, ctx.userId])).rejects.toThrow(/Northmill debtor mapping changed/)
  })
})

async function createManualOrder(ctx: { companyId: string; userId: string }, accountId: string, debtor: unknown) {
  const { rows } = await getPool().query(
    `SELECT public.create_manual_payment_order($1, $2, $3::jsonb, 2500, '2026-11-11'::date, 'bank_account', null, null,
       '8327', '9634568514', 'Anna Andersson', 'Amortering', '2393', $4, $5) AS result`,
    [ctx.companyId, accountId, JSON.stringify(debtor), randomUUID(), ctx.userId],
  )
  return rows[0].result as { ok: boolean; code?: string; order?: { id: string } }
}

describe('Northmill manual payments', () => {
  it('binds a manual order from a Northmill account to Northmill, one from another bank to none, and checks the source at approval', async () => {
    const ctx = await seed()
    await getPool().query(`INSERT INTO public.chart_of_accounts
      (user_id,company_id,account_number,account_name,account_class,account_type,normal_balance)
      VALUES ($1,$2,'2393','Lån',2,'liability','credit')`, [ctx.userId, ctx.companyId])

    const native = await createManualOrder(ctx, ctx.northmillAccount, await northmillDebtor(ctx.northmillAccount))
    expect(native.ok).toBe(true)
    expect(await providerOf(native.order!.id)).toBe('northmill')

    const other = await createManualOrder(ctx, ctx.sebAccount, SEB)
    expect(other.ok).toBe(true)
    expect(await providerOf(other.order!.id)).toBeNull()

    const stale = await northmillDebtor(ctx.northmillAccount)
    await expect(createManualOrder(ctx, ctx.northmillAccount, { ...stale, northmill: { ...stale.northmill, ledger_account: '1931' } }))
      .rejects.toThrow(/Northmill debtor mapping changed/)

    await getPool().query("UPDATE public.cash_accounts SET name='Bytt namn', updated_at=now()+interval '1 second' WHERE id=$1", [ctx.northmillAccount])
    await expect(getPool().query("UPDATE public.payment_orders SET status='approved', approved_at=now(), approved_by=$2 WHERE id=$1",
      [native.order!.id, ctx.userId])).rejects.toThrow(/Northmill debtor mapping changed/)
  })
})
