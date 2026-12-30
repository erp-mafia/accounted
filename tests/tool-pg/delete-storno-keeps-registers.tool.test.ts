/**
 * Radera verifikat on a storno, over a real PostgREST and Postgres and through
 * the application's own doors: what reverseEntry and correctEntry leave behind
 * is what delete_last_voucher reads (20261227193720).
 *
 * The storno of a payment stays, because it took the payment off the invoice,
 * and the payment is registered again. Undoing a whole rättelse of a payment
 * still works. The storno of a planenlig avskrivning gives the register its
 * link back, so the year is not booked a second time.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { commitAnnualPostings, proposeAnnualPostings } from '@/lib/bokslut/assets/depreciation-engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { settleInvoicePayment, type InvoiceWithCustomerName } from '@/lib/invoices/settle-invoice-payment'
import { whenInitialized } from '@/lib/initialized'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'

/** Acts as the owner: delete_last_voucher asks who is signed in. */
let supabase: SupabaseClient
let companyId: string
let userId: string
let fiscalPeriodId: string

beforeAll(async () => {
  await installClaimsAuthUid()
  ;({ companyId, userId, fiscalPeriodId } = await seedCompany())
  supabase = createToolPgClient({ actingUserId: userId })
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  await pool.query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '1930', 'Företagskonto', 1, 'asset', 'debit'),
            ($1, $2, '1940', 'Övriga bankkonton', 1, 'asset', 'debit'),
            ($1, $2, '1510', 'Kundfordringar', 1, 'asset', 'debit'),
            ($1, $2, '1220', 'Inventarier', 1, 'asset', 'debit'),
            ($1, $2, '1229', 'Ackumulerade avskrivningar', 1, 'asset', 'credit'),
            ($1, $2, '7832', 'Avskrivningar inventarier', 7, 'expense', 'debit')`,
    [userId, companyId],
  )
  await whenInitialized()
}, 180_000)

const deleteLast = (entryId: string) =>
  supabase.rpc('delete_last_voucher', { p_company_id: companyId, p_entry_id: entryId })

async function status(entryId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ status: string }>('SELECT status FROM public.journal_entries WHERE id = $1', [entryId])
  return rows[0]?.status ?? null
}

async function sentInvoice(): Promise<string> {
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, userId, companyId],
  )
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
        currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
     VALUES ($1, $2, $3, $4, $5, '2026-03-10', '2099-12-31', 'sent', 'invoice', 'SEK', 1000, 250, 1250, 0, 1250, 'standard_25', 25)`,
    [id, userId, companyId, customerId, `F-${id.slice(0, 8)}`],
  )
  return id
}

async function pay(invoiceId: string): Promise<string> {
  const { data, error } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', invoiceId)
    .single()
  if (error) throw error
  const paid = await settleInvoicePayment(supabase, companyId, userId, {
    invoice: data as unknown as InvoiceWithCustomerName,
    paymentAmountInInvoiceCurrency: 1250,
    paymentDate: '2026-03-20',
    accountingMethod: 'accrual',
    entityType: 'aktiebolag',
    customLines: [
      { account_number: '1930', debit_amount: 1250, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1250 },
    ],
    settlementAccountNumber: '1930',
    paymentSource: 'manual',
  })
  if (!paid.ok) throw new Error(paid.code)
  return paid.journalEntryId!
}

/** The invoice with the verifikat its payment rows name. */
async function invoice(id: string) {
  const { rows } = await getPool().query(
    `SELECT i.status, i.paid_amount::float8 AS paid,
            (SELECT array_agg(p.journal_entry_id) FROM public.invoice_payments p WHERE p.invoice_id = i.id) AS paid_by
       FROM public.invoices i WHERE i.id = $1`,
    [id],
  )
  return rows[0]
}

describe('Radera verifikat on the storno of a payment', () => {
  it('is refused, and the payment is registered on the invoice again', async () => {
    const id = await sentInvoice()
    const paymentId = await pay(id)
    const storno = await reverseEntry(supabase, companyId, userId, paymentId)
    expect(await invoice(id)).toEqual({ status: 'sent', paid: 0, paid_by: null })

    const { error } = await deleteLast(storno.id)
    expect(error).toMatchObject({ code: 'PT409', message: 'JOURNAL_ENTRY_DELETE_PAYMENT_STORNO' })
    expect(await status(storno.id)).toBe('posted')
    expect(await status(paymentId)).toBe('reversed')

    const again = await pay(id)
    expect(await invoice(id)).toEqual({ status: 'paid', paid: 1250, paid_by: [again] })
  })

  it('still undoes a rättelse of a payment whole: the correction, then its storno', async () => {
    const id = await sentInvoice()
    const paymentId = await pay(id)
    const { corrected, reversal } = await correctEntry(supabase, companyId, userId, paymentId, [
      { account_number: '1940', debit_amount: 1250, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1250 },
    ])
    expect(await invoice(id)).toEqual({ status: 'paid', paid: 1250, paid_by: [corrected.id] })

    expect((await deleteLast(corrected.id)).error).toBeNull()
    expect((await deleteLast(reversal.id)).error).toBeNull()
    expect(await status(paymentId)).toBe('posted')
    expect(await invoice(id)).toEqual({ status: 'paid', paid: 1250, paid_by: [paymentId] })
  })
})

describe('Radera verifikat on the storno of a planenlig avskrivning', () => {
  it('leaves the year booked in the register, so it is not proposed or booked again', async () => {
    const assetId = randomUUID()
    await getPool().query(
      `INSERT INTO public.assets
         (id, user_id, company_id, name, category, acquisition_date, acquisition_cost, salvage_value,
          useful_life_months, depreciation_method, bas_asset_account, bas_accumulated_account, bas_expense_account)
       VALUES ($1, $2, $3, 'Maskin', 'equipment', '2026-01-01', 50000, 0, 60, 'linear', '1220', '1229', '7832')`,
      [assetId, userId, companyId],
    )
    const proposed = async () =>
      (await proposeAnnualPostings(supabase, companyId, fiscalPeriodId)).items.find((item) => item.asset.id === assetId)

    const { posted } = await commitAnnualPostings(supabase, companyId, userId, fiscalPeriodId, { assetIds: [assetId] })
    const entryId = posted[0]!.entry.id
    const storno = await reverseEntry(supabase, companyId, userId, entryId)
    expect(await proposed()).toMatchObject({ existingJournalEntryId: null })

    expect((await deleteLast(storno.id)).error).toBeNull()
    expect(await status(entryId)).toBe('posted')
    expect(await proposed()).toMatchObject({ existingJournalEntryId: entryId })
    expect(await commitAnnualPostings(supabase, companyId, userId, fiscalPeriodId, { assetIds: [assetId] })).toEqual({
      posted: [],
      skipped: [{ assetId, reason: 'already_posted' }],
    })
  })
})
