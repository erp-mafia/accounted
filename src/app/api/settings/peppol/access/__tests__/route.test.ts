import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()
const service = createQueuedMockSupabase()
const requireAuthMock = vi.fn()
const sendEmailMock = vi.fn()
const isConfiguredMock = vi.fn()
const logErrorMock = vi.hoisted(() => vi.fn())
const planRuleMock = vi.hoisted(() => vi.fn())
const paysMock = vi.hoisted(() => vi.fn())
const addonMock = vi.hoisted(() => vi.fn())
const usageRequestMock = vi.hoisted(() => vi.fn())
const usageAskMock = vi.hoisted(() => vi.fn())
const memberEmailMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => service.supabase,
}))
vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({
    sendEmail: (...args: unknown[]) => sendEmailMock(...args),
    isConfigured: () => isConfiguredMock(),
  }),
}))
vi.mock('@/lib/invoices/peppol-plan-rule', () => ({
  applyPeppolPlanRule: (...args: unknown[]) => planRuleMock(...args),
  peppolCompanyPays: (...args: unknown[]) => paysMock(...args),
  peppolAddonSatisfied: (...args: unknown[]) => addonMock(...args),
}))
vi.mock('@/lib/usage/requests', () => ({
  requestMoreUsage: (...args: unknown[]) => usageRequestMock(...args),
  askForMoreUsage: (...args: unknown[]) => usageAskMock(...args),
}))
vi.mock('@/lib/notifications/member-email', () => ({
  resolveMemberEmail: (...args: unknown[]) => memberEmailMock(...args),
}))
vi.mock('@/lib/email/brand-sender', () => ({
  getSenderForCompany: vi.fn().mockResolvedValue({ fromName: null, fromAddress: null, replyTo: null, brand: null }),
  getBaseUrlForBrand: () => 'https://app.example.test',
}))
vi.mock('@/lib/logger', () => {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: logErrorMock,
    child: (): unknown => logger,
  }
  return { createLogger: () => logger }
})

import { POST } from '../route'

const user = { id: 'user-1', email: 'owner@example.test' }
const companySettings = { company_name: 'Kund AB', org_number: '556677-8899', entity_type: 'aktiebolag' }
const enabledRow = (extra: Record<string, unknown> = {}) => ({
  company_id: 'company-1',
  status: 'enabled',
  max_sends: 10,
  receive_enabled: true,
  requested_at: '2026-08-21T15:00:00.000Z',
  requested_by: 'user-1',
  request_note: 'Vi fakturerar Region Skåne',
  enabled_at: '2026-08-21T15:00:01.000Z',
  enabled_by: 'automatic: paid plan',
  disabled_at: null,
  note: null,
  created_at: '2026-08-21T15:00:00.000Z',
  updated_at: '2026-08-21T15:00:01.000Z',
  ...extra,
})
const requestedRow = {
  company_id: 'company-1',
  status: 'requested',
  max_sends: null,
  receive_enabled: false,
  requested_at: '2026-08-21T15:00:00.000Z',
  requested_by: 'user-1',
  request_note: null,
  enabled_at: null,
  enabled_by: null,
  disabled_at: null,
  note: null,
  created_at: '2026-08-21T15:00:00.000Z',
  updated_at: '2026-08-21T15:00:00.000Z',
}

