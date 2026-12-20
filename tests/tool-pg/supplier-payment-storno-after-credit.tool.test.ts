/**
 * The storno of a payment on a supplier invoice that was credited since. The
 * credit note stands, so the leverantörsreskontra must agree with 2440:
 * nothing is left to pay. Undoing the credit afterwards opens the invoice.
 *
 * Over a real PostgREST and Postgres, through the application's own doors.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  type SettleableSupplierInvoice,
} from '@/lib/invoices/settle-supplier-payment'
import { createLogger } from '@/lib/logger'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
import { uncreditSupplierInvoice } from '@/lib/supplier-invoices/manage'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'

describe('the storno of a payment on a supplier invoice credited since', () => {
  it('leaves nothing to pay, until the credit is undone too', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const pool = getPool()
    const supabase = createToolPgClient()
    const ctx = { supabase, companyId, userId, log: createLogger('test') }
    await pool.query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
       VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
      [userId, companyId],
    )
    const [supplierId, invoiceId] = [randomUUID(), randomUUID()]
    await pool.query(
      `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country) VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE')`,
      [supplierId, userId, companyId],
    )
    await pool.query(
      `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
         invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount)
       VALUES ($1, $2, $3, $4, 1, 'LF-1', $5, '2099-12-31', 'registered', 'SEK', 1000, 250, 1250, 1250)`,
      [invoiceId, userId, companyId, supplierId, DAY],
    )
    await pool.query(
      `INSERT INTO public.supplier_invoice_items
         (supplier_invoice_id, description, quantity, unit, unit_price, line_total, account_number, vat_rate, vat_amount, sort_order)
       VALUES ($1, 'Varor', 1, 'st', 1000, 1000, '4010', 0.25, 250, 0)`,
      [invoiceId],
    )
    const registration = await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Leverantörsfaktura',
      source_type: 'supplier_invoice_registered',
      source_id: invoiceId,
      lines: [
        { account_number: '4010', debit_amount: 1000, credit_amount: 0 },
        { account_number: '2641', debit_amount: 250, credit_amount: 0 },
        { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
      ],
    })
    await pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [registration.id, invoiceId])

    const read = async () => {
      const { data, error } = await supabase
        .from('supplier_invoices')
        .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
        .eq('id', invoiceId)
        .single()
      if (error) throw error
      return data as SettleableSupplierInvoice
    }
    /** What is owed on 2440, as the ledger has it. */
    const payable = async () => {
      const { rows } = await pool.query<{ open: string }>(
        `SELECT coalesce(sum(l.credit_amount - l.debit_amount), 0) AS open
           FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
          WHERE e.company_id = $1 AND l.account_number = '2440' AND e.status IN ('posted', 'reversed')`,
        [companyId],
      )
      return Number(rows[0]!.open)
    }

    const planned = await planSupplierSettlement(ctx, await read(), { paymentDate: DAY, paymentAccount: '1930' })
    if (!planned.ok) throw new Error(planned.code)
    const paid = await bookSupplierSettlement(ctx, planned.plan, { user_id: userId })
    if (!paid.ok) throw new Error(paid.code)
    expect(await creditSupplierInvoice(ctx, invoiceId, { credit_date: DAY })).toMatchObject({ ok: true })

    await reverseEntry(supabase, companyId, userId, paid.journalEntryId)
    expect(await payable()).toBe(0)
    expect(await read()).toMatchObject({ status: 'credited', paid_amount: 0, remaining_amount: 0, paid_at: null })

    expect(await uncreditSupplierInvoice(ctx, invoiceId)).toMatchObject({ ok: true })
    expect(await payable()).toBe(1250)
    expect(await read()).toMatchObject({ status: 'registered', paid_amount: 0, remaining_amount: 1250 })
  })
})
