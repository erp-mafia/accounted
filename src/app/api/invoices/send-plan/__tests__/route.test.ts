import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({}) }))
const companyFacts = vi.hoisted(() => vi.fn())
const invoiceFacts = vi.hoisted(() => vi.fn())
vi.mock('@/lib/invoices/bulk-send-facts', () => ({
  loadBulkSendCompanyFacts: companyFacts,
  loadBulkSendInvoiceFacts: invoiceFacts,
}))

import { GET } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'

function authed(role?: string) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  // The role read (company_members) the plan asks before its facts.
  if (role) enqueue({ data: { role } })
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null } as never)
}

function plan(ids: string, peppolPlanned?: string) {
  return GET(
    createMockRequest('/api/invoices/send-plan', {
      searchParams: { ids, ...(peppolPlanned !== undefined ? { peppol_planned: peppolPlanned } : {}) },
    }),
    { params: Promise.resolve({}) },
  )
}

describe('GET /api/invoices/send-plan', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    companyFacts.mockResolvedValue({
      canEmail: true,
      isSandbox: false,
      peppol: { remainingSends: null },
      mailboxProviders: [],
      sendOrder: null,
      sendsIssued: true,
    })
  })

  it('returns 401 when unauthenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase: null,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never)
    const response = await plan(A)
    expect(response.status).toBe(401)
    expect(invoiceFacts).not.toHaveBeenCalled()
  })

  it.each([
    ['no ids', ''],
    ['an id that is not a uuid', `${A},not-a-uuid`],
    ['more ids than one read takes', Array.from({ length: 101 }, (_, i) => `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`).join(',')],
    ['a negative e-faktura count', A, '-1'],
  ])('returns 400 for %s', async (_label, ids, peppolPlanned?: string) => {
    authed()
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await plan(ids, peppolPlanned))
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(invoiceFacts).not.toHaveBeenCalled()
  })

  it('answers each ticked invoice the way it goes, in the order given, and an id outside the company as not found', async () => {
    authed()
    invoiceFacts.mockResolvedValue([
      {
        id: A,
        status: 'draft',
        document_type: 'invoice',
        total: 100,
        currency: 'SEK',
        customer: { email: 'a@example.test', customer_type: 'swedish_business', org_number: '556677-8899', invoice_send_way: 'peppol' },
      },
      { id: B, status: 'draft', document_type: 'invoice', total: 100, currency: 'SEK', customer: { email: 'b@example.test' } },
    ])

    const { status, body } = await parseJsonResponse<{ data: { steps: unknown[] } }>(await plan(`${B},${A},${C},${A}`))

    expect(status).toBe(200)
    expect(body.data.steps).toEqual([
      { id: B, action: 'issue', way: 'email' },
      { id: A, action: 'issue', way: 'peppol' },
      { id: C, action: 'skip', reason: 'not_found', way: null },
    ])
    // The company's invoices only, read once per distinct id.
    expect(invoiceFacts).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'company-1', [B, A, C])
  })

  it.each([
    ['owner', ['exmaple.se', 'byran.se', 'arkviet.se']],
    // A blind copy is named only to those who see them.
    ['member', ['exmaple.se', 'byran.se']],
  ])("names the domains each invoice's email goes to, as the %s may see them", async (role, domains) => {
    authed(role)
    companyFacts.mockResolvedValue({
      canEmail: true, isSandbox: false, peppol: null, mailboxProviders: [], sendOrder: null, sendsIssued: true,
      emailCopies: { invoice_email_cc_addresses: ['kopia@byran.se'], invoice_email_bcc_addresses: ['arkiv@arkviet.se'] },
    })
    invoiceFacts.mockResolvedValue([
      { id: A, status: 'draft', document_type: 'invoice', total: 100, currency: 'SEK', customer: { email: 'a@Exmaple.se' } },
      { id: B, status: 'draft', document_type: 'invoice', total: 100, currency: 'SEK', customer: null },
    ])

    const { body } = await parseJsonResponse<{ data: { mail_domains: unknown } }>(await plan(`${A},${B}`))

    expect(body.data.mail_domains).toEqual({ [A]: domains })
  })

  it("plans for the person's role and counts down the e-fakturor earlier slices planned", async () => {
    authed('invoicer')
    companyFacts.mockResolvedValue({
      canEmail: true,
      isSandbox: false,
      peppol: { remainingSends: 1 },
      mailboxProviders: [],
      sendOrder: null,
      sendsIssued: true,
    })
    invoiceFacts.mockResolvedValue([
      {
        id: A,
        status: 'draft',
        document_type: 'invoice',
        total: 100,
        currency: 'SEK',
        customer: { email: 'a@example.test', customer_type: 'swedish_business', org_number: '556677-8899', invoice_send_way: 'peppol' },
      },
    ])

    const { status, body } = await parseJsonResponse<{ data: { steps: unknown[] } }>(await plan(A, '1'))

    expect(status).toBe(200)
    expect(companyFacts).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', role: 'invoicer' }))
    // The one e-faktura left was planned by an earlier slice: this draft goes by e-post.
    expect(body.data.steps).toEqual([{ id: A, action: 'issue', way: 'email' }])
  })
})
