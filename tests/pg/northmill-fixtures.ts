import { createHash, randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { insertCashAccount, seedCompany } from './fixtures'
import type { NorthmillTransferPlan, TransferAccountSnapshot } from '@/lib/payments/northmill/transfer-plan'

export async function seedNorthmillTransfer(kind: 'internal' | 'external' = 'internal') {
  const ctx = await seedCompany()
  await getPool().query(`INSERT INTO public.chart_of_accounts
    (user_id,company_id,account_number,account_name,account_class,account_type,normal_balance)
    VALUES ($1,$2,'1930','Source',1,'asset','debit'), ($1,$2,'1935','Savings',1,'asset','debit')`, [ctx.userId, ctx.companyId])
  const from = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1935', externalUid: 'ocr:1234567890' })
  const to = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1930' })
  await getPool().query(`UPDATE public.cash_accounts SET bank_name='Northmill Bank', name=ledger_account,
    clearing_number=CASE WHEN id=$2 THEN '9751' ELSE NULL END,
    account_number=CASE WHEN id=$2 THEN '1234567' ELSE NULL END
    WHERE company_id=$1`, [ctx.companyId, to])
  const { rows } = await getPool().query('SELECT *,updated_at::text AS revision FROM public.cash_accounts WHERE company_id=$1', [ctx.companyId])
  const snapshot = (id: string): TransferAccountSnapshot => {
    const row = rows.find(row => row.id === id)!
    return { cash_account_id: id, updated_at: row.revision, ledger_account: row.ledger_account,
      name: row.name, bank_name: row.bank_name, iban: null, clearing: row.clearing_number,
      account: row.account_number, native_ocr: id === from ? '1234567890' : null }
  }
  const date = (await getPool().query("SELECT ((now() AT TIME ZONE 'Europe/Stockholm')::date + 5)::text AS day")).rows[0].day
  // The plan's day may fall in the year after the seeded one: move the year with it.
  await getPool().query(`UPDATE public.fiscal_periods SET period_start=date_trunc('year',$2::date)::date,
    period_end=(date_trunc('year',$2::date) + interval '1 year - 1 day')::date, name=left($2::text,4) WHERE id=$1`, [ctx.fiscalPeriodId, date])
  const review = { company_id: ctx.companyId, kind, from: snapshot(from), to: kind === 'internal' ? snapshot(to) : null,
    recipient: kind === 'external' ? { name: 'External recipient', clearing: '1234', account: '1234567' } : null,
    amount_ore: 1000, execution_date: date, message: 'Transfer test' }
  const plan: NorthmillTransferPlan = { ...review, digest: createHash('sha256').update(JSON.stringify(review)).digest('hex') }
  return { ...ctx, from, to, plan }
}
export async function createNorthmillOrder(ctx: { companyId: string; userId: string; plan: NorthmillTransferPlan }, key = randomUUID()) {
  return (await getPool().query('SELECT public.create_northmill_transfer_order($1,$2,$3::jsonb,$4) AS result',
    [ctx.companyId, ctx.userId, JSON.stringify(ctx.plan), key])).rows[0].result
}
