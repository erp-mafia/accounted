/**
 * The pay-file import's dashboard doors: POST /api/salary/pay-import/preview
 * and POST /api/salary/pay-import, the register list and delete
 * (/api/salary/pay-inputs) and the saved code mappings
 * (/api/salary/pay-code-maps). Runs through the real withRouteContext
 * wrapper; the services are mocked (lib/salary/pay-import tests them).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...args: unknown[]) => requireWriteMock(...args) }))

const svc = vi.hoisted(() => ({
  previewPayImport: vi.fn(),
  commitPayImport: vi.fn(),
  listCompanyPayInputs: vi.fn(),
  deletePayInputs: vi.fn(),
  listPayCodeMaps: vi.fn(),
  updatePayCodeMap: vi.fn(),
  deletePayCodeMap: vi.fn(),
}))
vi.mock('@/lib/salary/pay-import/import', () => ({
  previewPayImport: svc.previewPayImport,
  commitPayImport: svc.commitPayImport,
}))
vi.mock('@/lib/salary/pay-inputs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/pay-inputs')>()),
  listCompanyPayInputs: svc.listCompanyPayInputs,
  deletePayInputs: svc.deletePayInputs,
}))
vi.mock('@/lib/salary/pay-import/code-maps', () => ({
  listPayCodeMaps: svc.listPayCodeMaps,
  updatePayCodeMap: svc.updatePayCodeMap,
  deletePayCodeMap: svc.deletePayCodeMap,
}))

import { POST as PREVIEW } from '../preview/route'
import { POST as COMMIT } from '../route'
import { DELETE as DELETE_INPUTS, GET as LIST_INPUTS } from '../../pay-inputs/route'
import { GET as LIST_MAPS } from '../../pay-code-maps/route'
import { DELETE as DELETE_MAP, PATCH as PATCH_MAP } from '../../pay-code-maps/[id]/route'

const MAP_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const TYPE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const CSV = 'Anstnr;Datum;Kod;Antal\n117;2026-11-14;OB1;2\n'

function upload(path: string, fields: { file?: string; decisions?: string } = { file: CSV }) {
  const form = new FormData()
  if (fields.file !== undefined) form.set('file', new File([fields.file], 'planday.csv', { type: 'text/csv' }))
  if (fields.decisions !== undefined) form.set('decisions', fields.decisions)
  return new Request(`http://localhost:3000${path}`, { method: 'POST', body: form })
}

const unauthenticated = { user: null, supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
const forbidden = { ok: false, response: NextResponse.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }) }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('POST /api/salary/pay-import/preview', () => {
  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue(unauthenticated)
    expect((await PREVIEW(upload('/api/salary/pay-import/preview'), {} as never)).status).toBe(401)
  })

  it('returns 403 for a member who cannot read a file in, and parses nothing', async () => {
    requireWriteMock.mockResolvedValue(forbidden)
    expect((await PREVIEW(upload('/api/salary/pay-import/preview'), {} as never)).status).toBe(403)
    expect(svc.previewPayImport).not.toHaveBeenCalled()
  })

  it('refuses a request without a file', async () => {
    const response = await PREVIEW(upload('/api/salary/pay-import/preview', {}), {} as never)
    expect(response.status).toBe(400)
    expect((await parseJsonResponse<{ error: { code: string } }>(response)).body.error.code).toBe('PAY_IMPORT_NO_FILE')
  })

  it('refuses choices that are not JSON or not choices', async () => {
    for (const decisions of ['{not json', JSON.stringify({ codes: { '310': { pay_type_id: 'nope' } } })]) {
      const response = await PREVIEW(upload('/api/salary/pay-import/preview', { file: CSV, decisions }), {} as never)
      expect(response.status).toBe(400)
    }
    expect(svc.previewPayImport).not.toHaveBeenCalled()
  })

  it('passes the decoded file and the choices, and words a register refusal', async () => {
    svc.previewPayImport.mockResolvedValue({
      ok: true,
      data: {
        file: { format: 'csv', version: null, program: null, transactions: 1 },
        plan: { blocking: [] },
        amounts: {},
        refusal: { ok: false, code: 'SALARY_RUN_NOT_FOUND', details: { salary_run_id: 'r' } },
      },
    })
    const decisions = { codes: { '410': { skip: true } }, employees: { '107': { employee_id: TYPE_ID } } }
    const response = await PREVIEW(upload('/api/salary/pay-import/preview', { file: CSV, decisions: JSON.stringify(decisions) }), {} as never)
    expect(response.status).toBe(200)
    expect(svc.previewPayImport).toHaveBeenCalledWith(expect.objectContaining({ supabase, companyId: 'company-1' }), {
      text: CSV,
      decisions: { codes: { '410': { skip: true } }, employees: { '107': { employee_id: TYPE_ID, save_number: true } } },
    })
    const { body } = await parseJsonResponse<{ data: { filename: string; refusal: { code: string; message: string | null } } }>(response)
    expect(body.data.filename).toBe('planday.csv')
    expect(body.data.refusal.code).toBe('SALARY_RUN_NOT_FOUND')
  })
})

describe('POST /api/salary/pay-import', () => {
  it('returns 401 when unauthenticated, and 403 for a member who cannot write', async () => {
    requireAuthMock.mockResolvedValue(unauthenticated)
    expect((await COMMIT(upload('/api/salary/pay-import'), {} as never)).status).toBe(401)
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue(forbidden)
    expect((await COMMIT(upload('/api/salary/pay-import'), {} as never)).status).toBe(403)
    expect(svc.commitPayImport).not.toHaveBeenCalled()
  })

  it('answers what still needs a choice', async () => {
    svc.commitPayImport.mockResolvedValue({
      ok: false,
      code: 'PAY_IMPORT_NEEDS_CHOICES',
      details: { blocking: [{ reason: 'code_unresolved', code: '410' }] },
    })
    const response = await COMMIT(upload('/api/salary/pay-import'), {} as never)
    expect(response.status).toBe(409)
    const { body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(response)
    expect(body.error).toMatchObject({ code: 'PAY_IMPORT_NEEDS_CHOICES', details: { blocking: [{ code: '410' }] } })
  })

  it('reads the file in and answers what it wrote', async () => {
    const data = { source: 'csv', window: { from: '2026-11-14', to: '2026-11-14' }, pay_inputs: 1, pay_inputs_deleted: 0, worked_days: 0, absence_days: 0, pay_types_created: 0 }
    svc.commitPayImport.mockResolvedValue({ ok: true, data })
    const response = await COMMIT(upload('/api/salary/pay-import'), {} as never)
    expect(response.status).toBe(200)
    expect((await parseJsonResponse<{ data: unknown }>(response)).body.data).toEqual(data)
  })
})

describe('/api/salary/pay-inputs', () => {
  it('lists a window with the pay type codes, and refuses a window over 92 days', async () => {
    svc.listCompanyPayInputs.mockResolvedValue({ ok: true, data: [], payTypeCodes: new Map() })
    const ok = await LIST_INPUTS(createMockRequest('/api/salary/pay-inputs', { searchParams: { from: '2026-11-01', to: '2026-11-30' } }), {} as never)
    expect(ok.status).toBe(200)
    expect(svc.listCompanyPayInputs.mock.calls[0][1]).toMatchObject({ companyId: 'company-1', from: '2026-11-01', to: '2026-11-30' })
    const tooLong = await LIST_INPUTS(createMockRequest('/api/salary/pay-inputs', { searchParams: { from: '2026-01-01', to: '2026-12-31' } }), {} as never)
    expect(tooLong.status).toBe(400)
  })

  it('deletes one sender\'s rows in a window, and needs the sender', async () => {
    svc.deletePayInputs.mockResolvedValue({ ok: true, data: { deleted_count: 4 } })
    const missing = await DELETE_INPUTS(createMockRequest('/api/salary/pay-inputs', { method: 'DELETE', searchParams: { from: '2026-11-01', to: '2026-11-30' } }), {} as never)
    expect(missing.status).toBe(400)
    const response = await DELETE_INPUTS(
      createMockRequest('/api/salary/pay-inputs', { method: 'DELETE', searchParams: { source: 'planday', from: '2026-11-01', to: '2026-11-30' } }),
      {} as never,
    )
    expect(response.status).toBe(200)
    expect(svc.deletePayInputs).toHaveBeenCalledWith(supabase, { companyId: 'company-1', source: 'planday', from: '2026-11-01', to: '2026-11-30', employeeId: undefined })
  })
})

describe('/api/salary/pay-code-maps', () => {
  const params = (id: string) => ({ params: Promise.resolve({ id }) })

  it('lists the saved mappings', async () => {
    svc.listPayCodeMaps.mockResolvedValue({ ok: true, data: [{ id: MAP_ID }] })
    const response = await LIST_MAPS(createMockRequest('/api/salary/pay-code-maps'), {} as never)
    expect((await parseJsonResponse<{ data: unknown[] }>(response)).body.data).toEqual([{ id: MAP_ID }])
  })

  it('points a mapping at a pay type or at none, and answers 404 for one that is gone', async () => {
    svc.updatePayCodeMap.mockResolvedValue({ ok: true, data: { id: MAP_ID } })
    const ok = await PATCH_MAP(createMockRequest(`/api/salary/pay-code-maps/${MAP_ID}`, { method: 'PATCH', body: { pay_type_id: null } }), params(MAP_ID))
    expect(ok.status).toBe(200)
    expect(svc.updatePayCodeMap).toHaveBeenCalledWith(supabase, { companyId: 'company-1', id: MAP_ID, payTypeId: null })
    const invalid = await PATCH_MAP(createMockRequest(`/api/salary/pay-code-maps/${MAP_ID}`, { method: 'PATCH', body: { pay_type_id: 'x' } }), params(MAP_ID))
    expect(invalid.status).toBe(400)
    svc.deletePayCodeMap.mockResolvedValue({ ok: false, code: 'PAY_CODE_MAP_NOT_FOUND' })
    const gone = await DELETE_MAP(createMockRequest(`/api/salary/pay-code-maps/${MAP_ID}`, { method: 'DELETE' }), params(MAP_ID))
    expect(gone.status).toBe(404)
  })
})
