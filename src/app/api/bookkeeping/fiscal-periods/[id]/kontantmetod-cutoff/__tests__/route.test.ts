import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase } from '@/tests/helpers'
import { codedRefusal } from '@/lib/errors/refusal'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWritePermissionMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWritePermissionMock(...args),
}))
const serviceClient = { service: true }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(() => serviceClient),
}))
const prepareMock = vi.fn()
vi.mock('@/lib/pending-operations/kontantmetod-cutoff-staging', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pending-operations/kontantmetod-cutoff-staging')>()),
  prepareKontantmetodCutoffStaging: (...args: unknown[]) => prepareMock(...args),
}))
const insertMock = vi.fn()
vi.mock('@/lib/pending-operations/stage', () => ({
  insertStagedOperation: (...args: unknown[]) => insertMock(...args),
}))
const supersedeMock = vi.fn()
vi.mock('@/lib/pending-operations/identical-proposal', () => ({
  supersedeIdenticalProposals: (...args: unknown[]) => supersedeMock(...args),
}))

import { POST } from '../route'
import { withReadFailed, withRefusalForPerson } from '@/lib/pending-operations/kontantmetod-cutoff-staging'

const PERIOD = '22222222-2222-4222-8222-222222222222'

function call(id: string, body: unknown = {}) {
  return POST(
    createMockRequest(`/api/bookkeeping/fiscal-periods/${id}/kontantmetod-cutoff`, { method: 'POST', body }),
    { params: Promise.resolve({ id }) },
  )
}

const PREPARED = {
  title: stagedTitle('post_kontantmetod_cutoff')`Kontantmetodens bokslutsavgränsning: ${'2026'}`,
  params: { fiscal_period_id: PERIOD, period_end: '2026-12-31', preview_fingerprint: 'f'.repeat(64) },
  preview: { fiscal_period_id: PERIOD, period_end: '2026-12-31', carry_count: 2, entries: [] },
  periodEnd: '2026-12-31',
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: mockSupabase, error: null })
  requireWritePermissionMock.mockResolvedValue({ ok: true })
  prepareMock.mockResolvedValue(PREPARED)
  insertMock.mockResolvedValue({ row: { id: 'op-9', created_at: '2026-12-15T10:00:00.123456+00:00' } })
  supersedeMock.mockResolvedValue([])
})

