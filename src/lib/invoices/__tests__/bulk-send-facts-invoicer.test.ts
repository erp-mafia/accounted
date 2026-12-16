import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: vi.fn().mockResolvedValue(false) }))
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ isConfigured: () => true }) }))
// A company that pays emails without a limit whatever its grants say; these companies do not pay.
vi.mock('@/lib/usage/paying', () => ({ readCompanyPays: vi.fn().mockResolvedValue(false) }))

import { loadBulkSendCompanyFacts } from '../bulk-send-facts'
import { planBulkSend } from '../bulk-send-plan'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const DRAFT = '22222222-2222-4222-8222-222222222222'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

/**
 * The plan's email sending, read with the real entitlement gate. GET
 * /api/invoices/send-plan is a `session` route for the invoicing role, so its
 * client is the person's own session, and that session reads no plan rows:
 * company_capability_grant_rows refuses it, because caller_is_company_member
 * leaves the role out (user_company_ids, 20261027130000). The dashboard
 * layout reads the plan for that role through a company-scoped client for
 * the same reason.
 */
describe('loadBulkSendCompanyFacts: the email plan and the free emails', () => {
  it("reads the plan the invoicing role works under, so the role's drafts are planned by e-post", async () => {
    const session = createQueuedMockSupabase()
    session.enqueue({ data: { invoice_send_order: null } })
    session.enqueue({ error: { code: '42501', message: `unauthorized: caller is not a member of company ${COMPANY}` } })
    const service = createQueuedMockSupabase()
    service.enqueue({ data: [{ capability_key: 'email_send', expires_at: null, source: 'stripe', team_id: null }] })
    service.enqueue({ data: null })

    const company = await loadBulkSendCompanyFacts({
      supabase: session.supabase as unknown as SupabaseClient,
      service: service.supabase as unknown as SupabaseClient,
      companyId: COMPANY,
      role: 'invoicer',
      log,
    })
    const steps = planBulkSend(
      [DRAFT],
      [{ id: DRAFT, status: 'draft', document_type: 'invoice', currency: 'SEK', customer: { email: 'kund@example.test' } }],
      company,
    )

    expect(steps).toEqual([{ id: DRAFT, action: 'issue', way: 'email' }])
    expect(company.canEmail).toBe(true)
  })

  it('offers email to a company without the plan while the month\'s free emails last', async () => {
    const session = createQueuedMockSupabase()
    session.enqueue({ data: { invoice_send_order: null } })
    const service = createQueuedMockSupabase()
    service.enqueue({ data: [] }) // no email_send grant
    service.enqueue({ data: { sent: 24 } }) // company_free_email_months: 24 of 25 sent this month

    const company = await loadBulkSendCompanyFacts({
      supabase: session.supabase as unknown as SupabaseClient,
      service: service.supabase as unknown as SupabaseClient,
      companyId: COMPANY,
      role: 'owner',
      log,
    })

    expect(company.canEmail).toBe(true)
  })

  it('offers no email once the month\'s free emails are sent', async () => {
    const session = createQueuedMockSupabase()
    session.enqueue({ data: { invoice_send_order: null } })
    const service = createQueuedMockSupabase()
    service.enqueue({ data: [] })
    service.enqueue({ data: { sent: 25 } })

    const company = await loadBulkSendCompanyFacts({
      supabase: session.supabase as unknown as SupabaseClient,
      service: service.supabase as unknown as SupabaseClient,
      companyId: COMPANY,
      role: 'owner',
      log,
    })

    expect(company.canEmail).toBe(false)
  })
})
