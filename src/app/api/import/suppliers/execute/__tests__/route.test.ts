import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createMockRequest, parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const mockEmit = vi.fn().mockResolvedValue(undefined)
vi.mock('@/lib/events', () => ({ eventBus: { emit: (...a: unknown[]) => mockEmit(...a) } }))

const mockFetchAllRows = vi.fn()
vi.mock('@/lib/supabase/fetch-all', () => ({
  fetchAllRows: (...a: unknown[]) => mockFetchAllRows(...a),
}))

import { POST } from '../route'
import { getActiveCompanyId } from '@/lib/company/context'

const mockUser = { id: 'user-1', email: 'test@test.se' }
const ROUTE_CTX = { params: Promise.resolve({}) }
const mockActiveCompany = vi.mocked(getActiveCompanyId)

function supplier(rowIndex: number, name: string, orgNumber: string, overrides: Record<string, unknown> = {}) {
  return {
    row_index: rowIndex,
    name,
    supplier_type: 'swedish_business',
    org_number: orgNumber,
    email: null,
    phone: null,
    address_line1: null,
    address_line2: null,
    postal_code: null,
    city: null,
    country: 'SE',
    vat_number: null,
    bankgiro: null,
    plusgiro: null,
    clearing_number: null,
    account_number: null,
    iban: null,
    bic: null,
    default_payment_terms: 30,
    default_currency: 'SEK',
    notes: null,
    ...overrides,
  }
}

function makeRequest(body: unknown) {
  return createMockRequest('/api/import/suppliers/execute', { method: 'POST', body })
}

// What suppliers_insert answers once the session's active company is
// another: the policy asks for current_active_company_id().
const refusedByPolicy = { code: '42501', message: 'new row violates row-level security policy for table "suppliers"' }

describe('POST /api/import/suppliers/execute', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    mockFetchAllRows.mockReset()
    mockFetchAllRows.mockResolvedValue([])
  })

  afterEach(() => {
    mockActiveCompany.mockReset()
    mockActiveCompany.mockResolvedValue('company-1')
  })

  it('returns 401 for unauthenticated requests', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

    const res = await POST(makeRequest({ rows: [supplier(2, 'Acme AB', '5566778899')], update_duplicates: false }), ROUTE_CTX)

    expect(res.status).toBe(401)
  })

  it('returns 400 for a batch without rows', async () => {
    const res = await POST(makeRequest({ rows: [], update_duplicates: false }), ROUTE_CTX)

    expect(res.status).toBe(400)
    expect(findCall('suppliers', 'insert')).toBeUndefined()
  })

  it('creates the suppliers, announces them and records the run', async () => {
    enqueue({ data: { id: 's1', name: 'Acme AB', org_number: '5566778899', email: null } })
    enqueue({ data: { id: 'run-1' } })

    const res = await POST(makeRequest({ rows: [supplier(2, 'Acme AB', '556677-8899')], update_duplicates: false }), ROUTE_CTX)
    const { status, body } = await parseJsonResponse<{ data: { created: number; failed: number } }>(res)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ created: 1, failed: 0 })
    expect(findCall('suppliers', 'insert')![0]).toMatchObject({ company_id: 'company-1', org_number: '5566778899' })
    expect(findCall('register_import_runs', 'insert')![0]).toMatchObject({ created_ids: ['s1'] })
    expect(mockEmit).toHaveBeenCalledTimes(1)
  })

  describe('the active company switched in another tab mid-batch', () => {
    it('stops at the first refused row, keeps what went in before it and answers ACTIVE_COMPANY_CHANGED', async () => {
      enqueue({ data: { id: 's1', name: 'Acme AB', org_number: '5566778899', email: null } })
      enqueue({ error: refusedByPolicy })

      const res = await POST(makeRequest({
        rows: [
          supplier(2, 'Acme AB', '5566778899'),
          supplier(3, 'Beta AB', '5566778800'),
          supplier(4, 'Gamma AB', '5566778811'),
        ],
        update_duplicates: false,
      }), ROUTE_CTX)
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(409)
      expect(body.error.code).toBe('ACTIVE_COMPANY_CHANGED')
      // Gamma AB is never tried: it would be refused the same way.
      expect(findCalls('suppliers', 'insert')).toHaveLength(2)
      // What went in before the switch keeps its undo and its event.
      expect(findCall('register_import_runs', 'insert')![0]).toMatchObject({ created_ids: ['s1'] })
      expect(mockEmit).toHaveBeenCalledTimes(1)
    })

    it('stops at an update the switch hid from the session, once the session names another company', async () => {
      const existing = (id: string, name: string, orgNumber: string) => ({
        id, name, org_number: orgNumber, email: null, supplier_type: 'swedish_business', country: 'SE', vat_number: null, phone: null,
      })
      mockFetchAllRows.mockResolvedValue([existing('k1', 'Acme AB', '5566778899'), existing('k2', 'Beta AB', '5566778800')])
      // The company the request started in, then the one another tab switched to.
      let asked = 0
      mockActiveCompany.mockImplementation(async () => (asked++ === 0 ? 'company-1' : 'company-2'))
      enqueue({ data: { ...existing('k1', 'Acme AB', '5566778899'), phone: '08-1' } })
      // suppliers_update hides the row from the session: no row comes back.
      enqueue({ error: { code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object' } })

      const res = await POST(makeRequest({
        rows: [
          supplier(2, 'Acme AB', '5566778899', { phone: '08-1' }),
          supplier(3, 'Beta AB', '5566778800', { phone: '08-2' }),
        ],
        update_duplicates: true,
      }), ROUTE_CTX)
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(409)
      expect(body.error.code).toBe('ACTIVE_COMPANY_CHANGED')
      expect(findCall('register_import_runs', 'insert')![0]).toMatchObject({ updated_rows: [{ id: 'k1' }] })
    })

    it('still counts a row the database refuses for its own reason and goes on', async () => {
      enqueue({ data: { id: 's1', name: 'Acme AB', org_number: '5566778899', email: null } })
      enqueue({ error: { code: '23514', message: 'new row for relation "suppliers" violates check constraint' } })
      enqueue({ data: { id: 's3', name: 'Gamma AB', org_number: '5566778811', email: null } })

      const res = await POST(makeRequest({
        rows: [
          supplier(2, 'Acme AB', '5566778899'),
          supplier(3, 'Beta AB', '5566778800'),
          supplier(4, 'Gamma AB', '5566778811'),
        ],
        update_duplicates: false,
      }), ROUTE_CTX)
      const { status, body } = await parseJsonResponse<{ data: { created: number; failed: number } }>(res)

      expect(status).toBe(200)
      expect(body.data).toMatchObject({ created: 2, failed: 1 })
      // The session's company was asked after the refused row, and was the same.
      expect(mockActiveCompany).toHaveBeenCalledTimes(2)
    })
  })
})
