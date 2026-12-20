import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const renderInvoicePdfBuffer = vi.fn()
vi.mock('@/lib/invoices/render-invoice-pdf', () => ({
  renderInvoicePdfBuffer: (...args: unknown[]) => renderInvoicePdfBuffer(...args),
}))

import { renderStoredInvoicePdf } from '../stored-invoice-pdf'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as unknown as Logger
const creditNote = {
  ...makeInvoice({ id: 'cn-1', invoice_number: 'F-1043', credited_invoice_id: 'inv-1', status: 'sent' }),
  customer: makeCustomer(),
  items: [],
}

let mock: ReturnType<typeof createTableMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  mock = createTableMockSupabase()
  mock.setTable('company_settings', { data: makeCompanySettings({ bankgiro: '991-2346' }) })
  renderInvoicePdfBuffer.mockResolvedValue({ buffer: Buffer.from('%PDF') })
})

describe('renderStoredInvoicePdf: a credit note', () => {
  it('prints the number of the invoice it credits', async () => {
    mock.setTable('invoices', [{ data: creditNote }, { data: { invoice_number: 'F-1042' } }])
    const result = await renderStoredInvoicePdf(mock.supabase as unknown as SupabaseClient, 'company-1', 'cn-1', log)
    expect(result.ok).toBe(true)
    expect(renderInvoicePdfBuffer.mock.calls[0]![0]).toMatchObject({ originalInvoiceNumber: 'F-1042' })
  })

  it('makes no PDF without that reference when the original cannot be read (ML 17 kap 22 §)', async () => {
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    mock.setTable('invoices', [{ data: creditNote }, { data: null, error: timeout }])
    const result = await renderStoredInvoicePdf(mock.supabase as unknown as SupabaseClient, 'company-1', 'cn-1', log)
    expect(result).toEqual({ ok: false, code: 'DB_ERROR', error: timeout })
    expect(renderInvoicePdfBuffer).not.toHaveBeenCalled()
  })
})
