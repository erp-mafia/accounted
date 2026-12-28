import { sendingNotActiveRefusal } from '@/lib/digital-mailboxes/sending-not-active'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Every plan emails; the month's free emails have their own tests (lib/usage).
const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
} from '@/tests/helpers'

// The route is wrapped in withRouteContext (auth via requireAuth, company via
// getActiveCompanyId, write gate via requireWritePermission) - mock those.
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  getCompanyDisplayName: vi.fn().mockResolvedValue('Ny Firma AB'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/email/service', () => ({ getEmailService: vi.fn() }))
// The sandbox guard issues a company_settings query at the top of the route;
// short-circuit it in tests since the queued mock-supabase is shaped for the
// route's existing fetch chain, not an extra pre-flight read. Mirrors the same
// mock on the sibling /api/invoices/[id]/send route.
// The rules moved into lib/salary/payslips/send.ts, which asks
// isSandboxCompany / hasCapability; the route maps a refusal to the same
// sandbox and capability envelopes as before (the real response builders).
vi.mock('@/lib/sandbox/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sandbox/guard')>()),
  guardSandbox: vi.fn().mockResolvedValue(null),
  isSandboxCompany: vi.fn().mockResolvedValue(false),
}))

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  requireCapability: vi.fn().mockResolvedValue(null),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/branding/service', () => ({
  getBranding: () => ({ appUrl: 'https://app.example.test' }),
}))
const brandSenderMock = vi.hoisted(() => ({
  getSenderForCompany: vi.fn(),
  getBaseUrlForBrand: vi.fn(),
}))
vi.mock('@/lib/email/brand-sender', () => brandSenderMock)
vi.mock('@/lib/salary/payslips/links', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/salary/payslips/links')>()
  return {
    ...actual,
    rotateLinkForEmployee: vi.fn(),
  }
})

const mailboxMock = vi.hoisted(() => ({
  payslipMailboxBlock: vi.fn(),
  deliverPayslipsToMailbox: vi.fn(),
}))
vi.mock('@/lib/salary/payslips/send-digital-mailbox', () => mailboxMock)
const usageGate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/usage/gate', () => ({ usageGateRefusal: usageGate }))
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => ({ service: true }),
}))

import { POST } from '../route'
import { claimFreeEmails, releaseFreeEmails } from '@/lib/usage/free-email'
import { requireAuth } from '@/lib/auth/require-auth'
import { getEmailService } from '@/lib/email/service'
import { rotateLinkForEmployee } from '@/lib/salary/payslips/links'

const mockUser = { id: 'user-1', email: 'test@test.se' }

function authed(supabase: unknown) {
  vi.mocked(requireAuth).mockResolvedValue({
    user: mockUser as never,
    supabase: supabase as never,
    error: null,
  } as never)
}

function mockEmail(result: { success: boolean; messageId?: string; error?: string; outcomeUnknown?: boolean }) {
  const sendEmail = vi.fn().mockResolvedValue(result)
  vi.mocked(getEmailService).mockResolvedValue({
    sendEmail,
    isConfigured: () => true,
  })
  return sendEmail
}

const RUN = {
  id: 'run-1',
  company_id: 'company-1',
  status: 'approved',
  period_year: 2026,
  period_month: 6,
  payment_date: '2026-06-25',
}

const SWITCHES_SHOWN = { salary_payslip_show_employer_cost: true, salary_payslip_show_breakdown: true }
const ISSUED_SHOWN = {
  payslip_sections_issued_at: '2026-06-24T08:00:00.000Z',
  payslip_show_employer_cost: true,
  payslip_show_breakdown: true,
}
/** The first send of a run: the switches read, then the snapshot written. */
const ISSUE_SECTIONS = [{ data: SWITCHES_SHOWN }, { data: ISSUED_SHOWN }]

