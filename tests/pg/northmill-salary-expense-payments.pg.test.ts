import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertCashAccount, seedCompany } from './fixtures'

// 20261223090000_northmill_salary_expense_payments: a salary order and an
// utlägg payout whose debtor snapshot names a Northmill source are bound to
// the Northmill provider on insert, one from another bank to none, and the
// frozen source is checked at approval like a supplier payment's.

const SEB = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }

async function seed() {
  const ctx = await seedCompany()
  await getPool().query(`INSERT INTO public.chart_of_accounts
    (user_id,company_id,account_number,account_name,account_class,account_type,normal_balance)
    VALUES ($1,$2,'1930','Northmill',1,'asset','debit'), ($1,$2,'1931','SEB',1,'asset','debit'),
           ($1,$2,'2820','Kortfristiga skulder till anställda',2,'liability','credit')`, [ctx.userId, ctx.companyId])
  const northmillAccount = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1930' })
  const sebAccount = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1931', iban: SEB.iban, source: 'enable_banking' })
  await getPool().query(`UPDATE public.cash_accounts SET bank_name='Northmill Bank', name='Företagskonto',
    clearing_number='9751', account_number='1234567' WHERE id=$1`, [northmillAccount])
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        clearing_number, bank_account_number)
     VALUES ($1, $2, $3, 'Anna', 'Andersson', $4, '0000', '2026-01-01', '8327-9', '123 456 789-0')`,
    [employeeId, ctx.companyId, ctx.userId, `enc-${employeeId}`],
  )
  return { ...ctx, northmillAccount, sebAccount, employeeId }
}

async function northmillDebtor(accountId: string) {
  const { rows } = await getPool().query('SELECT *,updated_at::text AS revision FROM public.cash_accounts WHERE id=$1', [accountId])
  const row = rows[0]
  const source = { cash_account_id: accountId, updated_at: row.revision, ledger_account: row.ledger_account, name: row.name,
    bank_name: row.bank_name, iban: null, clearing: row.clearing_number, account: row.account_number, native_ocr: null }
  return { iban: '', bban: null, bic: '', name: row.name, currency: 'SEK', bank_name: row.bank_name, psu_type: 'business', northmill: source }
}

type Ctx = Awaited<ReturnType<typeof seed>>

async function salaryRun(ctx: Ctx, month: number) {
  const runId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, $4, '2026-10-25', 'approved')`,
    [runId, ctx.companyId, ctx.userId, month],
  )
  await getPool().query(
    `INSERT INTO public.salary_run_employees
       (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree,
        gross_salary, net_salary, tax_withheld)
     VALUES ($1, $2, $3, $4, 'monthly', 35000, 100, 35000, 28291, 6709)`,
    [randomUUID(), runId, ctx.employeeId, ctx.companyId],
  )
  return runId
}

async function createSalaryOrders(ctx: Ctx, runId: string, accountId: string, debtor: unknown) {
  const { rows } = await getPool().query(
    `SELECT public.create_salary_payment_orders($1, $2, $3, $4::jsonb, '2026-10-27'::date, 'Lön 2026-10', $5, false, $6) AS result`,
    [ctx.companyId, runId, accountId, JSON.stringify(debtor), randomUUID(), ctx.userId],
  )
  return rows[0].result as { ok: boolean; code?: string; orders?: Array<{ id: string }> }
}

async function createExpenseOrder(ctx: Ctx, accountId: string, debtor: unknown) {
  const claimId = randomUUID()
  await getPool().query(
    `INSERT INTO public.expense_claims
       (id, company_id, user_id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek,
        expense_account, liability_account, status)
     VALUES ($1, $2, $3, $4, 'Anna Andersson', 'Kvitto', '2026-08-25', 450, 0, '5410', '2820', 'registered')`,
    [claimId, ctx.companyId, ctx.userId, ctx.employeeId],
  )
  const { rows } = await getPool().query(
    `SELECT public.create_expense_payout_payment_order($1, $2::uuid[], $3, $4::jsonb, '2026-08-31'::date, 'Utlägg', $5, $6) AS result`,
    [ctx.companyId, [claimId], accountId, JSON.stringify(debtor), randomUUID(), ctx.userId],
  )
  return rows[0].result as { ok: boolean; code?: string; order?: { id: string } }
}

async function providerOf(orderId: string) {
  return (await getPool().query('SELECT provider FROM public.payment_orders WHERE id=$1', [orderId])).rows[0].provider as string | null
}

async function approve(ctx: Ctx, orderId: string) {
  return getPool().query("UPDATE public.payment_orders SET status='approved', approved_at=now(), approved_by=$2 WHERE id=$1", [orderId, ctx.userId])
}

async function renameNorthmillAccount(ctx: Ctx) {
  await getPool().query("UPDATE public.cash_accounts SET name='Bytt namn', updated_at=now()+interval '1 second' WHERE id=$1", [ctx.northmillAccount])
}

describe('Northmill salary payments', () => {
  it('binds a salary order from a Northmill account to Northmill, one from another bank to none', async () => {
    const ctx = await seed()
    const native = await createSalaryOrders(ctx, await salaryRun(ctx, 10), ctx.northmillAccount, await northmillDebtor(ctx.northmillAccount))
    expect(native).toMatchObject({ ok: true })
    expect(native.orders).toHaveLength(1)
    expect(await providerOf(native.orders![0]!.id)).toBe('northmill')

    const other = await createSalaryOrders(ctx, await salaryRun(ctx, 11), ctx.sebAccount, SEB)
    expect(other).toMatchObject({ ok: true })
    expect(await providerOf(other.orders![0]!.id)).toBeNull()
  })

  it('refuses a stale snapshot, approves a current one, and refuses an approval after the account changed', async () => {
    const ctx = await seed()
    const debtor = await northmillDebtor(ctx.northmillAccount)
    await expect(createSalaryOrders(ctx, await salaryRun(ctx, 10), ctx.northmillAccount,
      { ...debtor, northmill: { ...debtor.northmill, ledger_account: '1931' } })).rejects.toThrow(/Northmill debtor mapping changed/)

    const current = await createSalaryOrders(ctx, await salaryRun(ctx, 11), ctx.northmillAccount, debtor)
    await approve(ctx, current.orders![0]!.id)
    expect((await getPool().query('SELECT status FROM public.payment_orders WHERE id=$1', [current.orders![0]!.id])).rows[0].status).toBe('approved')

    const later = await createSalaryOrders(ctx, await salaryRun(ctx, 12), ctx.northmillAccount, debtor)
    await renameNorthmillAccount(ctx)
    await expect(approve(ctx, later.orders![0]!.id)).rejects.toThrow(/Northmill debtor mapping changed/)
  })
})

describe('Northmill utlägg payouts', () => {
  it('binds a payout from a Northmill account to Northmill, one from another bank to none, and checks the source at approval', async () => {
    const ctx = await seed()
    const native = await createExpenseOrder(ctx, ctx.northmillAccount, await northmillDebtor(ctx.northmillAccount))
    expect(native).toMatchObject({ ok: true })
    expect(await providerOf(native.order!.id)).toBe('northmill')

    const other = await createExpenseOrder(ctx, ctx.sebAccount, SEB)
    expect(other).toMatchObject({ ok: true })
    expect(await providerOf(other.order!.id)).toBeNull()

    await renameNorthmillAccount(ctx)
    await expect(approve(ctx, native.order!.id)).rejects.toThrow(/Northmill debtor mapping changed/)
  })
})
