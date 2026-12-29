/**
 * One question for every door that lists payments to sign (../looks-paid.ts):
 * a salary, a supplier invoice and a tax payment each answer by their own rule,
 * and one that cannot be read takes nothing from the others.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { paymentsLookingPaid } from '../looks-paid'

const COMPANY = 'company-1'
type Payment = Parameters<typeof paymentsLookingPaid>[2][number]

const payment = (id: string, overrides: Partial<Payment>): Payment => ({
  id, purpose: 'manual', reference_type: 'message', reference: '', amount: 1000, currency: 'SEK', supplier_invoice_id: null, salary_run_id: null, employee_id: null, cash_account_id: 'acct-1',
  requested_execution_date: '2026-10-23', created_at: '2026-10-20T08:00:00Z', ...overrides,
})
const salary = payment('salary', { purpose: 'salary', salary_run_id: 'run-1', employee_id: 'emp-1' })
const supplier = payment('supplier', { purpose: 'supplier_invoice', supplier_invoice_id: 'inv-1', amount: 575 })
const skattekonto = payment('skattekonto', { purpose: 'skattekonto', amount: 900, reference_type: 'ocr', reference: '1655446688087' })
const manual = payment('manual', { amount: 575 })

function world(unread?: string) {
  const row = { id: 'tx-1', date: '2026-10-22', value_date: '2026-10-22', amount: -575, currency: 'SEK', cash_account_id: 'acct-1', description: 'INTERNET BET 1', is_ignored: false }
  const taxRow = { ...row, id: 'tx-2', amount: -900, reference: '1655446688087' }
  const db = createTableMockSupabase({
    salary_runs: { data: [{ id: 'run-1', status: 'paid', payment_date: '2026-10-25', payment_file_generated_at: null, salary_entry_id: null }] },
    supplier_invoices: { data: [{ id: 'inv-1', supplier_id: 'supplier-1', invoice_date: '2026-10-01', due_date: '2026-10-31', payment_reference: null, total: 575, currency: 'SEK', payments: [] }] },
    transactions: (chain) => ({ data: chain.some(({ method, args }) => method === 'in' && (args[1] as number[]).includes(-575)) ? [row] : chain.some(({ method, args }) => method === 'in' && (args[1] as number[]).includes(-900)) ? [taxRow] : [] }),
    open_bank_rows: { data: [{ id: 'tx-1' }] },
    payment_orders: { data: [] },
  })
  if (unread) db.setTable(unread, { data: null, error: { message: 'boom' } })
  return async (...payments: Payment[]) => Object.fromEntries(await paymentsLookingPaid(db.supabase as unknown as SupabaseClient, COMPANY, payments))
}

const PAID_RUN = [{ code: 'run_paid' }]
const BANK_ROW = [{ code: 'unmatched_bank_row', transaction_id: 'tx-1', date: '2026-10-22', text: 'INTERNET BET 1' }]

const TAX_ROW = [{ code: 'same_ocr_bank_row', date: '2026-10-22' }]

describe('paymentsLookingPaid', () => {
  it('answers each payment by what it pays, and says nothing of one that pays something else', async () => {
    expect(await world()(salary, supplier, skattekonto, manual)).toEqual({ salary: PAID_RUN, supplier: BANK_ROW, skattekonto: TAX_ROW })
  })

  it('never throws: what cannot be read is left out, the others are said', async () => {
    expect(await world('salary_runs')(salary, supplier, skattekonto)).toEqual({ supplier: BANK_ROW, skattekonto: TAX_ROW })
    expect(await world('supplier_invoices')(salary, supplier, skattekonto)).toEqual({ salary: PAID_RUN, skattekonto: TAX_ROW })
    expect(await world('transactions')(salary, supplier, skattekonto)).toEqual({ salary: PAID_RUN })
  })
})
