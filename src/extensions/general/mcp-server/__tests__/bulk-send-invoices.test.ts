/**
 * gnubok_bulk_send_invoices: a batch of drafts staged as ONE high-risk
 * approval (bulk_send_invoices). Staging refuses the whole batch, naming
 * every draft at fault, by the rules the single email send applies, so the
 * batch a person approves is the batch that is sent. The approval itself
 * sends each draft through the single send (commitBulkSendInvoices, tested
 * in lib/pending-operations/__tests__/invoice-issue-executors.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { getRiskLevel } from '@/lib/pending-operations/risk-tiers'

const getEmailService = vi.hoisted(() => vi.fn())

vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService,
}))

import { checkRecipientDomain } from '@/lib/email/recipient-domain'
import { tools } from '../server'

const bulkSend = tools.find((t) => t.name === 'gnubok_bulk_send_invoices')!

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'

const CUSTOMER = {
  name: 'Kund AB',
  email: 'faktura@kund.example',
  customer_type: 'swedish_business',
  org_number: '556677-8899',
  address_line1: 'Storgatan 1',
  postal_code: '111 22',
  city: 'Stockholm',
  country: 'SE',
}

function draft(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    invoice_number: null,
    status: 'draft',
    document_type: 'invoice',
    credited_invoice_id: null,
    journal_entry_id: null,
    invoice_date: '2026-11-30',
    total: 12500,
    total_sek: 12500,
    subtotal: 10000,
    vat_amount: 2500,
    currency: 'SEK',
    vat_treatment: 'standard_25',
    customer: CUSTOMER,
    ...overrides,
  }
}

const SETTINGS = {
  entity_type: 'aktiebolag',
  accounting_method: 'accrual',
  defer_invoice_booking: false,
  company_name: 'Säljare AB',
  address_line1: 'Testgatan 1',
  postal_code: '111 22',
  city: 'Stockholm',
  bankgiro: '991-2346',
  invoice_payment_accounts: { EUR: { iban: 'SE0000000000000000000000', bic: 'ESSESESS' } },
}

function setup(invoices: unknown[], settings: Record<string, unknown> = SETTINGS) {
  return createTableMockSupabase({
    invoices: { data: invoices },
    invoice_items: { data: [] },
    company_settings: { data: settings },
    fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null } },
    pending_operations: { data: { id: 'op-1' } },
  })
}

const call = (args: Record<string, unknown>, supabase: unknown) =>
  bulkSend.execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never)

beforeEach(() => {
  vi.clearAllMocks()
  getEmailService.mockResolvedValue({ isConfigured: () => true })
})

describe('gnubok_bulk_send_invoices', () => {
  it('is a write tool that reaches outside, bounded to 30 drafts', () => {
    expect(bulkSend).toBeDefined()
    expect(bulkSend.inputSchema.additionalProperties).toBe(false)
    expect(bulkSend.annotations).toMatchObject({ openWorldHint: true, readOnlyHint: false })
    const ids = (bulkSend.inputSchema as { properties: Record<string, { maxItems?: number }> }).properties.invoice_ids
    expect(ids.maxItems).toBe(30)
  })

  it('stages one high-risk approval for the whole batch, in the order given', async () => {
    const { supabase, findCalls } = setup([draft(ID_A), draft(ID_B, { total: 900, total_sek: 900, customer: { ...CUSTOMER, name: 'Annan AB' } })])

    const result = (await call({ invoice_ids: [ID_B, ID_A, ID_B] }, supabase)) as {
      staged: boolean
      preview: Record<string, unknown>
    }

    expect(result.staged).toBe(true)
    const inserts = findCalls('pending_operations', 'insert')
    expect(inserts).toHaveLength(1)
    const row = inserts[0][0] as { operation_type: string; title: string; params: Record<string, unknown>; risk_level: string }
    expect(row.operation_type).toBe('bulk_send_invoices')
    expect(row.params).toEqual({ invoice_ids: [ID_B, ID_A] })
    expect(row.title).toBe('Bokför och skicka 2 kundfakturor med e-post')
    expect(getRiskLevel('bulk_send_invoices')).toBe('high')
    expect(result.preview).toMatchObject({
      invoice_count: 2,
      will_post_journal_entry: true,
      // The unattended ceiling's price: both invoices in SEK.
      total_sek: 13400,
      invoices: [
        { invoice_id: ID_B, customer_name: 'Annan AB', customer_email: 'faktura@kund.example', total: 900, currency: 'SEK' },
        { invoice_id: ID_A, customer_name: 'Kund AB', total: 12500 },
      ],
    })
  })

  it('names the drafts whose email goes to a domain that takes no mail, and stages them all the same', async () => {
    vi.mocked(checkRecipientDomain).mockImplementation(async (domain) => ({ domain, status: domain === 'kund.example' ? 'ok' : 'no_mail' }))
    const mistyped = draft(ID_B, { total: 900, total_sek: 900, customer: { ...CUSTOMER, name: 'Annan AB', email: 'faktura@exmaple.se' } })
    const stageWith = async (copies: Record<string, string[]>) => {
      const { supabase } = setup([draft(ID_A), mistyped], { ...SETTINGS, ...copies })
      return (await call({ invoice_ids: [ID_A, ID_B] }, supabase)) as { staged: boolean; message: string; preview: Record<string, unknown> }
    }

    const result = await stageWith({})
    expect(result.staged).toBe(true)
    expect(result.message).toContain('RECIPIENT_DOMAIN_NO_MAIL')
    expect(result.preview.compliance_warning).toMatch(/^RECIPIENT_DOMAIN_NO_MAIL: these invoices go to .*: Annan AB 900 SEK \(exmaple\.se\)\. Check/)
    expect(result.preview.compliance_warning).not.toContain('Kund AB')

    // The company's own copy, which every invoice goes to, is said once.
    expect((await stageWith({ invoice_email_cc_addresses: ['arkiv@arkviet.se'] })).preview.compliance_warning).toMatch(
      /Annan AB 900 SEK \(exmaple\.se\)\. every invoice in the batch also goes to arkviet\.se, which receives no email\./,
    )
    // A blind copy is not: every member reads the proposal.
    expect((await stageWith({ invoice_email_bcc_addresses: ['arkiv@arkviet.se'] })).preview.compliance_warning).toBe(result.preview.compliance_warning)
  })

  it('says nothing about the domains when DNS gives no clear answer', async () => {
    vi.mocked(checkRecipientDomain).mockImplementation(async (domain) => ({ domain, status: 'unknown' }))
    const { supabase } = setup([draft(ID_A)])
    expect(((await call({ invoice_ids: [ID_A] }, supabase)) as { preview: Record<string, unknown> }).preview.compliance_warning).toBeUndefined()
  })

  it("prices a foreign draft in SEK, and leaves the batch's SEK total unknown when a draft has no rate", async () => {
    const eur = { total: 1000, currency: 'EUR', customer: { ...CUSTOMER, name: 'Utland GmbH' } }
    const priced = setup([draft(ID_A), draft(ID_B, { ...eur, total_sek: 11450, exchange_rate: 11.45 })])
    const withRate = (await call({ invoice_ids: [ID_A, ID_B] }, priced.supabase)) as { preview: Record<string, unknown> }
    expect(withRate.preview.total_sek).toBe(23950)

    // A rate lookup that failed when the draft was written: total_sek NULL
    // (or the column's default 0) and no exchange_rate. Never priced at its
    // foreign total: unknown, so only a person approves the batch.
    for (const unrated of [{ total_sek: null }, { total_sek: 0 }]) {
      const { supabase, findCall } = setup([draft(ID_A), draft(ID_B, { ...eur, ...unrated, exchange_rate: null })])
      const result = (await call({ invoice_ids: [ID_A, ID_B] }, supabase)) as { staged: boolean; preview: Record<string, unknown> }
      expect(result.staged).toBe(true)
      expect(result.preview.total_sek).toBeNull()
      expect(findCall('pending_operations', 'insert')).toBeDefined()
    }
  })

  it('says "Skicka" when the company does not book at issue', async () => {
    const { supabase, findCall } = setup([draft(ID_A)], { ...SETTINGS, defer_invoice_booking: true })

    await call({ invoice_ids: [ID_A] }, supabase)

    const row = findCall('pending_operations', 'insert')![0] as { title: string; preview_data?: Record<string, unknown> }
    expect(row.title).toBe('Skicka 1 kundfaktura med e-post')
  })

  it('kontantmetoden: says which drafts book at issue, only an EU sale (ML 7 kap. 29-30 §§)', async () => {
    const cash = { ...SETTINGS, accounting_method: 'cash' }
    const euSale = { vat_treatment: 'reverse_charge', vat_amount: 0, total: 10000, total_sek: 10000 }

    const domesticOnly = setup([draft(ID_A)], cash)
    const plain = (await call({ invoice_ids: [ID_A] }, domesticOnly.supabase)) as { preview: Record<string, unknown> }
    expect((domesticOnly.findCall('pending_operations', 'insert')![0] as { title: string }).title).toBe(
      'Skicka 1 kundfaktura med e-post',
    )
    expect(plain.preview).toMatchObject({ will_post_journal_entry: false, invoices: [{ invoice_id: ID_A, will_post_journal_entry: false }] })

    const mixed = setup([draft(ID_A), draft(ID_B, euSale)], cash)
    const result = (await call({ invoice_ids: [ID_A, ID_B] }, mixed.supabase)) as { preview: Record<string, unknown> }
    expect((mixed.findCall('pending_operations', 'insert')![0] as { title: string }).title).toBe(
      'Bokför och skicka 2 kundfakturor med e-post',
    )
    expect(result.preview).toMatchObject({
      will_post_journal_entry: true,
      invoices: [
        { invoice_id: ID_A, will_post_journal_entry: false },
        { invoice_id: ID_B, will_post_journal_entry: true },
      ],
    })
  })

  it('refuses the batch naming every draft at fault, and stages nothing', async () => {
    const { supabase, findCall } = setup([
      draft(ID_A, { status: 'sent', invoice_number: 'F-051' }),
      draft(ID_B, { customer: { ...CUSTOMER, email: '  ' } }),
    ])

    const error = await call({ invoice_ids: [ID_A, ID_B, '33333333-3333-4333-8333-333333333333'] }, supabase).catch(
      (e: unknown) => e,
    )

    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      issues: [
        { field: 'invoice_ids[0]', message: 'Fakturan är inget utkast.' },
        { field: 'invoice_ids[1]', message: 'Kunden saknar e-postadress.' },
        { field: 'invoice_ids[2]', message: 'Fakturan finns inte.' },
      ],
    })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('refuses the draft the approval would refuse: a currency with no payment account', async () => {
    const { supabase, findCall } = setup([draft(ID_A), draft(ID_B, { currency: 'EUR', total: 1000, total_sek: 11450, exchange_rate: 11.45 })], {
      ...SETTINGS,
      invoice_payment_accounts: null,
    })

    const error = await call({ invoice_ids: [ID_A, ID_B] }, supabase).catch((e: unknown) => e)

    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR',
      issues: [{ field: 'invoice_ids[1]', message: expect.stringContaining('inget bankkonto är valt för EUR') }],
    })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('refuses a credit note or a quote: those go one by one', async () => {
    const { supabase, findCall } = setup([
      draft(ID_A, { document_type: 'quote' }),
      draft(ID_B, { credited_invoice_id: '44444444-4444-4444-8444-444444444444', total: -500 }),
    ])

    const error = await call({ invoice_ids: [ID_A, ID_B] }, supabase).catch((e: unknown) => e)

    expect(error).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect((error as { issues: unknown[] }).issues).toHaveLength(2)
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('refuses an id that is not an invoice id before reading anything', async () => {
    const { supabase, tables } = setup([])

    await expect(call({ invoice_ids: [ID_A, 'F-051'] }, supabase)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(tables()).toEqual([])
  })

  it('refuses more than 30 drafts before reading anything', async () => {
    const { supabase, tables } = setup([])
    const ids = Array.from({ length: 31 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)

    await expect(call({ invoice_ids: ids }, supabase)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(tables()).toEqual([])
  })

  it('refuses when email cannot be sent at all', async () => {
    getEmailService.mockResolvedValue({ isConfigured: () => false })
    const { supabase, findCall } = setup([draft(ID_A)])

    await expect(call({ invoice_ids: [ID_A] }, supabase)).rejects.toMatchObject({ code: 'INVOICE_SEND_EMAIL_NOT_CONFIGURED' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })
})
