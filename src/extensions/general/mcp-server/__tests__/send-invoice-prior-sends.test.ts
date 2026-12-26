/**
 * gnubok_send_invoice says how many times the document was already emailed
 * and on which day last, in the preview the approver reads and in a note to
 * the agent: a warning before a second send, never a refusal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService: () => ({ isConfigured: () => true }),
}))

import { tools } from '../server'

const sendInvoice = tools.find((t) => t.name === 'gnubok_send_invoice')!

const INVOICE_ID = '33333333-3333-4333-8333-333333333333'

const INVOICE = {
  id: INVOICE_ID,
  invoice_number: 'F-007',
  status: 'draft',
  document_type: 'invoice',
  credited_invoice_id: null,
  journal_entry_id: null,
  total: 12500,
  total_sek: 12500,
  subtotal: 10000,
  vat_amount: 2500,
  currency: 'SEK',
  vat_treatment: 'standard_25',
  customer: { name: 'Testkund AB', email: 'ekonomi@example.se', address_line1: 'Storgatan 1', postal_code: '111 22', city: 'Stockholm', country: 'SE' },
}

function setup(history: { data?: unknown; error?: unknown }) {
  return createTableMockSupabase({
    invoices: { data: INVOICE },
    invoice_items: { data: [] },
    invoice_attachments: { data: [] },
    document_attachments: { data: [] },
    company_settings: {
      data: {
        entity_type: 'enskild_firma',
        accounting_method: 'accrual',
        bookkeeping_locked_through: null,
        company_name: 'Test AB',
        address_line1: 'Testgatan 1',
        postal_code: '111 22',
        city: 'Stockholm',
        bankgiro: '991-2346',
      },
    },
    fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null } },
    pending_operations: { data: { id: 'op-1' } },
    'rpc:list_invoice_delivery_summaries_for_service': history,
  })
}

async function stage(supabase: unknown) {
  return (await sendInvoice.execute(
    { invoice_id: INVOICE_ID },
    'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
  )) as { staged: boolean; message: string; preview: Record<string, unknown> }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_send_invoice: a document already emailed', () => {
  it('stages the send with the count and the latest day, and warns', async () => {
    const { supabase, findCall } = setup({
      data: [
        { channel: 'email', status: 'sent', sent_at: '2026-11-28T10:00:00Z' },
        { channel: 'email', status: 'failed', sent_at: null },
        { channel: 'email', status: 'sent', sent_at: '2026-11-20T10:00:00Z' },
      ],
    })

    const result = await stage(supabase)

    expect(findCall('rpc:list_invoice_delivery_summaries_for_service', 'rpc')).toEqual([
      { p_company_id: 'company-1', p_user_id: 'user-1', p_invoice_id: INVOICE_ID },
    ])
    expect(result.staged).toBe(true)
    expect(result.preview.prior_email_sends).toBe(2)
    expect(result.preview.last_emailed_on).toBe('2026-11-28')
    expect(result.message).toContain('ALREADY_EMAILED: this document was already emailed 2 times, last on 2026-11-28')
    const staged = findCall('pending_operations', 'insert')![0] as { preview_data: Record<string, unknown> }
    expect(staged.preview_data.prior_email_sends).toBe(2)
    expect(staged.preview_data.compliance_warning).toMatch(/ALREADY_EMAILED/)
  })

  it('says once for a single earlier email', async () => {
    const { supabase } = setup({ data: [{ channel: 'email', status: 'sent', sent_at: '2026-11-28T10:00:00Z' }] })

    const result = await stage(supabase)

    expect(result.preview.prior_email_sends).toBe(1)
    expect(result.message).toContain('already emailed once, last on 2026-11-28')
  })

  it('says the document may already have arrived when an earlier email got no clear answer', async () => {
    const { supabase } = setup({ data: [{ channel: 'email', status: 'pending', sent_at: null }] })

    const result = await stage(supabase)

    expect(result.preview.unconfirmed_email_sends).toBe(1)
    expect(result.preview).not.toHaveProperty('prior_email_sends')
    expect(result.message).toContain('MAY_HAVE_BEEN_EMAILED')
  })

  it('adds nothing for a document never emailed', async () => {
    const { supabase } = setup({ data: [{ channel: 'manual', status: 'marked_sent', sent_at: '2026-11-28T10:00:00Z' }] })

    const result = await stage(supabase)

    expect(result.staged).toBe(true)
    expect(result.preview).not.toHaveProperty('prior_email_sends')
    expect(result.preview).not.toHaveProperty('last_emailed_on')
    expect(result.message).not.toContain('ALREADY_EMAILED')
  })

  it('still stages when the delivery history cannot be read', async () => {
    const { supabase } = setup({ data: null, error: { message: 'boom' } })

    const result = await stage(supabase)

    expect(result.staged).toBe(true)
    expect(result.preview).not.toHaveProperty('prior_email_sends')
  })
})
