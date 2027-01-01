import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { onlySelfBillingCustomerId } from '../self-billed-customer'

const COMPANY = 'company-1'
const [A, B] = ['a0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002']

const invoice = (customer_id: string | null, over: Record<string, unknown> = {}) => ({
  company_id: COMPANY, is_self_billed: true, status: 'sent', customer_id, ...over,
})
const only = (...invoices: Record<string, unknown>[]) =>
  onlySelfBillingCustomerId(createRowsMockSupabase({ invoices }).supabase as unknown as SupabaseClient, COMPANY)

describe('onlySelfBillingCustomerId', () => {
  it('names the customer every självfaktura came from, one or many of them', async () => {
    expect(await only(invoice(A))).toBe(A)
    expect(await only(invoice(A), invoice(A), invoice(A))).toBe(A)
  })

  it('names nobody before the first one, and nobody once a second customer has issued one', async () => {
    expect(await only()).toBeNull()
    expect(await only(invoice(A), invoice(A), invoice(B))).toBeNull()
    expect(await only(invoice(B), invoice(A), invoice(A))).toBeNull()
  })

  it("does not read the company's own invoices, or another company's självfakturor", async () => {
    expect(await only(invoice(A), invoice(B, { is_self_billed: false }), invoice(B, { company_id: 'company-2' }))).toBe(A)
    expect(await only(invoice(B, { is_self_billed: false }))).toBeNull()
  })

  it('counts one that was credited, and one whose customer is deleted as from somebody else', async () => {
    expect(await only(invoice(A), invoice(B, { status: 'credited' }))).toBeNull()
    expect(await only(invoice(A), invoice(null))).toBeNull()
    expect(await only(invoice(null))).toBeNull()
  })

  it('names nobody when the invoices cannot be read', async () => {
    const { supabase } = createTableMockSupabase({
      invoices: [{ data: { customer_id: A } }, { data: null, error: { message: 'timeout' } }],
    })
    expect(await onlySelfBillingCustomerId(supabase as unknown as SupabaseClient, COMPANY)).toBeNull()
  })
})
