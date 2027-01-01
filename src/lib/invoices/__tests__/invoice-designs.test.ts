import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { CompanySettings, InvoiceDesign } from '@/types'
import { companyForInvoice, companyWithInvoiceDesign, isCompanyInvoiceDesign } from '../invoice-designs'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()
const db = supabase as unknown as SupabaseClient

const INVOICE = '6f1d0000-0000-4000-8000-000000000009'
const company = {
  company_name: 'Exempel AB',
  org_number: '556000-0000',
  bankgiro: '123-4567',
  logo_url: 'https://cdn.example.com/company.png',
  invoice_show_logo: true,
  invoice_logo_size: 'standard',
  invoice_primary_color: '#111111',
  invoice_accent_color: '#222222',
  invoice_font_family: 'Helvetica',
  invoice_layout: 'standard',
  invoice_header_text: 'Company header',
  invoice_footer_text: 'Company footer',
} as CompanySettings
const design: InvoiceDesign = {
  id: 'd1',
  company_id: 'c1',
  name: 'Webbutiken',
  logo_url: 'https://cdn.example.com/shop.png',
  show_logo: true,
  logo_size: 'large',
  primary_color: '#aa0000',
  accent_color: '#00aa00',
  font_family: 'Courier',
  layout: 'centered',
  header_text: null,
  footer_text: 'Shop footer',
  archived_at: null,
  created_at: '2026-12-29T00:00:00Z',
  updated_at: '2026-12-29T00:00:00Z',
}

beforeEach(() => reset())

describe('companyWithInvoiceDesign', () => {
  it('takes the whole look from the design, and nothing else', () => {
    expect(companyWithInvoiceDesign(company, design)).toEqual({
      company_name: 'Exempel AB',
      org_number: '556000-0000',
      bankgiro: '123-4567',
      logo_url: 'https://cdn.example.com/shop.png',
      invoice_show_logo: true,
      invoice_logo_size: 'large',
      invoice_primary_color: '#aa0000',
      invoice_accent_color: '#00aa00',
      invoice_font_family: 'Courier',
      invoice_layout: 'centered',
      // Empty on the design is empty on the page, not the company's line.
      invoice_header_text: null,
      invoice_footer_text: 'Shop footer',
    })
  })

  it('prints the company\'s logo without one of its own, and none when it hides it', () => {
    expect(companyWithInvoiceDesign(company, { ...design, logo_url: null }).logo_url).toBe(company.logo_url)
    expect(companyWithInvoiceDesign(company, { ...design, show_logo: false }).logo_url).toBeNull()
  })

  it('leaves the standard look as it is', () => {
    expect(companyWithInvoiceDesign(company, null)).toBe(company)
  })
})

describe('companyForInvoice', () => {
  it('reads nothing for the standard look', async () => {
    await expect(companyForInvoice(db, 'c1', company, { id: INVOICE, invoice_design_id: null })).resolves.toBe(company)
    expect(calls).toEqual([])
  })

  it('asks the invoice itself when the caller did not read its design', async () => {
    enqueue({ data: { invoice_design_id: 'd1' } })
    enqueue({ data: design })
    await expect(companyForInvoice(db, 'c1', company, { id: INVOICE })).resolves.toMatchObject({ invoice_layout: 'centered' })
  })

  it('throws rather than print another look, when the design cannot be read or is not there', async () => {
    enqueue({ data: null, error: { message: 'connection lost' } })
    await expect(companyForInvoice(db, 'c1', company, { invoice_design_id: 'd1' })).rejects.toMatchObject({ message: 'connection lost' })
    enqueue({ data: null })
    await expect(companyForInvoice(db, 'c1', company, { invoice_design_id: 'd1' })).rejects.toThrow()
  })
})

describe('isCompanyInvoiceDesign', () => {
  it('takes the standard look unasked, and else only a design the company has', async () => {
    await expect(isCompanyInvoiceDesign(db, 'c1', null)).resolves.toBe(true)
    await expect(isCompanyInvoiceDesign(db, 'c1', undefined)).resolves.toBe(true)
    await expect(isCompanyInvoiceDesign(db, 'c1', 'Webbutiken')).resolves.toBe(false)
    expect(calls).toEqual([])
    enqueue({ data: design })
    await expect(isCompanyInvoiceDesign(db, 'c1', INVOICE)).resolves.toBe(true)
    enqueue({ data: null })
    await expect(isCompanyInvoiceDesign(db, 'c1', INVOICE)).resolves.toBe(false)
  })
})
