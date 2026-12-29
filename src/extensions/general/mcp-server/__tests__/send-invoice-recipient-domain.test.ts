/**
 * gnubok_send_invoice warns, never refuses, when the domain of an address
 * the email goes to (the customer's, and the fixed CC copies) receives no mail
 * by DNS: an invoice sent to a mistyped domain otherwise goes unnoticed until
 * it is overdue.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { RECIPIENT_DOMAIN_TIMEOUT_MS, checkRecipientDomain, type RecipientDomainCheck } from '@/lib/email/recipient-domain'

vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService: () => ({ isConfigured: () => true }),
}))

import { tools } from '../server'
import { recipientDomainNote } from '../invoice-stage-preview'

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

function setup(invoice: typeof INVOICE = INVOICE, copies: Record<string, unknown> = {}) {
  return createTableMockSupabase({
    invoices: { data: invoice },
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
        ...copies,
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
  // The setup stub's answer, put back after a test that changed it.
  vi.mocked(checkRecipientDomain).mockImplementation(async (domain: string) => ({ domain, status: 'unknown' }))
})

afterEach(() => {
  vi.useRealTimers()
})

/** checkRecipientDomain answering no_mail for these domains, ok for the rest. */
function noMailFor(...domains: string[]) {
  vi.mocked(checkRecipientDomain).mockImplementation(async (domain: string) => ({
    domain,
    status: domains.includes(domain) ? 'no_mail' : 'ok',
  }))
}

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

  it("checks the fixed copies too, each domain once, and names only the ones that take no mail", async () => {
    noMailFor('byran.se', 'arkivet.se')
    const { supabase } = setup(
      { ...INVOICE, customer: { ...INVOICE.customer, invoice_email_cc_addresses: ['arkiv@arkivet.se', 'kopia@exmaple.se'] } } as typeof INVOICE,
      { invoice_email_cc_addresses: ['bokforing@byran.se', 'ekonomi@EXMAPLE.se'] },
    )

    const result = await stage(supabase)

    expect(result.staged).toBe(true)
    expect(vi.mocked(checkRecipientDomain).mock.calls.map(([domain]) => domain).sort()).toEqual(['arkivet.se', 'byran.se', 'exmaple.se'])
    expect(result.preview.compliance_warning).toMatch(/the domains byran\.se, arkivet\.se of addresses this invoice is emailed to receive no email/)
    expect(result.preview.compliance_warning).not.toMatch(/exmaple/)
  })

  it('never names a blind copy, the company\'s or the customer\'s: every member reads the proposal', async () => {
    noMailFor('exmaple.se', 'arkivet.se', 'revisorn.se')
    const blind = { ...INVOICE.customer, invoice_email_bcc_addresses: ['arkiv@arkivet.se'] }
    const copies = { invoice_email_bcc_addresses: ['kopia@revisorn.se'] }

    const both = setup({ ...INVOICE, customer: blind } as typeof INVOICE, copies)
    const result = await stage(both.supabase)
    expect(result.preview.compliance_warning).toMatch(/the domain exmaple\.se of an address this invoice is emailed to/)
    const stored = JSON.stringify(both.findCall('pending_operations', 'insert')![0])
    for (const said of [stored, JSON.stringify(result)]) expect(said).not.toMatch(/arkivet|revisorn/)

    // Only the blind copies are bad: nothing is said, and nothing is asked about them.
    noMailFor('arkivet.se', 'revisorn.se')
    vi.mocked(checkRecipientDomain).mockClear()
    const onlyBlind = await stage(setup({ ...INVOICE, customer: blind } as typeof INVOICE, copies).supabase)
    expect(onlyBlind.staged).toBe(true)
    expect(onlyBlind.preview.compliance_warning).toBeUndefined()
    expect(vi.mocked(checkRecipientDomain).mock.calls).toEqual([['exmaple.se']])
  })
})

describe('recipientDomainNote: one time budget for every domain', () => {
  it('names what answered within the budget and does not wait for the rest', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.mocked(checkRecipientDomain).mockImplementation((domain: string) =>
      domain === 'slow.se'
        ? new Promise<RecipientDomainCheck>(() => {})
        : Promise.resolve({ domain, status: 'no_mail' as const }),
    )
    const { supabase } = createTableMockSupabase({
      company_settings: { data: { invoice_email_cc_addresses: ['kopia@slow.se'], invoice_email_bcc_addresses: null } },
    })

    const note = recipientDomainNote(supabase as never, 'company-1', { email: 'ekonomi@exmaple.se' })
    for (let i = 0; i < 50 && vi.mocked(checkRecipientDomain).mock.calls.length < 2; i++) await Promise.resolve()
    expect(vi.mocked(checkRecipientDomain).mock.calls.map(([domain]) => domain)).toEqual(['exmaple.se', 'slow.se'])
    await vi.advanceTimersByTimeAsync(RECIPIENT_DOMAIN_TIMEOUT_MS)

    expect(await note).toMatch(/the domain exmaple\.se of an address this invoice is emailed to receives no email/)
  })

  it('asks nothing when no address has a domain', async () => {
    const { supabase } = createTableMockSupabase({ company_settings: { data: null } })

    expect(await recipientDomainNote(supabase as never, 'company-1', { email: null })).toBeNull()
    expect(checkRecipientDomain).not.toHaveBeenCalled()
  })
})
