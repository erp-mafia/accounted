import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { UnsavedArrivals } from '@/lib/inkorg/unsaved-arrivals'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('11111111-1111-4111-8111-111111111111'),
  getActiveCompanyId: vi.fn().mockResolvedValue('11111111-1111-4111-8111-111111111111'),
}))
const readMock = vi.fn()
vi.mock('@/lib/inkorg/unsaved-arrivals', () => ({
  readUnsavedArrivals: (...args: unknown[]) => readMock(...args),
}))

import { GET } from '../route'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const mockUser = { id: 'user-1', email: 'test@test.se' }

function request() {
  return new Request('http://localhost/api/inkorg/unsaved-arrivals')
}

const ARRIVALS: UnsavedArrivals = {
  days: 30,
  count: 1,
  newest_at: '2026-12-05T14:32:07.123456+00:00',
  arrivals: [
    {
      key: 'ev-1:0',
      email_id: 'email-1',
      occurred_at: '2026-12-05T14:32:07.123456+00:00',
      reason: 'already_had',
      count: 1,
      file_names: ['faktura.pdf'],
      earlier: {
        inbox_item_id: 'item-1',
        state: 'booked',
        document_id: 'doc-1',
        journal_entry_id: 'je-158',
        voucher: 'A158',
        supplier_invoice_id: null,
      },
    },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  readMock.mockResolvedValue(ARRIVALS)
})

describe('GET /api/inkorg/unsaved-arrivals', () => {
  it('returns 401 when not signed in, and reads nothing', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const res = await GET(request(), createMockRouteParams({}))
    expect(res.status).toBe(401)
    expect(readMock).not.toHaveBeenCalled()
  })

  it('answers what arrived after the person\'s own seen mark for this company, with the company the mark is kept under', async () => {
    enqueue({
      data: {
        ui_state: {
          inbox_unsaved_seen: {
            [COMPANY]: '2026-12-01T10:00:00.000Z',
            // Another company's mark is not this one's.
            '22222222-2222-4222-8222-222222222222': '2026-12-06T10:00:00.000Z',
          },
        },
      },
    })

    const { status, body } = await parseJsonResponse<{ data: UnsavedArrivals & { company_id: string } }>(
      await GET(request(), createMockRouteParams({})),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ ...ARRIVALS, company_id: COMPANY })
    expect(readMock).toHaveBeenCalledWith(mockSupabase, COMPANY, { seenUntil: '2026-12-01T10:00:00.000Z' })
    // The person's own preferences row.
    expect(findCalls('user_preferences', 'eq')).toContainEqual(['user_id', 'user-1'])
  })

  it('reads everything in the window when the person has no mark, or the mark cannot be read', async () => {
    enqueue({ data: null })
    expect((await GET(request(), createMockRouteParams({}))).status).toBe(200)
    expect(readMock).toHaveBeenLastCalledWith(mockSupabase, COMPANY, { seenUntil: null })

    enqueue({ data: null, error: { message: 'permission denied' } })
    expect((await GET(request(), createMockRouteParams({}))).status).toBe(200)
    expect(readMock).toHaveBeenLastCalledWith(mockSupabase, COMPANY, { seenUntil: null })
  })

  it('answers 500 when the read fails, never an empty list', async () => {
    enqueue({ data: null })
    readMock.mockRejectedValue(new Error('unsaved arrivals read: item read failed: timeout'))
    const res = await GET(request(), createMockRouteParams({}))
    expect(res.status).toBe(500)
  })
})
