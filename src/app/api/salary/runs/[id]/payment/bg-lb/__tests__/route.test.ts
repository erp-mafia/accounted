import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, createMockRouteParams } from '@/tests/helpers'

// The route is wrapped in withRouteContext and gated with requireWrite (it
// persists payment_file_generated_at). The file generator, net-payout helper and
// bankgiro validator are stubbed so we can exercise auth + the happy path.
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/salary/payment/bg-lb-generator', () => ({
  generateBgLb: vi.fn(() => ({ content: 'LBFILE', filename: 'lb_2026-03.txt' })),
  // The bank-list reference of each payee; the fixtures carry no
  // specification number, which the stubbed generator does not check.
  utbetalningsnummer: vi.fn(() => '000018'),
}))
vi.mock('@/lib/salary/payment/effective-net', () => ({
  effectiveNetPayout: vi.fn(() => 20000),
}))
vi.mock('@/lib/bankgiro/luhn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bankgiro/luhn')>()),
  validateBankgiroNumber: vi.fn(() => true),
}))

import { GET } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { requireWritePermission } from '@/lib/auth/require-write'
import { generateBgLb } from '@/lib/salary/payment/bg-lb-generator'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const mockUser = { id: 'user-1', email: 'test@test.se' }

function authed() {
  const { supabase, enqueueMany } = createQueuedMockSupabase()
  vi.mocked(requireAuth).mockResolvedValue({
    user: mockUser as never,
    supabase: supabase as never,
    error: null,
  })
  return { supabase, enqueueMany }
}

