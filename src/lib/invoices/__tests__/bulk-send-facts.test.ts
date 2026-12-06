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

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never
const service = {} as SupabaseClient

function settings(order: unknown = ['peppol', 'email']) {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: { invoice_send_order: order } })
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
    const facts = await loadBulkSendCompanyFacts({ supabase, service, companyId: 'company-1', log })
    expect(facts).toEqual({
      canEmail: true,
      isSandbox: false,
      peppol: { remainingSends: 12 },
      mailboxProviders: ['kivra'],
      sendOrder: ['peppol', 'email'],
    })
  })

  it('sends nothing out from the sandbox', async () => {
    isSandbox.mockResolvedValue(true)
    const { supabase } = settings()
    const facts = await loadBulkSendCompanyFacts({ supabase, service, companyId: 'company-1', log })
    expect(facts).toMatchObject({ canEmail: false, isSandbox: true, peppol: null, mailboxProviders: [] })
    expect(permission).not.toHaveBeenCalled()
  })

  it('reads a used-up cap as no sends left, and no access or no access point as no e-faktura', async () => {
    permission.mockResolvedValue({ ok: false, code: 'PEPPOL_SEND_LIMIT_REACHED' })
    expect((await loadBulkSendCompanyFacts({ supabase: settings().supabase, service, companyId: 'company-1', log })).peppol).toEqual({
      remainingSends: 0,
    })
    permission.mockResolvedValue({ ok: false, code: 'PEPPOL_ACCESS_REQUIRED' })
    expect((await loadBulkSendCompanyFacts({ supabase: settings().supabase, service, companyId: 'company-1', log })).peppol).toBeNull()
    transport.mockResolvedValue({ available: false, provider: null, reason: 'provider_selection_required' })
    expect((await loadBulkSendCompanyFacts({ supabase: settings().supabase, service, companyId: 'company-1', log })).peppol).toBeNull()
  })

  it('offers no way whose read failed, and email only with the plan and a configured service', async () => {
    transport.mockRejectedValue(new Error('boom'))
    connections.mockRejectedValue(new Error('boom'))
    emailConfigured.mockReturnValue(false)
    const facts = await loadBulkSendCompanyFacts({ supabase: settings().supabase, service, companyId: 'company-1', log })
    expect(facts).toMatchObject({ canEmail: false, peppol: null, mailboxProviders: [] })
  })
})

describe('loadBulkSendInvoiceFacts', () => {
  it("reads the company's invoices among the ids with their customers' ways", async () => {
    const mock = createQueuedMockSupabase()
    const rows = [{ id: 'inv-1', status: 'draft', customer: { email: 'a@example.test', invoice_send_way: 'peppol' } }]
    mock.enqueue({ data: rows })
    await expect(loadBulkSendInvoiceFacts(mock.supabase, 'company-1', ['inv-1'])).resolves.toEqual(rows)
    expect(mock.findCall('invoices', 'eq')).toEqual(['company_id', 'company-1'])
    expect(mock.findCall('invoices', 'in')).toEqual(['id', ['inv-1']])
  })

  it('throws when the read fails', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ error: { message: 'down' } })
    await expect(loadBulkSendInvoiceFacts(mock.supabase, 'company-1', ['inv-1'])).rejects.toThrow('down')
  })
})
