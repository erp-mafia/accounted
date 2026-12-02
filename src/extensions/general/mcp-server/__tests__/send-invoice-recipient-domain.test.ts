/**
 * gnubok_send_invoice warns, never refuses, when the domain of the
 * customer's email receives no mail by DNS: an invoice sent to a mistyped
 * domain otherwise goes unnoticed until it is overdue.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { checkRecipientDomain } from '@/lib/email/recipient-domain'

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
  customer: { name: 'Testkund AB', email: 'ekonomi@exmaple.se', address_line1: 'Storgatan 1', postal_code: '111 22', city: 'Stockholm', country: 'SE' },
}

function setup() {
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
      },
    },
    fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null } },
    pending_operations: { data: { id: 'op-1' } },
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

describe('gnubok_send_invoice: a customer address whose domain takes no mail', () => {
  it('stages the send with a warning the approver sees', async () => {
    vi.mocked(checkRecipientDomain).mockResolvedValueOnce({ domain: 'exmaple.se', status: 'no_mail' })
    const { supabase, findCall } = setup()

    const result = await stage(supabase)

    expect(checkRecipientDomain).toHaveBeenCalledWith('exmaple.se')
    expect(result.staged).toBe(true)
    expect(result.message).toContain('RECIPIENT_DOMAIN_NO_MAIL')
    expect(result.preview.compliance_warning).toMatch(/exmaple\.se .*receives no email/)
    const staged = findCall('pending_operations', 'insert')![0] as { preview_data: Record<string, unknown> }
    expect(staged.preview_data.compliance_warning).toMatch(/RECIPIENT_DOMAIN_NO_MAIL/)
  })

  it('says nothing when DNS did not answer clearly', async () => {
    const { supabase } = setup()

    const result = await stage(supabase)

    expect(checkRecipientDomain).toHaveBeenCalledWith('exmaple.se')
    expect(result.staged).toBe(true)
    expect(result.preview.compliance_warning).toBeUndefined()
  })
})
