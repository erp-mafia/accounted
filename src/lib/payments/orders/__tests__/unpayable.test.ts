import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { unpayableOrders } from '../release'
import { COMPANY, order } from './fixtures'

const TAX = { purpose: 'skattekonto', supplier_invoice_id: null, payee_name: 'Skatteverket', payee_source: 'skatteverket', reference: '1655446688087' } as const
const SALARY = {
  purpose: 'salary',
  supplier_invoice_id: null,
  salary_run_id: 'run-1',
  employee_id: 'emp-1',
  payee_type: 'bank_account',
  payee_bankgiro: null,
  payee_clearing: '83279',
  payee_account: '1234567890',
  payee_name: 'Anna Andersson',
  payee_source: 'employee',
  reference_type: 'message',
  reference: 'Lön 2026-10',
} as const

describe('unpayableOrders', () => {
  it('never counts a skattekonto payment: it has no invoice that could close under it', async () => {
    const db = createTableMockSupabase({
      supplier_invoices: {
        data: [
          { id: 'inv-o1', company_id: COMPANY, status: 'paid', is_credit_note: false, remaining_amount: 0 },
          { id: 'inv-o2', company_id: COMPANY, status: 'approved', is_credit_note: false, remaining_amount: 737.5 },
        ],
      },
    })
    const unpayable = await unpayableOrders(db.supabase as unknown as SupabaseClient, [order('o1'), order('o2'), order('t1', TAX)])
    expect([...unpayable]).toEqual(['o1'])
  })

  it('counts an order whose payment the books already hold though its invoice reads unpaid, and throws when they cannot be read', async () => {
    const invoices = {
      data: ['inv-o1', 'inv-o2'].map((id) => ({ id, company_id: COMPANY, status: 'approved', is_credit_note: false, remaining_amount: 737.5, paid_amount: 0, payment_journal_entry_id: null })),
    }
    const held = createTableMockSupabase({
      supplier_invoices: invoices,
      journal_entries: { data: [{ id: 'je-1', source_id: 'inv-o1', source_type: 'supplier_invoice_paid', voucher_series: 'A', voucher_number: 7 }] },
      supplier_invoice_payments: { data: [] },
    })
    expect([...(await unpayableOrders(held.supabase as unknown as SupabaseClient, [order('o1'), order('o2')]))]).toEqual(['o1'])
    const unread = createTableMockSupabase({ supplier_invoices: invoices, journal_entries: { data: null, error: { message: 'timeout' } } })
    await expect(unpayableOrders(unread.supabase as unknown as SupabaseClient, [order('o1')])).rejects.toThrow()
  })

  it('reads no invoice at all for skattekonto payments alone', async () => {
    const db = createTableMockSupabase({})
    const unpayable = await unpayableOrders(db.supabase as unknown as SupabaseClient, [order('t1', TAX)])
    expect(unpayable.size).toBe(0)
    expect(db.tables()).not.toContain('supplier_invoices')
  })
})

describe('unpayableOrders and salary payments', () => {
  it('never counts a salary payment: it has no invoice that could close under it', async () => {
    const db = createTableMockSupabase({
      supplier_invoices: { data: [{ id: 'inv-o1', company_id: COMPANY, status: 'paid', is_credit_note: false, remaining_amount: 0 }] },
    })
    const unpayable = await unpayableOrders(db.supabase as unknown as SupabaseClient, [order('o1'), order('s1', SALARY)])
    expect([...unpayable]).toEqual(['o1'])
  })

  it('reads no invoice at all for salary payments alone', async () => {
    const db = createTableMockSupabase({})
    const unpayable = await unpayableOrders(db.supabase as unknown as SupabaseClient, [order('s1', SALARY), order('s2', SALARY)])
    expect(unpayable.size).toBe(0)
    expect(db.tables()).not.toContain('supplier_invoices')
  })
})
