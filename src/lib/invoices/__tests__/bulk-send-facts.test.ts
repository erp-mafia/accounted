import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const isSandbox = vi.hoisted(() => vi.fn())
const hasCapability = vi.hoisted(() => vi.fn())
const emailConfigured = vi.hoisted(() => vi.fn())
const transport = vi.hoisted(() => vi.fn())
const permission = vi.hoisted(() => vi.fn())
const availability = vi.hoisted(() => vi.fn())
const connections = vi.hoisted(() => vi.fn())

vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: isSandbox }))
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability }))
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ isConfigured: emailConfigured }) }))
vi.mock('@/lib/invoices/peppol-transport', () => ({ getPeppolTransportAvailability: transport }))
vi.mock('@/lib/invoices/peppol-access', () => ({ checkPeppolSendPermission: permission }))
vi.mock('@/lib/digital-mailboxes/providers', () => ({ digitalMailboxAvailability: availability }))
vi.mock('@/lib/digital-mailboxes/connections', () => ({ listConnections: connections }))

import { loadBulkSendCompanyFacts, loadBulkSendInvoiceFacts } from '../bulk-send-facts'
import { planBulkSend } from '../bulk-send-plan'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never
const service = {} as SupabaseClient

const EMAIL_COPIES = { invoice_email_cc_addresses: ['kopia@example.test'], invoice_email_bcc_addresses: null }

function settings(order: unknown = ['peppol', 'email']) {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: { invoice_send_order: order, ...EMAIL_COPIES } })
  return mock
}

describe('loadBulkSendCompanyFacts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isSandbox.mockResolvedValue(false)
    hasCapability.mockResolvedValue(true)
    emailConfigured.mockReturnValue(true)
    transport.mockResolvedValue({ available: true, provider: 'connector' })
    permission.mockResolvedValue({ ok: true, remaining: 12 })
    availability.mockReturnValue({ kivra: { receive: true, send: true }, billo: { receive: false, send: true } })
    connections.mockResolvedValue([
      { provider: 'kivra', send_state: 'active', tenant_ref: 'tenant-1' },
      { provider: 'billo', send_state: 'off', tenant_ref: null },
    ])
  })

  it('reads what the editor picks its channel from: email, e-faktura sends left, the active mailboxes, the order', async () => {
    const { supabase } = settings()
    const facts = await loadBulkSendCompanyFacts({ supabase: supabase as never, service, companyId: 'company-1', role: 'owner', log })
    expect(facts).toEqual({
      canEmail: true,
      isSandbox: false,
      peppol: { remainingSends: 12 },
      mailboxProviders: ['kivra'],
      sendOrder: ['peppol', 'email'],
      sendsIssued: true,
      emailCopies: expect.objectContaining(EMAIL_COPIES),
    })
  })

  it('offers the invoicing role only the ways its routes reach: e-post for its drafts, nothing issued', async () => {
    const { supabase } = settings()
    const facts = await loadBulkSendCompanyFacts({ supabase: supabase as never, service, companyId: 'company-1', role: 'invoicer', log })
    expect(facts).toEqual({
      canEmail: true,
      isSandbox: false,
      peppol: null,
      mailboxProviders: [],
      sendOrder: ['peppol', 'email'],
      sendsIssued: false,
      emailCopies: expect.objectContaining(EMAIL_COPIES),
    })
    expect(permission).not.toHaveBeenCalled()
    expect(connections).not.toHaveBeenCalled()
  })

  it('sends nothing out from the sandbox', async () => {
    isSandbox.mockResolvedValue(true)
    const { supabase } = settings()
    const facts = await loadBulkSendCompanyFacts({ supabase: supabase as never, service, companyId: 'company-1', role: 'owner', log })
    expect(facts).toMatchObject({ canEmail: false, isSandbox: true, peppol: null, mailboxProviders: [] })
    expect(permission).not.toHaveBeenCalled()
  })

  it('reads a used-up cap as no sends left, and no access or no access point as no e-faktura', async () => {
    permission.mockResolvedValue({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED' })
    expect((await loadBulkSendCompanyFacts({ supabase: settings().supabase as never, service, companyId: 'company-1', role: 'owner', log })).peppol).toEqual({
      remainingSends: 0,
    })
    permission.mockResolvedValue({ ok: false, code: 'PEPPOL_ACCESS_REQUIRED' })
    expect((await loadBulkSendCompanyFacts({ supabase: settings().supabase as never, service, companyId: 'company-1', role: 'owner', log })).peppol).toBeNull()
    transport.mockResolvedValue({ available: false, provider: null, reason: 'provider_selection_required' })
    expect((await loadBulkSendCompanyFacts({ supabase: settings().supabase as never, service, companyId: 'company-1', role: 'owner', log })).peppol).toBeNull()
  })

  it('offers no way whose read failed, and email only with the plan and a configured service', async () => {
    transport.mockRejectedValue(new Error('boom'))
    connections.mockRejectedValue(new Error('boom'))
    emailConfigured.mockReturnValue(false)
    const facts = await loadBulkSendCompanyFacts({ supabase: settings().supabase as never, service, companyId: 'company-1', role: 'owner', log })
    expect(facts).toMatchObject({ canEmail: false, peppol: null, mailboxProviders: [] })
  })
})

