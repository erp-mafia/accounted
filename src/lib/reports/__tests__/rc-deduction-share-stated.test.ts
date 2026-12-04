import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { fetchRcDeductionShareStated } from '../vat-declaration'

// A reverse-charge purchase of the period that states a deduction share
// explains output moms above the input moms on 2645/2647 (ML 2023:200
// 13 kap. 29 §), ruta 48 at zero included: the close check then leaves the
// finding to a person's review instead of blocking (check-reviews.ts).
describe('fetchRcDeductionShareStated', () => {
  const run = (result: { data?: unknown; error?: unknown }) => {
    const { supabase, calls } = createTableMockSupabase({ supplier_invoices: result as never })
    return { read: () => fetchRcDeductionShareStated(supabase as unknown as SupabaseClient, 'company-1', '2026-01-01', '2026-03-31'), calls }
  }

  it('is true when a reverse-charge invoice of the period has a row with a share, read for this company only', async () => {
    const { read, calls } = run({ data: [{ id: 'si-1', supplier_invoice_items: [{ reverse_charge_deduction_share: null }, { reverse_charge_deduction_share: '0.4' }] }] })
    expect(await read()).toBe(true)
    expect(calls).toContainEqual(expect.objectContaining({ table: 'supplier_invoices', method: 'eq', args: ['company_id', 'company-1'] }))
    expect(calls).toContainEqual(expect.objectContaining({ table: 'supplier_invoices', method: 'eq', args: ['reverse_charge', true] }))
  })

  it('is false without one, and when the read fails', async () => {
    expect(await run({ data: [{ id: 'si-1', supplier_invoice_items: [{ reverse_charge_deduction_share: null }] }] }).read()).toBe(false)
    expect(await run({ data: null, error: { message: 'column does not exist' } }).read()).toBe(false)
  })
})