describe('GET /api/salary/runs/[id]/payment/bg-lb', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: true } as never)
  })

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase: null as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await GET(
      createMockRequest('/api/salary/runs/run-1/payment/bg-lb'),
      createMockRouteParams({ id: 'run-1' }),
    )
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer', async () => {
    authed()
    vi.mocked(requireWritePermission).mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    } as never)
    const response = await GET(
      createMockRequest('/api/salary/runs/run-1/payment/bg-lb'),
      createMockRouteParams({ id: 'run-1' }),
    )
    expect(response.status).toBe(403)
  })

  it('returns 400 pointing at the invoicing settings when bankgiro is empty', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: 'run-1', status: 'approved', period_year: 2026, period_month: 3, payment_date: '2026-03-25' } },
      { data: { name: 'Bolaget AB' } }, // companies
      { data: { company_name: 'Bolaget AB', bankgiro: null } }, // company_settings
    ])

    const response = await GET(
      createMockRequest('/api/salary/runs/run-1/payment/bg-lb'),
      createMockRouteParams({ id: 'run-1' }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    // The message must name where the setting lives: the settings overview
    // shows a registry bankgiro this route does not read.
    expect(body.error).toContain('Inställningar → Fakturor')
  })

  it('returns 400 and makes no file when a correction run has no difference to pay', async () => {
    // effectiveNetPayout is stubbed to 20 000 for every row: the correction
    // pays exactly what the run it corrects paid, so nothing is left to pay.
    const { enqueueMany } = authed()
    const employee = { employee_id: 'e1', employee: { first_name: 'Anna', last_name: 'A', clearing_number: '6000', bank_account_number: '123456789' } }
    enqueueMany([
      { data: { id: 'run-1', status: 'approved', period_year: 2026, period_month: 9, payment_date: '2026-09-25', corrects_run_id: 'run-0' } },
      { data: { name: 'Bolaget AB', org_number: '5560000000' } }, // companies
      { data: { company_name: 'Bolaget AB', bankgiro: '123-4567' } }, // company_settings
      { data: [employee] }, // salary_run_employees
      { data: { id: 'run-0', corrects_run_id: null } }, // the corrected run
      { data: [{ id: 'sre-0', salary_run_id: 'run-0', ...employee }] }, // its roster
      { data: [{ id: 'o-1', salary_run_id: 'run-0', employee_id: 'e1', status: 'executed', amount: 20000 }] }, // its bank payments
      { data: [] }, // what somebody has said on the correction
    ])

    const response = await GET(
      createMockRequest('/api/salary/runs/run-1/payment/bg-lb'),
      createMockRouteParams({ id: 'run-1' }),
    )

    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('Rättelsen ger ingen skillnad att betala ut jämfört med den tidigare körningen.')
    expect(generateBgLb).not.toHaveBeenCalled()
  })

  describe('of a correction, when the bank has not paid an earlier salary', () => {
    const REFUSED = [{ id: 'o-1', salary_run_id: 'run-0', employee_id: 'e1', status: 'rejected', amount: 20000, created_at: '2026-09-22T08:00:00Z' }]
    const file = async (answers: unknown[], run: Record<string, unknown> = {}, payments: unknown[] = REFUSED) => {
      const { enqueueMany } = authed()
      const employee = { employee_id: 'e1', employee: { first_name: 'Anna', last_name: 'A', clearing_number: '6000', bank_account_number: '123456789' } }
      enqueueMany([
        { data: { id: 'run-1', status: 'approved', period_year: 2026, period_month: 9, payment_date: '2026-09-25', corrects_run_id: 'run-0', ...run } },
        { data: { name: 'Bolaget AB', org_number: '5560000000' } }, // companies
        { data: { company_name: 'Bolaget AB', bankgiro: '123-4567' } }, // company_settings
        { data: [employee] }, // salary_run_employees
        { data: { id: 'run-0', corrects_run_id: null } }, // the corrected run
        { data: [{ id: 'sre-0', salary_run_id: 'run-0', ...employee }] }, // its roster
        { data: payments }, // its bank payments
        { data: [] }, // what somebody has said of an employee without one
        { data: answers },
      ])
      const response = await GET(createMockRequest('/api/salary/runs/run-1/payment/bg-lb'), createMockRouteParams({ id: 'run-1' }))
      expect(generateBgLb).not.toHaveBeenCalled()
      return [response.status, (await response.json()).error]
    }

    it('returns 409 and makes no file while nobody has said how much of it is paid', async () => {
      for (const payments of [REFUSED, []]) {
        expect(await file([], {}, payments)).toEqual([
          409,
          'Det går inte att se hur mycket av lönen på den tidigare körningen som är betalt. Svara på rättelsens sida, så betalas rätt belopp.',
        ])
      }
    })

    it('returns 400 and makes no file as before once somebody has answered after the last one', async () => {
      const answer = { payment_order_id: 'o-1', detail: { salary_run_id: 'run-1', amount: 0 }, occurred_at: '2026-09-24T08:00:00Z' }
      expect(await file([answer], { payment_file_format: 'bg_lb', payment_file_generated_at: '2026-09-23T08:00:00Z' })).toEqual([
        400,
        'Svaret om den tidigare lönen har ändrats sedan betalfilen skapades. Har den filen godkänts i banken, betala resten i internetbanken. Annars kan du skapa en ny version av filen i formatet ISO 20022 (pain.001).',
      ])
    })
  })

  it('returns 404 when the run does not exist', async () => {
    const { enqueueMany } = authed()
    enqueueMany([{ data: null }])

    const response = await GET(
      createMockRequest('/api/salary/runs/run-1/payment/bg-lb'),
      createMockRouteParams({ id: 'run-1' }),
    )

    expect(response.status).toBe(404)
  })

  it('carries a 5-digit Swedbank clearing with a 10-digit account: nobody is refused (crm#174)', async () => {
    // Invented numbers: the support-ticket shape. The old TK54 layout refused
    // Sara and Sven by name; the TK40 account field is 12 wide.
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: 'run-1', status: 'approved', period_year: 2026, period_month: 9, payment_date: '2026-09-25' } },
      { data: { name: 'Bolaget AB' } }, // companies
      { data: { company_name: 'Bolaget AB', bankgiro: '123-4567' } }, // company_settings
      {
        data: [
          { employee_id: 'e1', employee: { first_name: 'Anna', last_name: 'A', clearing_number: '6000', bank_account_number: '1234567', specification_number: 1 } },
          { employee_id: 'e2', employee: { first_name: 'Sara', last_name: 'S', clearing_number: '8327-9', bank_account_number: '9612345678', specification_number: 2 } },
          { employee_id: 'e3', employee: { first_name: 'Sven', last_name: 'T', clearing_number: '81059', bank_account_number: '9698765432', specification_number: 3 } },
        ],
      }, // salary_run_employees
      { data: null }, // salary_payment_files insert
      { data: null }, // salary_runs update (payment_file_generated_at)
    ])

    const response = await GET(
      createMockRequest('/api/salary/runs/run-1/payment/bg-lb'),
      createMockRouteParams({ id: 'run-1' }),
    )

    expect(response.status).toBe(200)
    expect(generateBgLb).toHaveBeenCalledTimes(1)
    const employees = vi.mocked(generateBgLb).mock.calls[0][1]
    expect(employees.map((e) => e.name)).toEqual(['Anna A', 'Sara S', 'Sven T'])
    expect(employees.map((e) => e.payeeNumber)).toEqual([1, 2, 3])
  })

  it('returns 409 with what to do, and hands out no file, when the bank does not find a payment like one of it', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: 'run-1', status: 'approved', period_year: 2026, period_month: 3, payment_date: '2026-03-25' } },
      { data: { name: 'Bolaget AB' } }, // companies
      { data: { company_name: 'Bolaget AB', bankgiro: '123-4567' } }, // company_settings
      { data: [{ employee: { first_name: 'Anna', last_name: 'A', clearing_number: '1234', bank_account_number: '567890' } }] }, // salary_run_employees
      { data: null, error: { code: '23514', message: 'the bank does not find a payment of the same amount to an employee of salary run', hint: 'same_payment_not_found_at_bank' } }, // the archive
    ])

    const response = await GET(createMockRequest('/api/salary/runs/run-1/payment/bg-lb'), createMockRouteParams({ id: 'run-1' }))

    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe(getErrorEntry('SAME_PAYMENT_NOT_FOUND_AT_BANK')!.message_sv)
  })

  it('generates a Bankgirot LB file for an approved run', async () => {
    const { enqueueMany } = authed()
    enqueueMany([
      { data: { id: 'run-1', status: 'approved', period_year: 2026, period_month: 3, payment_date: '2026-03-25' } },
      { data: { name: 'Bolaget AB' } }, // companies
      { data: { company_name: 'Bolaget AB', bankgiro: '123-4567' } }, // company_settings
      {
        data: [
          {
            employee: { first_name: 'Anna', last_name: 'A', clearing_number: '1234', bank_account_number: '567890' },
          },
        ],
      }, // salary_run_employees
      { data: null }, // salary_runs update (payment_file_generated_at)
    ])

    const response = await GET(
      createMockRequest('/api/salary/runs/run-1/payment/bg-lb'),
      createMockRouteParams({ id: 'run-1' }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=iso-8859-1')
    expect(response.headers.get('Content-Disposition')).toContain('lb_2026-03.txt')
  })
})
