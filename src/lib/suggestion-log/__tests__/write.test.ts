import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { insertDecisionRows } from '../write'

const createServiceClientNoCookies = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies }))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('insertDecisionRows', () => {
  it("inserts with the server's client, and answers what the database answered", async () => {
    const server = createQueuedMockSupabase()
    server.enqueue({ data: null, error: { message: 'refused', code: '23503' } })
    createServiceClientNoCookies.mockReturnValue(server.supabase)
    const rows = [{ company_id: 'company-1', kind: 'bank_line' }]

    const { error } = await insertDecisionRows(rows)

    expect(server.calls).toEqual([{ table: 'suggestion_log', method: 'insert', args: [rows] }])
    expect(error).toMatchObject({ code: '23503' })
  })
})