describe('POST /api/bookkeeping/fiscal-periods/:id/kontantmetod-cutoff', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: mockSupabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call(PERIOD)).status).toBe(401)
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it('blocks a member without write access before reading anything', async () => {
    requireWritePermissionMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'forbidden' }, { status: 403 }) })
    expect((await call(PERIOD)).status).toBe(403)
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not the acknowledgement list', async () => {
    expect((await call(PERIOD, { acknowledge_filed_vat_periods: 'all' })).status).toBe(400)
    expect((await call(PERIOD, { manual_carries: [] })).status).toBe(400)
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that names no period of the company', async () => {
    const malformed = await call('not-a-uuid')
    expect(malformed.status).toBe(404)
    expect(prepareMock).not.toHaveBeenCalled()

    prepareMock.mockResolvedValue(null)
    const missing = await call(PERIOD)
    expect(missing.status).toBe(404)
    expect((await missing.json()).error.code).toBe('PERIOD_NOT_FOUND')
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('stages the proposal as the person and answers the operation to approve', async () => {
    const res = await call(PERIOD)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { operation_id: 'op-9' } })
    expect(prepareMock).toHaveBeenCalledWith(mockSupabase, 'company-1', {
      fiscalPeriodId: PERIOD,
      acknowledgedFiledVatPeriods: [],
      acknowledgedLegacyInvoiceIds: [],
    })
    expect(insertMock).toHaveBeenCalledWith(
      serviceClient,
      {
        companyId: 'company-1',
        userId: 'user-1',
        operationType: 'post_kontantmetod_cutoff',
        title: PREPARED.title,
        params: PREPARED.params,
        previewData: PREPARED.preview,
        actor: { type: 'user', label: 'anna@example.se' },
        dateForPeriodCheck: '2026-12-31',
      },
      expect.anything(),
    )
    // Pressed again with the books unchanged: the person's older identical card leaves the queue.
    expect(supersedeMock).toHaveBeenCalledWith(
      serviceClient,
      'company-1',
      { id: 'op-9', operationType: 'post_kontantmetod_cutoff', params: PREPARED.params, batchId: null, createdAt: '2026-12-15T10:00:00.123456+00:00' },
      { stager: { userId: 'user-1', actorType: 'user', actorId: null }, actorLabel: 'anna@example.se', channel: 'app' },
    )
  })

  it('passes the acknowledged filed VAT periods, and the compliance note to the approver', async () => {
    prepareMock.mockResolvedValue({ ...PREPARED, complianceNote: 'Momsdeklarationen är redan inlämnad för 2026-Q4.' })
    expect((await call(PERIOD, { acknowledge_filed_vat_periods: ['2026-Q4'] })).status).toBe(200)
    expect(prepareMock).toHaveBeenCalledWith(mockSupabase, 'company-1', expect.objectContaining({
      acknowledgedFiledVatPeriods: ['2026-Q4'],
    }))
    expect(insertMock.mock.calls[0]?.[1]).toMatchObject({ complianceNote: 'Momsdeklarationen är redan inlämnad för 2026-Q4.' })
  })

  it('answers a filed VAT period in Swedish, with the tax periods to acknowledge', async () => {
    prepareMock.mockRejectedValue(withRefusalForPerson(
      codedRefusal('KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED', 'The kontantmetoden cut-off changes the moms of a VAT period already filed: 2026-Q4.'),
      {
        messageSv: 'Kontantmetodens bokslutsavgränsning ändrar momsen i en momsperiod som redan är deklarerad: 2026-Q4 (inlämnad 2027-02-12).',
        messageEn: 'The cut-off changes the VAT of periods whose VAT return is already filed: 2026-Q4 (filed 2027-02-12).',
        filedVatPeriods: ['2026-Q4'],
      },
    ))
    const res = await call(PERIOD)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED')
    expect(body.error.message).toContain('2026-Q4 (inlämnad 2027-02-12)')
    expect(body.error.message_en).toContain('2026-Q4 (filed 2027-02-12)')
    // What the button shows, in each language.
    expect(getErrorMessage(body, { locale: 'sv' })).toContain('2026-Q4 (inlämnad 2027-02-12)')
    expect(getErrorMessage(body, { locale: 'en' })).toContain('2026-Q4 (filed 2027-02-12)')
    expect(body.error.details).toMatchObject({ filed_vat_periods: ['2026-Q4'] })
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('answers a coded refusal with the registry sentence', async () => {
    prepareMock.mockRejectedValue(codedRefusal('KONTANTMETOD_CUTOFF_ROWLESS_SUPPLIER_INVOICE', '1 supplier invoice(s) unpaid at the year end have no rows'))
    const res = await call(PERIOD)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('KONTANTMETOD_CUTOFF_ROWLESS_SUPPLIER_INVOICE')
    expect(body.error.message).toMatch(/saknar fakturarader/)
  })

  it('names the invoices of a coded refusal, in each language', async () => {
    prepareMock.mockRejectedValue(withRefusalForPerson(
      codedRefusal('KONTANTMETOD_CUTOFF_ROWLESS_SUPPLIER_INVOICE', '1 supplier invoice(s) unpaid at the year end have no rows'),
      {
        messageSv: 'Leverantörsfakturan saknar fakturarader. Fakturor: L-1.',
        messageEn: 'The supplier invoice has no rows. Invoices: L-1.',
        filedVatPeriods: [],
      },
    ))
    const res = await call(PERIOD)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(getErrorMessage(body, { locale: 'sv' })).toContain('Fakturor: L-1.')
    expect(getErrorMessage(body, { locale: 'en' })).toContain('Invoices: L-1.')
  })

  it('answers a refusal without a code as the cut-off refused, in each language', async () => {
    prepareMock.mockRejectedValue(withRefusalForPerson(
      new Error('Kontantmetodens bokslutsavgränsning kan bokföras först efter periodens slut'),
      {
        messageSv: 'Kontantmetodens bokslutsavgränsning kan bokföras först efter periodens slut',
        messageEn: 'The cash method year-end cut-off can be booked only after the fiscal year has ended.',
        filedVatPeriods: [],
      },
    ))
    const res = await call(PERIOD)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('KONTANTMETOD_CUTOFF_REFUSED')
    expect(getErrorMessage(body, { locale: 'sv' })).toBe('Kontantmetodens bokslutsavgränsning kan bokföras först efter periodens slut')
    expect(getErrorMessage(body, { locale: 'en' })).toBe('The cash method year-end cut-off can be booked only after the fiscal year has ended.')
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('answers a failed read as the failure it is, not as a refusal', async () => {
    // Swedish like the refusals, but no refusal: a 409 would hide it from
    // error tracking and show the database's text to the person.
    prepareMock.mockRejectedValue(new Error('Kontantmetodens bokslutsavgränsning kunde inte läsa fakturorna: canceling statement due to statement timeout'))
    const res = await call(PERIOD)
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(JSON.stringify(await res.json())).not.toContain('statement timeout')
  })

  it('answers a lock state that could not be read as a retryable failure, not as a locked date', async () => {
    prepareMock.mockRejectedValue(withReadFailed(codedRefusal(
      'KONTANTMETOD_CUTOFF_PERIOD_LOCKED',
      'The kontantmetoden cut-off has to book on 2026-12-31, and its lock state could not be read. Nothing was staged; try again shortly.',
    )))
    const res = await call(PERIOD)
    expect(res.status).toBe(503)
    expect((await res.json()).error.code).toBe('TRANSIENT_ERROR')
    expect(insertMock).not.toHaveBeenCalled()
  })
})
