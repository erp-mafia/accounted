/**
 * The project row on the invoice PDF: the invoice's project (dimension 6 in
 * default_dimensions) under Vår referens, with its name from the dimension
 * register, only when the company turned invoice_show_project on.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { InvoicePDF } from '@/lib/invoices/pdf-template'
import {
  invoicePdfProjectText,
  invoiceProjectCode,
  resolveInvoicePdfProject,
  type InvoicePdfProject,
} from '@/lib/invoices/pdf-project'
import { createQueuedMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { treeText } from './pdf-tree'

const queued = createQueuedMockSupabase()
const db = queued.supabase as unknown as SupabaseClient

beforeEach(() => {
  queued.reset()
  queued.supabase.from.mockClear()
})

const invoice = (dims: Record<string, string> | undefined) =>
  ({ default_dimensions: dims })

describe('invoiceProjectCode', () => {
  it('reads dimension 6 of the invoice, trimmed', () => {
    expect(invoiceProjectCode({ default_dimensions: { '6': ' P-100 ', '1': 'KS1' } })).toBe('P-100')
  })

  it('is null without a project', () => {
    expect(invoiceProjectCode({ default_dimensions: { '1': 'KS1' } })).toBeNull()
    expect(invoiceProjectCode({ default_dimensions: { '6': '  ' } })).toBeNull()
    expect(invoiceProjectCode({})).toBeNull()
  })
})

describe('invoicePdfProjectText', () => {
  it('prints the code and the name, or the code alone', () => {
    expect(invoicePdfProjectText({ code: 'P-100', name: 'Villa Ekbacken' })).toBe('P-100 Villa Ekbacken')
    expect(invoicePdfProjectText({ code: 'P-100', name: null })).toBe('P-100')
    expect(invoicePdfProjectText({ code: 'P-100', name: 'P-100' })).toBe('P-100')
  })
})

describe('resolveInvoicePdfProject', () => {
  const on = { invoice_show_project: true }

  it('reads the name of the company\'s project value from the register', async () => {
    queued.enqueue({ data: { id: 'dim-6' } })
    queued.enqueue({ data: { name: 'Villa Ekbacken' } })
    expect(await resolveInvoicePdfProject(db, 'company-1', invoice({ '6': 'P-100' }), on)).toEqual({ code: 'P-100', name: 'Villa Ekbacken' })
    expect(queued.findCalls('dimensions', 'eq')).toEqual([['company_id', 'company-1'], ['sie_dim_no', 6]])
    expect(queued.findCalls('dimension_values', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['dimension_id', 'dim-6'],
      ['code', 'P-100'],
    ])
  })

  it('prints the code alone when the register does not know it or cannot be read', async () => {
    queued.enqueue({ data: { id: 'dim-6' } })
    queued.enqueue({ data: null })
    expect(await resolveInvoicePdfProject(db, 'company-1', invoice({ '6': 'P-100' }), on)).toEqual({ code: 'P-100', name: null })

    queued.enqueue({ data: null, error: { message: 'boom' } })
    expect(await resolveInvoicePdfProject(db, 'company-1', invoice({ '6': 'P-100' }), on)).toEqual({ code: 'P-100', name: null })
  })

  it('reads nothing and prints no row while the setting is off or the invoice has no project', async () => {
    expect(await resolveInvoicePdfProject(db, 'company-1', invoice({ '6': 'P-100' }), { invoice_show_project: false })).toBeNull()
    expect(await resolveInvoicePdfProject(db, 'company-1', invoice({ '6': 'P-100' }), {})).toBeNull()
    expect(await resolveInvoicePdfProject(db, 'company-1', invoice({ '1': 'KS1' }), on)).toBeNull()
    expect(await resolveInvoicePdfProject(db, 'company-1', invoice(undefined), on)).toBeNull()
    expect(queued.supabase.from).not.toHaveBeenCalled()
  })
})

describe('the project row on the invoice PDF', () => {
  function renderText(project: InvoicePdfProject | null, ourReference: string | null, language: 'sv' | 'en' = 'sv'): string {
    return treeText(
      InvoicePDF({
        invoice: makeInvoice({ status: 'sent', invoice_number: '1001', our_reference: ourReference }),
        customer: makeCustomer({ language }),
        items: [],
        company: makeCompanySettings(),
        paymentQr: null,
        project,
      }),
    )
  }

  it('prints the project right after Vår referens', () => {
    const text = renderText({ code: 'P-100', name: 'Villa Ekbacken' }, 'Anna Andersson')
    expect(text).toMatch(/Vår referens:\s*Anna Andersson[\s\S]*Projekt:\s*P-100 Villa Ekbacken/)
  })

  it('prints it without a Vår referens too, and in English on an English invoice', () => {
    expect(renderText({ code: 'P-100', name: null }, null)).toMatch(/Projekt:\s*P-100/)
    expect(renderText({ code: 'P-100', name: 'Villa Ekbacken' }, null, 'en')).toMatch(/Project:\s*P-100 Villa Ekbacken/)
  })

  it('prints no project row without a project', () => {
    expect(renderText(null, 'Anna Andersson')).not.toContain('Projekt')
  })
})