describe('POST /api/settings/peppol/access', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    service.reset()
    isConfiguredMock.mockReturnValue(true)
    sendEmailMock.mockResolvedValue({ success: true })
    planRuleMock.mockResolvedValue({ enabled: [], paused: [], failed: [] })
    paysMock.mockResolvedValue(false)
    // Part of the plan unless a test says otherwise: the add-on cases set it false.
    addonMock.mockResolvedValue(true)
    // Stored and mailed, not opened, unless a test says the company has a payer.
    usageRequestMock.mockResolvedValue({ ok: true, data: { request_id: 'r1', created_at: '2026-12-07T10:00:00.000Z', opened: false }, created: true })
    memberEmailMock.mockResolvedValue('owner@example.test')
    requireAuthMock.mockResolvedValue({ user, supabase: mockSupabase, error: null })
  })

  function post(body: unknown = {}) {
    return POST(createMockRequest('/api/settings/peppol/access', { method: 'POST', body }), createMockRouteParams({}))
  }

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await post()).status).toBe(401)
  })

  it('rejects an oversized note', async () => {
    const response = await post({ note: 'x'.repeat(2001) })
    expect(response.status).toBe(400)
  })

  it('refuses the sandbox', async () => {
    enqueue({ data: { is_sandbox: true }, error: null })
    const response = await post()
    expect(response.status).toBe(403)
    expect((await response.json()).error.code).toBe('PEPPOL_SANDBOX_NOT_ALLOWED')
  })

  it('switches Peppol on at once for a paying company, with its receiving choice, and mails nobody', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })                         // sandbox check
    enqueue({ data: companySettings, error: null })                               // company settings
    service.enqueue({ data: null, error: null })                                  // no access row
    service.enqueue({ data: requestedRow, error: null })                          // upsert
    service.enqueue({ data: enabledRow(), error: null })                          // summary read
    service.enqueue({ data: null, error: null, count: 0 })                        // sends this month
    service.enqueue({ data: null, error: null, count: 0 })
    planRuleMock.mockResolvedValue({ enabled: ['company-1'], paused: [], failed: [] })

    const response = await post({ note: 'Vi fakturerar Region Skåne', wants_receiving: true })
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.data.access).toMatchObject({ status: 'enabled', send_enabled: true, receive_enabled: true, max_sends: 10 })
    expect(body.data.plan_required).toBe(false)
    expect(planRuleMock).toHaveBeenCalledWith({ service: service.supabase, companyIds: ['company-1'] })
    expect(sendEmailMock).not.toHaveBeenCalled()
    const upsert = service.calls.find((c) => c.method === 'upsert')?.args[0] as Record<string, unknown>
    expect(upsert).toMatchObject({ request_note: 'Vi fakturerar Region Skåne', receive_enabled: true })
  })

  it('keeps the request of a company without a paid plan, says so, and mails the person who asked', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    service.enqueue({ data: null, error: null })                                  // no access row
    service.enqueue({ data: requestedRow, error: null })                          // upsert
    service.enqueue({ data: requestedRow, error: null })                          // summary read

    const response = await post()
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.data.access).toMatchObject({ status: 'requested', send_enabled: false })
    expect(body.data.plan_required).toBe(true)
    expect(memberEmailMock).toHaveBeenCalledWith(service.supabase, 'company-1', 'user-1')
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const mail = sendEmailMock.mock.calls[0][0] as { to: string; subject: string; text: string; html: string; idempotencyKey: string }
    expect(mail.to).toBe('owner@example.test')
    expect(mail.subject).toBe('Peppol kräver ett betalt abonnemang')
    expect(mail.text).toContain('Kund AB')
    expect(mail.text).toContain('https://app.example.test/settings/billing')
    expect(mail.html).toContain('https://app.example.test/settings/billing')
    expect(mail.idempotencyKey).toBe('peppol_plan_required:company-1:user-1')
  })

  it('opens the add-on with the order of a company with a payer: Peppol is on when it answers', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    const newRow = { ...requestedRow, included_in_plan: false }
    service.enqueue({ data: null, error: null })                                  // no access row
    service.enqueue({ data: newRow, error: null })                                // upsert
    service.enqueue({ data: newRow, error: null })                                // summary read: the add-on is not open yet
    service.enqueue({ data: enabledRow({ included_in_plan: false }), error: null }) // summary read after the add-on opened
    service.enqueue({ data: null, error: null, count: 0 })                        // sends this month
    service.enqueue({ data: null, error: null, count: 0 })
    paysMock.mockResolvedValue(true)
    addonMock.mockResolvedValue(false)
    usageRequestMock.mockResolvedValue({ ok: true, data: { request_id: 'r1', created_at: '2026-12-07T10:00:00.000Z', opened: true }, created: true })

    const response = await post()
    const body = await response.json()

    expect(response.status).toBe(201)
    // The settings page states the price beside the button, so its order may open the add-on.
    expect(usageRequestMock).toHaveBeenCalledTimes(1)
    expect(usageRequestMock.mock.calls[0][2]).toEqual({ kind: 'peppol_addon', message: null })
    expect(usageAskMock).not.toHaveBeenCalled()
    expect(body.data.access).toMatchObject({ status: 'enabled', send_enabled: true })
    expect(body.data).toMatchObject({ plan_required: false, addon_required: false })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('keeps the order of a company whose add-on did not open with it: said so, support asked to open it', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    const newRow = { ...requestedRow, included_in_plan: false }
    service.enqueue({ data: null, error: null })                                  // no access row
    service.enqueue({ data: newRow, error: null })                                // upsert
    service.enqueue({ data: newRow, error: null })                                // summary read
    paysMock.mockResolvedValue(true)
    addonMock.mockResolvedValue(false)

    const response = await post()
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.data.access).toMatchObject({ status: 'requested', send_enabled: false })
    expect(body.data).toMatchObject({ plan_required: false, addon_required: true })
    // The summary's own choice reaches the add-on rule: a new row is not part of the plan.
    expect(addonMock).toHaveBeenCalledWith(service.supabase, 'company-1', false)
    expect(usageRequestMock).toHaveBeenCalledTimes(1)
    expect(usageRequestMock.mock.calls[0][1]).toMatchObject({ companyId: 'company-1', userId: 'user-1', email: 'owner@example.test' })
    expect(usageRequestMock.mock.calls[0][2]).toEqual({ kind: 'peppol_addon', message: null })
    // The person who asked is not mailed: the plan is there, the add-on is support's.
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('tells a company with neither a plan nor the add-on both, in the mail too', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    const newRow = { ...requestedRow, included_in_plan: false }
    service.enqueue({ data: null, error: null })
    service.enqueue({ data: newRow, error: null })
    service.enqueue({ data: newRow, error: null })
    addonMock.mockResolvedValue(false)

    const response = await post()
    const body = await response.json()

    expect(body.data).toMatchObject({ plan_required: true, addon_required: true })
    expect(usageRequestMock).toHaveBeenCalledTimes(1)
    const mail = sendEmailMock.mock.calls[0][0] as { text: string }
    expect(mail.text).toContain('tillägg')
    expect(mail.text).toContain('49,00 kr i månaden')
  })

  it('still answers the order when support cannot be mailed: the request stands', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    const newRow = { ...requestedRow, included_in_plan: false }
    service.enqueue({ data: null, error: null })
    service.enqueue({ data: newRow, error: null })
    service.enqueue({ data: newRow, error: null })
    paysMock.mockResolvedValue(true)
    addonMock.mockResolvedValue(false)
    usageRequestMock.mockRejectedValue(new Error('mail down'))

    const response = await post()
    expect(response.status).toBe(201)
    expect((await response.json()).data.addon_required).toBe(true)
  })

  it('still answers the request when the mail fails: the page says the same', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    service.enqueue({ data: null, error: null })
    service.enqueue({ data: requestedRow, error: null })
    service.enqueue({ data: requestedRow, error: null })
    sendEmailMock.mockRejectedValue(new Error('provider down'))

    const response = await post()
    expect(response.status).toBe(201)
    expect((await response.json()).data.plan_required).toBe(true)
  })

  it('refuses again a company the operators switched off', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    service.enqueue({ data: { ...requestedRow, status: 'disabled', disabled_at: '2026-11-14T10:00:00.000Z' }, error: null })

    const response = await post()
    expect(response.status).toBe(403)
    expect((await response.json()).error.code).toBe('PEPPOL_ACCESS_DISABLED')
    expect(service.calls.some((c) => c.method === 'upsert')).toBe(false)
    expect(planRuleMock).not.toHaveBeenCalled()
  })

  it('refuses a sole trader without its own GLN: nothing recorded, nobody mailed', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })                         // sandbox check
    enqueue({ data: { company_name: 'Firma', org_number: '800101-1231', entity_type: 'enskild_firma' }, error: null })

    const response = await post({ wants_receiving: true })
    expect(response.status).toBe(422)
    expect((await response.json()).error.code).toBe('PEPPOL_SENDER_GLN_REQUIRED')
    expect(service.calls.some((c) => c.method === 'upsert')).toBe(false)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses an enskild firma by its legal form even when the stored number is not personnummer-shaped', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: { company_name: 'Firma', org_number: '198001011231', entity_type: 'enskild_firma' }, error: null })

    const response = await post()
    expect(response.status).toBe(422)
    expect((await response.json()).error.code).toBe('PEPPOL_SENDER_GLN_REQUIRED')
    expect(service.calls.some((c) => c.method === 'upsert')).toBe(false)
  })

  it('switches sending on for a sole trader with its own GLN', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: { company_name: 'Firma', org_number: '800101-1231', entity_type: 'enskild_firma', peppol_gln: '7300010000001' }, error: null })
    service.enqueue({ data: null, error: null })                                  // no access row
    service.enqueue({ data: requestedRow, error: null })                          // upsert
    service.enqueue({ data: enabledRow({ receive_enabled: false }), error: null }) // summary read
    service.enqueue({ data: null, error: null, count: 0 })                        // sends this month
    service.enqueue({ data: null, error: null, count: 0 })
    planRuleMock.mockResolvedValue({ enabled: ['company-1'], paused: [], failed: [] })

    const response = await post()
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.data.access).toMatchObject({ status: 'enabled', send_enabled: true, receive_enabled: false })
    const upsert = service.calls.find((c) => c.method === 'upsert')?.args[0] as Record<string, unknown>
    expect(upsert).toMatchObject({ receive_enabled: false })
  })

  it('refuses receiving for a sole trader with a GLN: it cannot register, so nothing is recorded', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: { company_name: 'Firma', org_number: '800101-1231', entity_type: 'enskild_firma', peppol_gln: '7300010000001' }, error: null })

    const response = await post({ wants_receiving: true })
    expect(response.status).toBe(422)
    expect((await response.json()).error.code).toBe('PEPPOL_REGISTRATION_PERSONAL_NUMBER')
    expect(service.calls.some((c) => c.method === 'upsert')).toBe(false)
  })

  it('refuses a company without settings as missing an organisation number', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: null, error: null })

    const response = await post()
    expect(response.status).toBe(422)
    expect((await response.json()).error.code).toBe('PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED')
    expect(service.calls.some((c) => c.method === 'upsert')).toBe(false)
  })

  it('answers a failed settings read as a server error and records nothing', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })

    const response = await post({ wants_receiving: true })
    expect(response.status).toBe(503) // a statement timeout is transient
    expect(service.calls.some((c) => c.method === 'upsert')).toBe(false)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('is idempotent for a repeated request (no second e-mail) and 409 when already enabled', async () => {
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    service.enqueue({ data: requestedRow, error: null })
    service.enqueue({ data: requestedRow, error: null })
    const again = await post()
    expect(again.status).toBe(200)
    expect((await again.json()).data.plan_required).toBe(true)
    expect(sendEmailMock).not.toHaveBeenCalled()

    reset(); service.reset()
    enqueue({ data: { is_sandbox: false }, error: null })
    enqueue({ data: companySettings, error: null })
    service.enqueue({ data: { ...requestedRow, status: 'enabled', enabled_at: '2026-08-21T16:00:00.000Z' }, error: null })
    const enabled = await post()
    expect(enabled.status).toBe(409)
    expect((await enabled.json()).error.code).toBe('PEPPOL_ACCESS_ALREADY_ENABLED')
  })
})