describe('loadBulkSendInvoiceFacts', () => {
  it("reads the company's invoices among the ids with their customers' ways, and no history for drafts", async () => {
    const mock = createQueuedMockSupabase()
    const serviceMock = createQueuedMockSupabase()
    const rows = [{ id: 'inv-1', status: 'draft', customer: { email: 'a@example.test', invoice_send_way: 'peppol' } }]
    mock.enqueue({ data: rows })
    await expect(loadBulkSendInvoiceFacts(mock.supabase as never, serviceMock.supabase as never, 'company-1', ['inv-1'])).resolves.toEqual(rows)
    expect(mock.findCall('invoices', 'eq')).toEqual(['company_id', 'company-1'])
    expect(mock.findCall('invoices', 'in')).toEqual(['id', ['inv-1']])
    expect(serviceMock.calls).toHaveLength(0)
  })

  it('adds what Accounted already delivered of an issued invoice: emails, a submitted e-faktura, mailbox sends', async () => {
    const mock = createQueuedMockSupabase()
    const serviceMock = createQueuedMockSupabase()
    mock.enqueue({
      data: [
        { id: 'draft-1', status: 'draft', customer: null },
        { id: 'sent-1', status: 'sent', customer: null },
        { id: 'sent-2', status: 'overdue', customer: null },
      ],
    })
    serviceMock.enqueue({
      data: [
        { invoice_id: 'sent-1', channel: 'email', status: 'sent', sent_at: '2026-11-03T09:00:00Z' },
        { invoice_id: 'sent-2', channel: 'manual', status: 'marked_sent', sent_at: '2026-11-04T09:00:00Z' },
      ],
    })
    serviceMock.enqueue({
      data: [
        { invoice_id: 'sent-1', status: 'failed', provider_submission_id: 'sub-1' },
        { invoice_id: 'sent-2', status: 'failed', provider_submission_id: 'sub-2' },
        { invoice_id: 'sent-2', status: 'submission_accepted', provider_submission_id: 'sub-3' },
      ],
    })
    serviceMock.enqueue({
      data: [
        { invoice_id: 'sent-2', provider: 'kivra', status: 'failed' },
        { invoice_id: 'sent-1', provider: 'billo', status: 'sent' },
      ],
    })

    const facts = await loadBulkSendInvoiceFacts(mock.supabase as never, serviceMock.supabase as never, 'company-1', ['draft-1', 'sent-1', 'sent-2'])

    expect(facts[0]).toEqual({ id: 'draft-1', status: 'draft', customer: null })
    expect(facts[1]).toMatchObject({
      emailDeliveries: [{ invoice_id: 'sent-1', channel: 'email', status: 'sent', sent_at: '2026-11-03T09:00:00Z' }],
      peppolDelivered: false,
      mailboxSent: ['billo'],
    })
    expect(facts[2]).toMatchObject({ peppolDelivered: true, mailboxSent: [] })
    // The history as the copy send reads it (list_invoice_delivery_summaries), with what its rule needs.
    expect(serviceMock.findCall('invoice_deliveries', 'select')?.[0]).toContain('document_attachment_id')
    expect(serviceMock.findCall('invoice_deliveries', 'neq')).toEqual(['status', 'preparing'])
    expect(serviceMock.findCall('invoice_deliveries', 'order')).toEqual(['created_at', { ascending: false }])
    for (const column of ['invoice_number', 'journal_entry_id', 'created_at', 'items:invoice_items(id)']) {
      expect(String(mock.findCall('invoices', 'select')?.[0]), column).toContain(column)
    }
    for (const table of ['invoice_deliveries', 'peppol_deliveries', 'digital_mailbox_dispatches']) {
      expect(serviceMock.findCall(table, 'eq'), table).toEqual(['company_id', 'company-1'])
      expect(serviceMock.findCall(table, 'in'), table).toEqual(['invoice_id', ['sent-1', 'sent-2']])
    }
  })

  it('leaves out a self-billed invoice: the customer issued it, so Accounted sends it no way at all', async () => {
    const mock = createQueuedMockSupabase()
    const serviceMock = createQueuedMockSupabase()
    mock.enqueue({
      data: [
        {
          id: 'self-billed-1',
          status: 'sent',
          document_type: 'invoice',
          credited_invoice_id: null,
          total: 1250,
          currency: 'SEK',
          is_self_billed: true,
          customer: {
            email: 'ekonomi@kund.example',
            invoice_send_way: 'kivra',
            customer_type: 'swedish_business',
            org_number: '556677-8899',
          },
        },
      ],
    })
    serviceMock.enqueue({ data: [] })
    serviceMock.enqueue({ data: [] })
    serviceMock.enqueue({ data: [] })

    const facts = await loadBulkSendInvoiceFacts(mock.supabase as never, serviceMock.supabase as never, 'company-1', ['self-billed-1'])
    const steps = planBulkSend(['self-billed-1'], facts, {
      canEmail: true,
      isSandbox: false,
      peppol: { remainingSends: null },
      mailboxProviders: ['kivra'],
      sendOrder: null,
      sendsIssued: true,
    })

    expect(steps).toEqual([{ id: 'self-billed-1', action: 'skip', reason: 'not_sendable', way: null }])
    expect(String(mock.findCall('invoices', 'select')?.[0])).toContain('is_self_billed')
  })

  it('throws when a read fails: nothing is planned without knowing what already went out', async () => {
    const mock = createQueuedMockSupabase()
    const serviceMock = createQueuedMockSupabase()
    mock.enqueue({ error: { message: 'down' } })
    await expect(loadBulkSendInvoiceFacts(mock.supabase as never, serviceMock.supabase as never, 'company-1', ['inv-1'])).rejects.toThrow('down')

    mock.enqueue({ data: [{ id: 'sent-1', status: 'sent', customer: null }] })
    serviceMock.enqueue({ data: [] })
    serviceMock.enqueue({ error: { message: 'peppol down' } })
    serviceMock.enqueue({ data: [] })
    await expect(loadBulkSendInvoiceFacts(mock.supabase as never, serviceMock.supabase as never, 'company-1', ['sent-1'])).rejects.toThrow('peppol down')
  })
})