describe('POST /api/salary/runs/[id]/payslips/send', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(rotateLinkForEmployee).mockResolvedValue({ token: 'T'.repeat(43) })
    brandSenderMock.getSenderForCompany.mockResolvedValue({
      fromName: null,
      fromAddress: null,
      replyTo: null,
      brand: null,
    })
    brandSenderMock.getBaseUrlForBrand.mockReturnValue('https://app.example.test')
  })

  it('returns 401 when unauthenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase: null,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never)

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    expect(response.status).toBe(401)
  })

  it('refuses to send for a sandbox company', async () => {
    // The demo ships a booked salary run, which puts "Skicka lönebesked" one
    // click from an anonymous visitor. Without this gate the route reaches the
    // live mail provider and bounces off the production sending domain.
    const { isSandboxCompany } = await import('@/lib/sandbox/guard')
    vi.mocked(isSandboxCompany).mockResolvedValueOnce(true)
    const { supabase } = createQueuedMockSupabase()
    authed(supabase)
    const sendEmail = mockEmail({ success: true, messageId: 'm-1' })

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))

    expect(response.status).toBe(403)
    expect((await response.json()).sandbox_blocked).toBe(true)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('returns 409 EMAIL_FREE_LIMIT_REACHED when the month\'s free emails cannot hold the run, and sends nothing', async () => {
    freeEmailLimitRefusal.mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      details: { period: '2026-12', included: 25, used: 24, left: 1, requested: 2 },
      messageSv: 'Det här skickar 2 mejl, och 1 av månadens 25 som ingår utan abonnemang är kvar.',
    })
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    const sendEmail = mockEmail({ success: true })
    enqueueMany([
      { data: RUN },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } },
      {
        data: [
          { employee_id: 'emp-1', employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' } },
          { employee_id: 'emp-2', employee: { first_name: 'Bo', last_name: 'B', email: 'bo@example.test' } },
          { employee_id: 'emp-3', employee: { first_name: 'Cia', last_name: 'C', email: null } },
        ],
      },
    ])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(409)
    expect(body.error.code).toBe('EMAIL_FREE_LIMIT_REACHED')
    // Counted as one email per employee with an address.
    expect(freeEmailLimitRefusal).toHaveBeenCalledWith('company-1', { requested: 2 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(rotateLinkForEmployee).not.toHaveBeenCalled()
  })

  it('returns 404 when the run does not exist', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    mockEmail({ success: true })
    enqueueMany([{ data: null }])

    const request = createMockRequest('/api/salary/runs/run-x/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-x' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    expect(body.error.code).toBe('SALARY_RUN_NOT_FOUND')
  })

  it('returns 400 for a draft run', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    mockEmail({ success: true })
    enqueueMany([{ data: { ...RUN, status: 'draft' } }])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SALARY_PAYSLIPS_SEND_INVALID_STATUS')
  })

  it('skips employees without email and records the skip', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    const sendEmail = mockEmail({ success: true })

    enqueueMany([
      { data: RUN },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } },
      {
        data: [
          {
            employee_id: 'emp-1',
            employee: { first_name: 'Anna', last_name: 'A', email: null },
          },
        ],
      },
      // delivery insert consumes a default queue entry
    ])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{
      data: { sent: number; skipped: number; total: number }
    }>(response)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ sent: 0, skipped: 1, total: 1 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(rotateLinkForEmployee).not.toHaveBeenCalled()
  })

  it('keeps an employee\'s link and records a failed send when the month is full at the moment of sending', async () => {
    vi.mocked(claimFreeEmails).mockResolvedValueOnce({
      ok: false,
      code: 'EMAIL_FREE_LIMIT_REACHED',
      messageSv: 'Månadens 25 mejl som ingår utan abonnemang är skickade.',
    })
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    const sendEmail = mockEmail({ success: true })
    enqueueMany([
      { data: RUN },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } },
      { data: [{ employee_id: 'emp-1', employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' } }] },
      ...ISSUE_SECTIONS,
    ])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{ data: { sent: number; errors?: string[] } }>(response)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ sent: 0, errors: ['Anna A: Månadens 25 mejl som ingår utan abonnemang är skickade.'] })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(rotateLinkForEmployee).not.toHaveBeenCalled()
  })

  it('rotates a link and emails a URL — never an attachment', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    const sendEmail = mockEmail({ success: true, messageId: 'msg-1' })

    enqueueMany([
      { data: RUN },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } },
      {
        data: [
          {
            employee_id: 'emp-1',
            employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' },
          },
        ],
      },
      ...ISSUE_SECTIONS,
    ])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{
      data: { sent: number; skipped: number }
    }>(response)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ sent: 1, skipped: 0 })
    expect(rotateLinkForEmployee).toHaveBeenCalledWith(supabase, {
      companyId: 'company-1',
      salaryRunId: 'run-1',
      employeeId: 'emp-1',
      userId: 'user-1',
    })

    const emailArgs = sendEmail.mock.calls[0][0]
    expect(emailArgs.to).toBe('anna@example.test')
    expect(emailArgs.html).toContain(`https://app.example.test/payslip/${'T'.repeat(43)}`)
    expect(emailArgs.attachments).toBeUndefined()
    // Uses the current company name (company_settings.company_name via the
    // resolver), not the frozen onboarding companies.name ('Bolaget AB').
    expect(emailArgs.subject).toContain('Ny Firma AB')
  })

  it('sends the branded payslip mail: brand link base + brand sender (WL-13)', async () => {
    brandSenderMock.getSenderForCompany.mockResolvedValue({
      fromName: 'Siffra',
      fromAddress: 'noreply@post.siffra.se',
      replyTo: 'support@siffra.se',
      brand: { appName: 'Siffra', domain: 'app.siffra.se' },
    })
    brandSenderMock.getBaseUrlForBrand.mockReturnValue('https://app.siffra.se')

    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    const sendEmail = mockEmail({ success: true, messageId: 'msg-1' })

    enqueueMany([
      { data: RUN },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } },
      {
        data: [
          {
            employee_id: 'emp-1',
            employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' },
          },
        ],
      },
      ...ISSUE_SECTIONS,
    ])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    expect(response.status).toBe(200)

    expect(brandSenderMock.getSenderForCompany).toHaveBeenCalledWith('company-1')
    const emailArgs = sendEmail.mock.calls[0][0]
    expect(emailArgs.html).toContain(`https://app.siffra.se/payslip/${'T'.repeat(43)}`)
    expect(emailArgs.fromName).toBe('Siffra')
    expect(emailArgs.fromAddress).toBe('noreply@post.siffra.se')
    expect(emailArgs.replyTo).toBe('support@siffra.se')
  })

  it('records provider failures without failing the whole batch', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    authed(supabase)
    mockEmail({ success: false, error: 'rate limited', outcomeUnknown: false })

    enqueueMany([
      { data: RUN },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } },
      {
        data: [
          {
            employee_id: 'emp-1',
            employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' },
          },
        ],
      },
      ...ISSUE_SECTIONS,
    ])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{
      data: { sent: number; errors?: string[] }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.sent).toBe(0)
    expect(body.data.errors).toHaveLength(1)
    expect(body.data.errors?.[0]).toContain('rate limited')
  })

  it.each([
    ['says so', () => Promise.resolve({ success: false, error: 'timeout', outcomeUnknown: true })],
    ['cannot tell', () => Promise.resolve({ success: false, error: 'SMTP error' })],
    ['throws', () => Promise.reject(new Error('socket hang up'))],
  ])('no clear answer says the payslip may have arrived and asks to check first (the service %s)', async (_, answer) => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    authed(supabase)
    mockEmail({ success: true }).mockImplementation(answer)

    enqueueMany([
      { data: RUN },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } },
      {
        data: [
          {
            employee_id: 'emp-1',
            employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' },
          },
        ],
      },
      ...ISSUE_SECTIONS,
    ])

    const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
    const { status, body } = await parseJsonResponse<{
      data: { sent: number; unconfirmed?: number; errors: string[] }
    }>(response)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ sent: 0, unconfirmed: 1 })
    expect(body.data.errors).toEqual([expect.stringContaining('Anna A: ')])
    expect(body.data.errors[0]).toContain('kan ha kommit fram')
    expect(body.data.errors[0]).toContain('Fråga den anställde innan du skickar igen')
    // Never recorded as sent, and the record says that it may have arrived.
    expect(findCalls('salary_payslip_deliveries', 'insert')).toEqual([
      [expect.objectContaining({ status: 'failed', error_message: expect.stringContaining('kan ha kommit fram') })],
    ])
    expect(releaseFreeEmails).not.toHaveBeenCalled()
  })

  describe('payslip sections fixed at first send', () => {
    const EMPLOYEES = {
      data: [
        {
          employee_id: 'emp-1',
          employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' },
        },
      ],
    }

    it('writes the effective sections onto the run before the first email, once', async () => {
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true, messageId: 'msg-1' })
      enqueueMany([
        { data: RUN },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        EMPLOYEES,
        // Employer cost hidden: the breakdown goes with it.
        { data: { salary_payslip_show_employer_cost: false, salary_payslip_show_breakdown: true } },
        {
          data: {
            payslip_sections_issued_at: '2026-06-24T08:00:00.000Z',
            payslip_show_employer_cost: false,
            payslip_show_breakdown: false,
          },
        },
      ])

      const response = await POST(
        createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' }),
        createMockRouteParams({ id: 'run-1' }),
      )

      expect(response.status).toBe(200)
      expect(sendEmail).toHaveBeenCalledTimes(1)
      const [row] = findCall('salary_runs', 'update') as [Record<string, unknown>]
      expect(row).toMatchObject({ payslip_show_employer_cost: false, payslip_show_breakdown: false })
      expect(typeof row.payslip_sections_issued_at).toBe('string')
      // Only a run without a snapshot matches: a concurrent first send
      // cannot overwrite the one that won.
      expect(findCall('salary_runs', 'is')).toEqual(['payslip_sections_issued_at', null])
    })

    it('never rewrites the snapshot of a run already sent, whatever the switches say now', async () => {
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true, messageId: 'msg-2' })
      enqueueMany([
        { data: { ...RUN, ...ISSUED_SHOWN } },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        EMPLOYEES,
        { data: { salary_payslip_show_employer_cost: false, salary_payslip_show_breakdown: false } },
      ])

      const response = await POST(
        createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' }),
        createMockRouteParams({ id: 'run-1' }),
      )

      expect(response.status).toBe(200)
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(findCall('salary_runs', 'update')).toBeUndefined()
    })

    it('sends nothing when the switches cannot be read', async () => {
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true })
      enqueueMany([
        { data: RUN },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        EMPLOYEES,
        { data: null, error: { message: 'timeout' } },
      ])

      const response = await POST(
        createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' }),
        createMockRouteParams({ id: 'run-1' }),
      )

      expect(response.status).toBe(500)
      expect(sendEmail).not.toHaveBeenCalled()
      expect(rotateLinkForEmployee).not.toHaveBeenCalled()
      expect(findCall('salary_runs', 'update')).toBeUndefined()
    })

    it('does not issue the run when no employee has an email address', async () => {
      const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
      authed(supabase)
      mockEmail({ success: true })
      enqueueMany([
        { data: RUN },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        { data: [{ employee_id: 'emp-1', employee: { first_name: 'Anna', last_name: 'A', email: null } }] },
      ])

      const response = await POST(
        createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST' }),
        createMockRouteParams({ id: 'run-1' }),
      )

      expect(response.status).toBe(200)
      expect(findCall('salary_runs', 'update')).toBeUndefined()
      expect(findCall('company_settings', 'select')).toBeUndefined()
    })
  })

  describe('digital mailbox channel', () => {
    beforeEach(() => {
      mailboxMock.payslipMailboxBlock.mockResolvedValue(null)
      mailboxMock.deliverPayslipsToMailbox.mockResolvedValue([])
      usageGate.mockResolvedValue(null)
    })

    it('stops a Kivra run at what the month includes, before any payslip goes, counting everyone on the run', async () => {
      vi.stubEnv('USAGE_BILLING_KINDS', 'kivra_send')
      try {
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        authed(supabase)
        const sendEmail = mockEmail({ success: true })
        usageGate.mockResolvedValue({
          ok: false,
          code: 'USAGE_LIMIT_REACHED',
          details: { kind: 'kivra_send', period: '2026-11', used: 0, included: 0, requested: 2, unit_price_ore: 300 },
          messageSv: 'Utskick till Kivra kostar 3,00 kr st och faktureras i efterskott. En admin godkänner det under Inställningar, Abonnemang, Användning.',
        })
        enqueueMany([
          { data: RUN },
          { data: { name: 'Bolaget AB', org_number: '5560000000' } },
          {
            data: [
              { employee_id: 'emp-1', employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test', personnummer: 'enc' } },
              { employee_id: 'emp-2', employee: { first_name: 'Bo', last_name: 'B', email: 'bo@example.test', personnummer: 'enc' } },
            ],
          },
        ])
        const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST', body: { channel: 'kivra' } })
        const { status, body } = await parseJsonResponse<{ error: { code: string; details: { included: number; unit_price_ore: number } } }>(
          await POST(request, createMockRouteParams({ id: 'run-1' })),
        )
        expect(status).toBe(409)
        expect(body.error).toMatchObject({ code: 'USAGE_LIMIT_REACHED', details: { included: 0, unit_price_ore: 300 } })
        expect(usageGate).toHaveBeenCalledWith({ service: true }, 'company-1', 'kivra_send', { requested: 2 })
        expect(mailboxMock.deliverPayslipsToMailbox).not.toHaveBeenCalled()
        expect(sendEmail).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('never asks the gate about a channel that is not billed (Billo)', async () => {
      vi.stubEnv('USAGE_BILLING_KINDS', '*')
      try {
        const { supabase, enqueueMany } = createQueuedMockSupabase()
        authed(supabase)
        mockEmail({ success: true })
        mailboxMock.deliverPayslipsToMailbox.mockResolvedValue([{ employee_id: 'emp-1', status: 'sent', error: null }])
        enqueueMany([
          { data: RUN },
          { data: { name: 'Bolaget AB', org_number: '5560000000' } },
          { data: [{ employee_id: 'emp-1', employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test', personnummer: 'enc' } }] },
          ...ISSUE_SECTIONS,
        ])
        const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST', body: { channel: 'billo' } })
        expect((await POST(request, createMockRouteParams({ id: 'run-1' }))).status).toBe(200)
        expect(usageGate).not.toHaveBeenCalled()
        expect(mailboxMock.deliverPayslipsToMailbox).toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('returns 400 for an unknown channel', async () => {
      const { supabase } = createQueuedMockSupabase()
      authed(supabase)
      const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST', body: { channel: 'fax' } })
      const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
      expect(response.status).toBe(400)
    })

    it('refuses a mailbox channel whose sending is not active, saying it waits for the provider\'s approval', async () => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      authed(supabase)
      mockEmail({ success: true })
      mailboxMock.payslipMailboxBlock.mockResolvedValue(sendingNotActiveRefusal('billo', { send_state: 'off', provider_meta: { sender_request: { ref: 'req-1', status: 'pending', requested_at: '2026-11-20T10:00:00Z', requested_by: 'user-1' } } }))
      enqueueMany([{ data: RUN }])
      const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST', body: { channel: 'billo' } })
      const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: Record<string, unknown> } }>(response)
      expect(status).toBe(409)
      expect(body.error.code).toBe('DIGITAL_MAILBOX_SENDING_NOT_ACTIVE')
      expect(body.error.details).toMatchObject({ channel: 'billo', state: 'pending' })
      expect(body.error.message).toMatch(/^Utskick via Billo är påslaget men väntar på att Billo godkänner det/)
      expect(mailboxMock.deliverPayslipsToMailbox).not.toHaveBeenCalled()
    })

    it('sends to the mailbox first and emails a link only to whoever it did not reach', async () => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true, messageId: 'msg-2' })
      mailboxMock.deliverPayslipsToMailbox.mockResolvedValue([
        { employee_id: 'emp-1', status: 'sent', error: null },
        { employee_id: 'emp-2', status: 'failed', error: 'provider down' },
      ])
      enqueueMany([
        { data: RUN },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        {
          data: [
            { employee_id: 'emp-1', employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test', personnummer: 'enc' } },
            { employee_id: 'emp-2', employee: { first_name: 'Bo', last_name: 'B', email: 'bo@example.test', personnummer: 'enc' } },
          ],
        },
        ...ISSUE_SECTIONS,
      ])

      const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST', body: { channel: 'billo' } })
      const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
      const { status, body } = await parseJsonResponse<{ data: { sent: number; total: number } }>(response)

      expect(status).toBe(200)
      expect(body.data).toMatchObject({ sent: 2, total: 2 })
      expect(mailboxMock.deliverPayslipsToMailbox).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
        expect.objectContaining({ provider: 'billo', salaryRunId: 'run-1' }),
      )
      // Only Bo, whom the mailbox did not reach, gets the email link.
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail.mock.calls[0]![0]).toMatchObject({ to: 'bo@example.test' })
    })
  })

  // crm#1658: a company paying hourly staff early in the month and monthly
  // staff on the 26th sends each group its payslips on its own payout day.
  describe('employee_ids: only the chosen employees', () => {
    const EMP_A = '11111111-1111-4111-8111-111111111111'
    const EMP_B = '22222222-2222-4222-8222-222222222222'
    const STRANGER = '33333333-3333-4333-8333-333333333333'
    const ROSTER = [
      { employee_id: EMP_A, employee: { first_name: 'Anna', last_name: 'A', email: 'anna@example.test' } },
      { employee_id: EMP_B, employee: { first_name: 'Bo', last_name: 'B', email: 'bo@example.test' } },
    ]

    it('emails only the named employee and rotates only their link', async () => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true, messageId: 'msg-1' })
      enqueueMany([
        { data: RUN },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        { data: ROSTER },
        ...ISSUE_SECTIONS,
      ])

      const request = createMockRequest('/api/salary/runs/run-1/payslips/send', {
        method: 'POST',
        body: { employee_ids: [EMP_B] },
      })
      const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
      const { status, body } = await parseJsonResponse<{ data: { sent: number; total: number } }>(response)

      expect(status).toBe(200)
      expect(body.data).toMatchObject({ sent: 1, total: 1 })
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail.mock.calls[0]![0]).toMatchObject({ to: 'bo@example.test' })
      expect(rotateLinkForEmployee).toHaveBeenCalledTimes(1)
      expect(rotateLinkForEmployee).toHaveBeenCalledWith(supabase, expect.objectContaining({ employeeId: EMP_B }))
    })

    it('without employee_ids still emails everyone on the run', async () => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true, messageId: 'msg-1' })
      enqueueMany([
        { data: RUN },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        { data: ROSTER },
        ...ISSUE_SECTIONS,
      ])

      const request = createMockRequest('/api/salary/runs/run-1/payslips/send', { method: 'POST', body: {} })
      const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
      const { status, body } = await parseJsonResponse<{ data: { sent: number; total: number } }>(response)

      expect(status).toBe(200)
      expect(body.data).toMatchObject({ sent: 2, total: 2 })
      expect(sendEmail).toHaveBeenCalledTimes(2)
    })

    it('400 SALARY_PAYSLIPS_EMPLOYEE_NOT_ON_RUN for an id not on the run, sending nothing', async () => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true })
      enqueueMany([
        { data: RUN },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } },
        { data: ROSTER },
      ])

      const request = createMockRequest('/api/salary/runs/run-1/payslips/send', {
        method: 'POST',
        body: { employee_ids: [EMP_A, STRANGER] },
      })
      const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

      expect(status).toBe(400)
      expect(body.error.code).toBe('SALARY_PAYSLIPS_EMPLOYEE_NOT_ON_RUN')
      expect(sendEmail).not.toHaveBeenCalled()
      expect(rotateLinkForEmployee).not.toHaveBeenCalled()
    })

    it.each([
      ['an empty list', []],
      ['a non-uuid id', ['emp-1']],
      ['a non-array', EMP_A],
    ])('400 VALIDATION_ERROR on employee_ids for %s, before reading the run', async (_label, ids) => {
      const { supabase } = createQueuedMockSupabase()
      authed(supabase)
      const sendEmail = mockEmail({ success: true })

      const request = createMockRequest('/api/salary/runs/run-1/payslips/send', {
        method: 'POST',
        body: { employee_ids: ids },
      })
      const response = await POST(request, createMockRouteParams({ id: 'run-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string; details?: { field?: string } } }>(response)

      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.details?.field).toBe('employee_ids')
      expect(sendEmail).not.toHaveBeenCalled()
    })
  })
})
