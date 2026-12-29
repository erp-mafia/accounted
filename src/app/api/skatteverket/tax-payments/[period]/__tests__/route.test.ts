import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
  createQueuedMockSupabase,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const resolveDueDateMock = vi.fn()
vi.mock('@/lib/payments/orders/skattekonto-sources', () => ({
  resolveSkattekontoDueDate: (...args: unknown[]) => resolveDueDateMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../route'

const AGI = {
  total_tax: 12000,
  total_avgifter: 12568,
  tax_payment_file_generated_at: null,
  tax_payment_file_format: null,
  tax_paid_at: null,
}

function get(period: string) {
  return GET(
    createMockRequest(`/api/skatteverket/tax-payments/${period}`),
    createMockRouteParams({ period }),
  )
}

describe('GET /api/skatteverket/tax-payments/[period]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await get('2026-09')
    expect(response.status).toBe(401)
  })

  it('returns 400 for an invalid period', async () => {
    const response = await get('2026-9')
    expect(response.status).toBe(400)
  })

  it('fails instead of answering null when the AGI cannot be read', async () => {
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }) // agi_declarations

    const response = await get('2026-09')
    expect(response.status).toBeGreaterThanOrEqual(500)
  })

  it('answers null when the period has no AGI declaration', async () => {
    enqueue({ data: null }) // agi_declarations

    const response = await get('2026-09')
    const { status, body } = await parseJsonResponse<{ data: unknown }>(response)

    expect(status).toBe(200)
    expect(body.data).toBeNull()
  })

  it('carries the period\'s real payment due date, not a hard-coded 12th (issue #69)', async () => {
    enqueue({ data: AGI }) // agi_declarations for 2026-08
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings

    const response = await get('2026-08')
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(response)

    expect(status).toBe(200)
    // 12 September 2026 is a Saturday: the money is due on the Monday.
    expect(body.data).toEqual({ ...AGI, payment_due_date: '2026-09-14', period_conflict: null, bank_payment: null, waiting_payment: null })
    expect(findCalls('agi_declarations', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['period_year', 2026],
      ['period_month', 8],
    ])
  })

  it('answers an error, not the small company\'s due date, when the settings cannot be read', async () => {
    enqueue({ data: AGI })
    enqueue({ error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    expect((await get('2026-07')).status).toBeGreaterThanOrEqual(500)
  })

  it('gives a company up to the SEK 40M base the 17th in August', async () => {
    enqueue({ data: AGI })
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } })

    const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-07'))

    expect(body.data.payment_due_date).toBe('2026-08-17')
  })

  it('keeps the 12th in August above the SEK 40M base', async () => {
    enqueue({ data: AGI })
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: true } })

    const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-07'))

    expect(body.data.payment_due_date).toBe('2026-08-12')
  })
  describe('a bank payment to the skattekonto on the day the period is paid on', () => {
    const FILED = { ...AGI, status: 'submitted', salary_run_id: 'run-own' }
    const SETTINGS = { vat_registered: true, vat_taxable_base_over_40m: false }

    beforeEach(() => {
      // The November AGI the evening it was filed and paid: due Saturday
      // 12 December, so Monday the 14th, and paid the Friday before.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-11-24T21:10:00+01:00'))
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('carries a payment already signed for that day, so the panel offers no second one', async () => {
      enqueue({ data: FILED }) // agi_declarations
      enqueue({ data: SETTINGS }) // company_settings
      enqueue({
        data: [{ id: 'order-1', status: 'accepted', amount: '24568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11' }],
      }) // payment_orders

      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(status).toBe(200)
      expect(body.data.payment_due_date).toBe('2026-12-14')
      expect(body.data.bank_payment).toEqual({
        status: 'accepted',
        amount: 24568,
        requested_execution_date: '2026-12-11',
        signed: true,
        pays_declaration: true,
      })
      expect(findCalls('payment_orders', 'eq')).toEqual([
        ['company_id', 'company-1'],
        ['purpose', 'skattekonto'],
      ])
      // From the Friday before the due date through the due date itself.
      expect(findCalls('payment_orders', 'gte')).toEqual([['requested_execution_date', '2026-12-11']])
      expect(findCalls('payment_orders', 'lte')).toEqual([['requested_execution_date', '2026-12-14']])
      // Cancelled, failed and rejected orders pay nothing: never read.
      expect(findCalls('payment_orders', 'in')[0]).toEqual([
        'status',
        ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed'],
      ])
    })

    // Everything declared due on Monday 14 December: the quarter's moms and the November AGI.
    const DUE_DAY = {
      ok: true,
      combined: {
        due_date: '2026-12-14',
        total: 84568,
        components: [
          { source: 'vat_declaration', period: '2026-Q3', amount: 60000 },
          { source: 'agi', period: '2026-11', amount: 24568 },
        ],
        excluded: [],
      },
      parts: [],
    }
    const accepted = (amount: string) => ({
      data: [{ id: 'order-1', status: 'accepted', amount, batch_id: 'batch-1', requested_execution_date: '2026-12-11' }],
    })

    it('asks nothing more of a payment of exactly the declaration', async () => {
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue(accepted('24568.00'))

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toMatchObject({ pays_declaration: true })
      expect(resolveDueDateMock).not.toHaveBeenCalled()
    })

    it('shows a larger payment of the same day without reading it as this declaration\'s', async () => {
      // The momsdeklaration due the same day, paid on its own: 60 000 kr.
      resolveDueDateMock.mockResolvedValue(DUE_DAY)
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue(accepted('60000.00'))

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      // Signed all the same: the panel keeps its status word (Planerad), and
      // the amount beside it is what says it is not this declaration's.
      expect(body.data.bank_payment).toEqual({
        status: 'accepted',
        amount: 60000,
        requested_execution_date: '2026-12-11',
        signed: true,
        pays_declaration: false,
      })
      expect(resolveDueDateMock).toHaveBeenCalledWith(mockSupabase, 'company-1', '2026-12-14', '2026-11-24')
    })

    it('reads a payment of everything due that day as paying it', async () => {
      // Betala allt som förfaller: the moms and the AGI as one payment.
      resolveDueDateMock.mockResolvedValue(DUE_DAY)
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue(accepted('84568.00'))

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toMatchObject({ amount: 84568, pays_declaration: true })
    })

    it('does not read the day\'s sum as paying an AGI that is not part of it', async () => {
      resolveDueDateMock.mockResolvedValue({
        ...DUE_DAY,
        combined: { ...DUE_DAY.combined, components: [{ source: 'vat_declaration', period: '2026-Q3', amount: 84568 }] },
      })
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue(accepted('84568.00'))

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toMatchObject({ pays_declaration: false })
    })

    it('still shows the payment when the day cannot be read, and offers the button', async () => {
      resolveDueDateMock.mockRejectedValue(new Error('vat report failed'))
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue(accepted('84568.00'))

      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(status).toBe(200)
      expect(body.data.bank_payment).toMatchObject({ amount: 84568, pays_declaration: false })
    })

    it('still finds a payment made on the last day once the due date has passed', async () => {
      // Signed on Friday 11 December, so it went out on Monday the 14th;
      // read on the Tuesday after, once the bank has executed it.
      vi.setSystemTime(new Date('2026-12-15T09:00:00+01:00'))
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({
        data: [{ id: 'order-1', status: 'executed', amount: '24568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-14' }],
      })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toEqual({
        status: 'executed',
        amount: 24568,
        requested_execution_date: '2026-12-14',
        signed: true,
        pays_declaration: true,
      })
      // The days read do not move with today.
      expect(findCalls('payment_orders', 'gte')).toEqual([['requested_execution_date', '2026-12-11']])
      expect(findCalls('payment_orders', 'lte')).toEqual([['requested_execution_date', '2026-12-14']])
    })

    it('shows the payment of this declaration when another of the window comes first', async () => {
      // The quarter's moms paid alone on the Friday, the AGI late on the Monday.
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({
        data: [
          { id: 'order-agi', status: 'accepted', amount: '24568.00', batch_id: 'batch-2', requested_execution_date: '2026-12-14' },
          { id: 'order-moms', status: 'executed', amount: '60000.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11' },
        ],
      })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toEqual({
        status: 'accepted',
        amount: 24568,
        requested_execution_date: '2026-12-14',
        signed: true,
        pays_declaration: true,
      })
      expect(resolveDueDateMock).not.toHaveBeenCalled()
    })

    it('reads only its own due date\'s days for an overdue period', async () => {
      // October, due Thursday 12 November and still unpaid on 10 December:
      // the November AGI's payment on Friday 11 December is not October's.
      vi.setSystemTime(new Date('2026-12-10T09:00:00+01:00'))
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: [] })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-10'))

      expect(body.data.payment_due_date).toBe('2026-11-12')
      expect(body.data.bank_payment).toBeNull()
      expect(findCalls('payment_orders', 'gte')).toEqual([['requested_execution_date', '2026-11-11']])
      expect(findCalls('payment_orders', 'lte')).toEqual([['requested_execution_date', '2026-11-12']])
    })

    const unsigned = (status: string, amount: string, id = 'order-1') => ({
      id,
      status,
      amount,
      batch_id: null,
      requested_execution_date: '2026-12-11',
    })

    it.each(['draft', 'approved'])('answers the declaration\'s own %s payment as waiting to be signed, not as made', async (status) => {
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: [unsigned(status, '24568.00')] })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toBeNull()
      expect(body.data.waiting_payment).toEqual({
        payment_order_id: 'order-1',
        status,
        amount: 24568,
        requested_execution_date: '2026-12-11',
      })
      expect(resolveDueDateMock).not.toHaveBeenCalled()
    })

    it('answers an unsigned payment of everything due that day as waiting, the AGI part of it', async () => {
      resolveDueDateMock.mockResolvedValue(DUE_DAY)
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: [unsigned('draft', '84568.00')] })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.waiting_payment).toMatchObject({ payment_order_id: 'order-1', amount: 84568 })
    })

    it.each([
      ['larger, the moms alone', '60000.00'],
      ['smaller', '1000.00'],
    ])('leaves out an unsigned payment of another amount (%s): the AGI is added to it', async (_what, amount) => {
      resolveDueDateMock.mockResolvedValue(DUE_DAY)
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: [unsigned('draft', amount)] })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.waiting_payment).toBeNull()
      expect(body.data.bank_payment).toBeNull()
    })

    it('asks for no signature once a signed payment pays the declaration', async () => {
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({
        data: [
          unsigned('draft', '24568.00', 'order-again'),
          { id: 'order-1', status: 'accepted', amount: '24568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-14' },
        ],
      })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toMatchObject({ pays_declaration: true })
      expect(body.data.waiting_payment).toBeNull()
    })

    it('asks for no signature for a declaration that asks for nothing', async () => {
      enqueue({ data: { ...FILED, total_tax: 0, total_avgifter: 0 } })
      enqueue({ data: SETTINGS })
      enqueue({ data: [unsigned('draft', '0.00')] })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.waiting_payment).toBeNull()
    })

    it('shows an approved payment once it is claimed for signing as not signed, and keeps the button: it is not signed yet', async () => {
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: [{ id: 'order-1', status: 'approved', amount: '24568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11' }] })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toEqual({
        status: 'approved',
        amount: 24568,
        requested_execution_date: '2026-12-11',
        signed: false,
        pays_declaration: false,
      })
    })

    it('shows a payment that reached the bank unsigned as not signed, and keeps the button: it never executes', async () => {
      // A BankID nobody finished: the order sits at the bank as submitted,
      // which Betalningar calls I betalning. The panel says Inte signerad.
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: [{ id: 'order-1', status: 'submitted', amount: '24568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11' }] })

      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(status).toBe(200)
      expect(body.data.bank_payment).toEqual({
        status: 'submitted',
        amount: 24568,
        requested_execution_date: '2026-12-11',
        signed: false,
        pays_declaration: false,
      })
    })

    // Now is 21:10 on 24 November (the describe's clock).
    it.each([
      ['awaiting_signature', 'its BankID open for five minutes', { status: 'awaiting_signature', signing_started_at: '2026-11-24T21:05:00+01:00' }],
      ['awaiting_signature', 'its BankID finished, the bank confirming', { status: 'signed', signing_started_at: '2026-11-24T19:00:00+01:00' }],
      ['awaiting_second_signer', 'signed once', null],
      ['accepted', 'signed', null],
      ['executed', 'paid', null],
    ])(
      'leaves the button out for a %s payment of the declaration (%s), shown by its own status',
      async (orderStatus, _what, signing) => {
        enqueue({ data: FILED })
        enqueue({ data: SETTINGS })
        enqueue({
          data: [{ id: 'order-1', status: orderStatus, amount: '24568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11', signing }],
        })

        const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

        expect(body.data.bank_payment).toEqual({
          status: orderStatus,
          amount: 24568,
          requested_execution_date: '2026-12-11',
          signed: true,
          pays_declaration: true,
        })
      },
    )

    it('keeps the button for a BankID nobody finished once it can no longer finish, though the bank was never read, and shows it as not signed', async () => {
      // Abandoned at 19:30; the status sync could not read the bank, so the
      // order still says awaiting_signature 100 minutes on. It never executes.
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({
        data: [
          {
            id: 'order-1',
            status: 'awaiting_signature',
            amount: '24568.00',
            batch_id: 'batch-1',
            requested_execution_date: '2026-12-11',
            signing: { status: 'awaiting_signature', signing_started_at: '2026-11-24T19:30:00+01:00' },
          },
        ],
      })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toEqual({
        status: 'awaiting_signature',
        amount: 24568,
        requested_execution_date: '2026-12-11',
        signed: false,
        pays_declaration: false,
      })
    })

    it('reads no due day for an unsigned payment larger than the declaration: it pays nothing', async () => {
      // The whole day's sum, but never signed.
      resolveDueDateMock.mockResolvedValue(DUE_DAY)
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: [{ id: 'order-1', status: 'submitted', amount: '84568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11' }] })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toMatchObject({ status: 'submitted', amount: 84568, signed: false, pays_declaration: false })
      expect(resolveDueDateMock).not.toHaveBeenCalled()
    })

    it('shows the signed payment of the declaration over an unsigned one of the same days', async () => {
      // The Friday's payment was left unsigned at the bank; the declaration
      // was then paid again, signed, for the Monday.
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({
        data: [
          { id: 'order-unsigned', status: 'submitted', amount: '24568.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11' },
          { id: 'order-signed', status: 'accepted', amount: '24568.00', batch_id: 'batch-2', requested_execution_date: '2026-12-14' },
        ],
      })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toEqual({
        status: 'accepted',
        amount: 24568,
        requested_execution_date: '2026-12-14',
        signed: true,
        pays_declaration: true,
      })
    })

    it('shows the declaration\'s own unsigned payment when nothing pays it, not another declaration\'s', async () => {
      // The quarter's moms paid alone on the Friday; the AGI's own payment
      // for the Monday was left unsigned at the bank.
      resolveDueDateMock.mockResolvedValue(DUE_DAY)
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({
        data: [
          { id: 'order-agi', status: 'submitted', amount: '24568.00', batch_id: 'batch-2', requested_execution_date: '2026-12-14' },
          { id: 'order-moms', status: 'executed', amount: '60000.00', batch_id: 'batch-1', requested_execution_date: '2026-12-11' },
        ],
      })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toEqual({
        status: 'submitted',
        amount: 24568,
        requested_execution_date: '2026-12-14',
        signed: false,
        pays_declaration: false,
      })
    })

    it('keeps the button when the declarations due that day cannot be summed', async () => {
      resolveDueDateMock.mockResolvedValue({ ok: false, code: 'VAT_REPORT_GENERATION_FAILED' })
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue(accepted('84568.00'))

      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(status).toBe(200)
      expect(body.data.bank_payment).toMatchObject({ amount: 84568, pays_declaration: false })
      expect(resolveDueDateMock).toHaveBeenCalledTimes(1)
    })

    it('reads no payments for a period marked paid', async () => {
      enqueue({ data: { ...FILED, tax_paid_at: '2026-11-24T20:00:00Z' } })
      enqueue({ data: SETTINGS })

      const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(body.data.bank_payment).toBeNull()
      expect(findCalls('payment_orders', 'select')).toEqual([])
    })

    it('answers without it when the payments cannot be read: it only informs', async () => {
      enqueue({ data: FILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: null, error: { message: 'connection reset', code: '08006' } })

      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-11'))

      expect(status).toBe(200)
      expect(body.data).toMatchObject({ total_tax: 12000, payment_due_date: '2026-12-14', bank_payment: null })
    })
  })

  describe('a declaration holding one run of its month (crm#1768)', () => {
    const UNFILED = { ...AGI, status: 'generated', salary_run_id: 'run-own' }
    const OWN = { id: 'run-own', status: 'booked', period_year: 2026, period_month: 10, payment_date: '2026-10-25', corrects_run_id: null }
    const OTHER = { id: 'run-other', status: 'approved', period_year: 2026, period_month: 9, payment_date: '2026-10-05', corrects_run_id: null }
    const SETTINGS = { vat_registered: true, vat_taxable_base_over_40m: false }

    it('carries the refusal the payment file gives it, in both languages', async () => {
      enqueue({ data: UNFILED }) // agi_declarations
      enqueue({ data: SETTINGS }) // company_settings
      enqueue({ data: { id: 'run-own', corrects_run_id: null } }) // salary_runs: the declaration's run
      enqueue({ data: [OWN, OTHER] }) // salary_runs: live runs paid out in October

      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-10'))

      expect(status).toBe(200)
      expect(body.data).toMatchObject({
        total_tax: 12000,
        period_conflict: {
          code: 'AGI_PAYMENT_PERIOD_CONFLICT',
          message: expect.stringMatching(/^Lönekörningen för 2026-09 med utbetalning 2026-10-05 hör också till redovisningsperiod 2026-10\./),
          message_en: expect.stringMatching(/^The salary run for 2026-09 paid out 2026-10-05 also belongs to reporting period 2026-10\./),
          details: { period: '2026-10', other_salary_run_id: 'run-other' },
        },
      })
      // The check's own columns are not part of the answer.
      expect(body.data).not.toHaveProperty('status')
      expect(body.data).not.toHaveProperty('salary_run_id')
    })

    it('answers null for a single-run month and for a filed declaration', async () => {
      enqueue({ data: UNFILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: { id: 'run-own', corrects_run_id: null } })
      enqueue({ data: [OWN] })
      let { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-10'))
      expect(body.data.period_conflict).toBeNull()

      reset()
      enqueue({ data: { ...UNFILED, status: 'submitted' } })
      enqueue({ data: SETTINGS })
      ;({ body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await get('2026-10')))
      expect(body.data.period_conflict).toBeNull()
      expect(findCalls('salary_runs', 'select')).toEqual([])
    })

    it('fails the read when the runs cannot be read', async () => {
      enqueue({ data: UNFILED })
      enqueue({ data: SETTINGS })
      enqueue({ data: null, error: { message: 'connection reset', code: '08006' } })

      const response = await get('2026-10')

      expect(response.status).toBeGreaterThanOrEqual(500)
    })
  })
})
