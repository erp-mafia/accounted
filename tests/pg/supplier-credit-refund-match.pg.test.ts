/**
 * A kontantmetod supplier credit note settled from the bank row of its refund,
 * against the real schema: one verifikat that takes the purchase back, the
 * credit note paid, and the bank row booked.
 */
import { describe, expect, it } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { bookSupplierCreditRefund } from '@/lib/invoices/book-supplier-credit-refund'
import { createLogger } from '@/lib/logger'
import { getPool } from './setup'
import { insertCashAccount, insertTransaction, seedCompany } from './fixtures'
import { createPgRest } from './postgrest-over-pg'

async function seed(amount: number) {
  const { companyId, userId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (company_id, user_id, accounting_method) VALUES ($1, $2, 'cash')
     ON CONFLICT (company_id) DO UPDATE SET accounting_method = 'cash'`,
    [companyId, userId],
  )
  await pool.query('SELECT public.seed_chart_of_accounts($1, $2)', [companyId, 'aktiebolag']).catch(() => {})
  for (const [number, name] of [['1930', 'Företagskonto'], ['2641', 'Ingående moms'], ['3740', 'Öresavrundning'], ['6212', 'Mobiltelefon']]) {
    await pool.query(
      `INSERT INTO public.chart_of_accounts (company_id, user_id, account_number, account_name, account_class, account_group, account_type, normal_balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [companyId, userId, number, name, Number(number[0]), number.slice(0, 2),
        number[0] === '1' ? 'asset' : number[0] === '2' ? 'liability' : number[0] === '3' ? 'revenue' : 'expense',
        number[0] === '2' || number[0] === '3' ? 'credit' : 'debit'],
    )
  }
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const transactionId = await insertTransaction({
    companyId, userId, cashAccountId, amount, date: '2026-06-23', description: 'Telia återb. 20635522269',
  })
  const supplier = await pool.query(
    `INSERT INTO public.suppliers (company_id, user_id, name, supplier_type) VALUES ($1, $2, 'Telia', 'swedish_business') RETURNING id`,
    [companyId, userId],
  )
  const invoice = await pool.query(
    `INSERT INTO public.supplier_invoices
       (company_id, user_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, status, currency,
        subtotal, vat_amount, total, remaining_amount, paid_amount, vat_treatment)
     VALUES ($1, $2, $3, 1, '20635522269', '2026-06-20', '2026-07-20', 'registered', 'SEK', -1787.16, -446.84, -2234, -2234, 0, 'standard_25')
     RETURNING id`,
    [companyId, userId, supplier.rows[0].id],
  )
  for (const [account, total, rate, vat] of [['6212', -1787.32, 0.25, -446.84], ['3740', 0.16, 0, 0]] as const) {
    await pool.query(
      `INSERT INTO public.supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, line_total, account_number, vat_rate, vat_amount)
       VALUES ($1, 'Mobiltelefon', 1, $2, $2, $3, $4, $5)`,
      [invoice.rows[0].id, total, account, rate, vat],
    )
  }
  const rest = createPgRest({ role: 'authenticated', userId })
  const supabase = createClient('http://pg-real.invalid', 'pg-real-key', { global: { fetch: rest.fetch } })
  const read = async () => ({
    transaction: (await supabase.from('transactions').select('*').eq('id', transactionId).single()).data!,
    invoice: (await supabase.from('supplier_invoices').select('*, supplier:suppliers(*), items:supplier_invoice_items(*)').eq('id', invoice.rows[0].id).single()).data!,
  })
  const book = async () =>
    bookSupplierCreditRefund(supabase, { ...(await read()), userId, companyId, log: createLogger('test') })
  return { companyId, book, read, rest }
}

describe('a supplier credit note settled from its refund', () => {
  it('books the purchase back on the bank row, once, and pays the credit note', async () => {
    const { book, read, rest } = await seed(2234)

    const result = await book()
    expect(rest.unsupported).toEqual([])
    expect(result).toMatchObject({ ok: true, invoiceStatus: 'paid', paidAmount: -2234, remainingAmount: 0 })

    const after = await read()
    expect(after.invoice).toMatchObject({ status: 'paid' })
    expect(after.transaction.journal_entry_id).toBe((result as { journalEntryId: string }).journalEntryId)
    const lines = await getPool().query(
      `SELECT account_number, debit_amount::float8 AS d, credit_amount::float8 AS c
       FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number`,
      [after.transaction.journal_entry_id],
    )
    expect(lines.rows).toEqual([
      { account_number: '1930', d: 2234, c: 0 },
      { account_number: '2641', d: 0, c: 446.84 },
      { account_number: '3740', d: 0.16, c: 0 },
      { account_number: '6212', d: 0, c: 1787.32 },
    ])

    expect(await book()).toMatchObject({ ok: false })
  })

  it('books nothing when the refund is not what is left of the credit note', async () => {
    const { book, read } = await seed(2000)
    expect(await book()).toMatchObject({ ok: false, code: 'MATCH_SI_REFUND_AMOUNT' })
    expect((await read()).transaction.journal_entry_id).toBeNull()
  })
})
