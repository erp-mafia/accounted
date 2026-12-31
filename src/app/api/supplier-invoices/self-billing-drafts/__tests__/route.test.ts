/**
 * The dashboard doors of the self-billing drafts (#4105): list, Ta bort,
 * Utfärda and Förhandsgranska. The rules are the service's
 * (lib/supplier-invoices/self-billing/__tests__/drafts.test.ts); this is
 * about auth, the uuid gate, the error envelope and the success bodies.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

const { mockService } = vi.hoisted(() => ({
  mockService: {
    listSelfBillingDrafts: vi.fn(),
    deleteSelfBillingDraft: vi.fn(),
    issueSelfBillingDraft: vi.fn(),
    renderSelfBillingDraftPdf: vi.fn(),
  },
}))
vi.mock('@/lib/supplier-invoices/self-billing/drafts', () => mockService)

import { GET as listDrafts } from '../route'
import { DELETE as deleteDraft } from '../[id]/route'
import { POST as issueDraft } from '../[id]/issue/route'
import { GET as draftPdf } from '../[id]/pdf/route'

const DRAFT_ID = '22222222-2222-4222-8222-222222222222'
const BASE = '/api/supplier-invoices/self-billing-drafts'

function signedIn() {
  const { supabase } = createTableMockSupabase({})
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'test@test.se' }, supabase, error: null })
}

function signedOut() {
  requireAuthMock.mockResolvedValue({
    user: null,
    supabase: {},
    error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  signedIn()
})

describe('GET /api/supplier-invoices/self-billing-drafts', () => {
  it('returns 401 when not authenticated', async () => {
    signedOut()
    expect((await listDrafts(createMockRequest(BASE), createMockRouteParams({}))).status).toBe(401)
    expect(mockService.listSelfBillingDrafts).not.toHaveBeenCalled()
  })

  it('answers the company\'s drafts', async () => {
    mockService.listSelfBillingDrafts.mockResolvedValue({ ok: true, data: { drafts: [{ id: DRAFT_ID, total: 1250 }] } })
    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(await listDrafts(createMockRequest(BASE), createMockRouteParams({})))
    expect(status).toBe(200)
    expect(body.data).toEqual([{ id: DRAFT_ID, total: 1250 }])
    expect(mockService.listSelfBillingDrafts).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }))
  })
})

describe('DELETE /api/supplier-invoices/self-billing-drafts/[id]', () => {
  const del = (id = DRAFT_ID) => deleteDraft(createMockRequest(`${BASE}/${id}`, { method: 'DELETE' }), createMockRouteParams({ id }))

  it('returns 401 when not authenticated', async () => {
    signedOut()
    expect((await del()).status).toBe(401)
  })

  it('answers 404 for an id that is not a uuid, before the service', async () => {
    const res = await del('not-a-uuid')
    expect(res.status).toBe(404)
    expect(mockService.deleteSelfBillingDraft).not.toHaveBeenCalled()
  })

  it('answers the service\'s refusal in the error envelope', async () => {
    mockService.deleteSelfBillingDraft.mockResolvedValue({ ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await del())
    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_SELF_BILL_DRAFT_BUSY')
  })

  it('deletes the draft', async () => {
    mockService.deleteSelfBillingDraft.mockResolvedValue({ ok: true, data: { id: DRAFT_ID, deleted: true } })
    const { status, body } = await parseJsonResponse<{ success: boolean }>(await del())
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(mockService.deleteSelfBillingDraft).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1' }), DRAFT_ID)
  })
})

describe('POST /api/supplier-invoices/self-billing-drafts/[id]/issue', () => {
  const issue = (id = DRAFT_ID) =>
    issueDraft(createMockRequest(`${BASE}/${id}/issue`, { method: 'POST' }), createMockRouteParams({ id }))

  it('returns 401 when not authenticated', async () => {
    signedOut()
    expect((await issue()).status).toBe(401)
    expect(mockService.issueSelfBillingDraft).not.toHaveBeenCalled()
  })

  it('answers 404 for a draft that is gone', async () => {
    mockService.issueSelfBillingDraft.mockResolvedValue({ ok: false, code: 'SI_SELF_BILL_DRAFT_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await issue())
    expect(status).toBe(404)
    expect(body.error.code).toBe('SI_SELF_BILL_DRAFT_NOT_FOUND')
  })

  it('answers the registration\'s refusal (400) with its details', async () => {
    mockService.issueSelfBillingDraft.mockResolvedValue({
      ok: false,
      code: 'SI_SELF_BILL_PARTY_INCOMPLETE',
      details: { missing: ['seller.address'] },
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(await issue())
    expect(status).toBe(400)
    expect(body.error).toMatchObject({ code: 'SI_SELF_BILL_PARTY_INCOMPLETE', details: { missing: ['seller.address'] } })
  })

  it('answers the issued invoice with its number', async () => {
    mockService.issueSelfBillingDraft.mockResolvedValue({
      ok: true,
      data: { draft_id: DRAFT_ID, supplier_invoice_id: 'si-7', supplier_invoice_number: 'SF-007', already_issued: false },
    })
    const { status, body } = await parseJsonResponse<{ data: { supplier_invoice_number: string }; warnings: unknown[] }>(await issue())
    expect(status).toBe(200)
    expect(body.data.supplier_invoice_number).toBe('SF-007')
    expect(body.warnings).toEqual([])
  })

  it('answers what the issue could not finish, in both languages', async () => {
    mockService.issueSelfBillingDraft.mockResolvedValue({
      ok: true,
      data: { draft_id: DRAFT_ID, supplier_invoice_id: 'si-7', supplier_invoice_number: 'SF-007', already_issued: false },
      warnings: [{ code: 'ACCRUAL_SCHEDULE_FAILED', message_sv: 'svensk text', message_en: 'English text' }],
    })
    const { status, body } = await parseJsonResponse<{ warnings: unknown[] }>(await issue())
    expect(status).toBe(200)
    expect(body.warnings).toEqual([{ code: 'ACCRUAL_SCHEDULE_FAILED', message: 'svensk text', message_en: 'English text' }])
  })
})

describe('GET /api/supplier-invoices/self-billing-drafts/[id]/pdf', () => {
  const pdf = (query = '', id = DRAFT_ID) => draftPdf(createMockRequest(`${BASE}/${id}/pdf${query}`), createMockRouteParams({ id }))

  it('returns 401 when not authenticated', async () => {
    signedOut()
    expect((await pdf()).status).toBe(401)
  })

  it('answers 404 for a draft that is gone', async () => {
    mockService.renderSelfBillingDraftPdf.mockResolvedValue({ ok: false, code: 'SI_SELF_BILL_DRAFT_NOT_FOUND' })
    expect((await pdf()).status).toBe(404)
  })

  it('opens the preview inline on request', async () => {
    mockService.renderSelfBillingDraftPdf.mockResolvedValue({
      ok: true,
      buffer: Buffer.from('%PDF-1.3 draft'),
      filename: 'Utkast Självfaktura Exempel Energi AB.pdf',
    })
    const res = await pdf('?disposition=inline')
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Content-Disposition')).toMatch(/^inline;/)
  })
})
