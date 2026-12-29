import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const resolveInvoiceEmailLogo = vi.fn()
vi.mock('../invoice-email-logo', () => ({ resolveInvoiceEmailLogo: (company: unknown) => resolveInvoiceEmailLogo(company) }))

import { resolveInvoiceEmailLook } from '../invoice-email-look'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()
const company = { logo_url: 'https://cdn.example.com/company.png', invoice_email_show_logo: true, invoice_primary_color: '#111111' }
const design = { id: 'd1', show_logo: true, logo_url: 'https://cdn.example.com/shop.png', primary_color: '#aa3300' }
const look = (invoice_design_id: string | null) =>
  resolveInvoiceEmailLook(company, { supabase: supabase as unknown as SupabaseClient, companyId: 'c1', invoice: { invoice_design_id } })

describe('resolveInvoiceEmailLook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    resolveInvoiceEmailLogo.mockImplementation(async ({ logo_url }) => logo_url && { src: logo_url })
  })

  it("draws the mail in the colour and with the logo of the invoice's design", async () => {
    enqueue({ data: design })
    const { company: drawn, logo } = await look('d1')
    expect(drawn).toMatchObject({ invoice_primary_color: '#aa3300', invoice_email_show_logo: true })
    expect(logo).toEqual({ src: design.logo_url })
  })

  it('draws it from the settings as they are for the standard look, reading nothing', async () => {
    const { company: drawn, logo } = await look(null)
    expect(drawn).toBe(company)
    expect(logo).toEqual({ src: company.logo_url })
    expect(calls).toEqual([])
  })

  it("goes out without the other business's logo when the design cannot be read", async () => {
    enqueue({ data: null, error: { message: 'connection lost' } })
    const { company: drawn, logo } = await look('d1')
    expect(drawn.invoice_primary_color).toBe('#111111')
    expect(logo).toBeNull()
  })
})
