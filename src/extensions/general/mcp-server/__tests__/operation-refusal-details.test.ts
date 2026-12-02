/**
 * An operation's refusal reaches the agent with its details over MCP, as it
 * does on v1 and the session routes. Before, the MCP envelope kept details
 * only for an allowlist of codes, so staging budget amounts on accounts
 * missing from the chart answered BUDGET_ACCOUNT_NOT_FOUND with a remediation
 * pointing at details.account_numbers, and no details at all.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

import { tools } from '../server'
import { toToolError } from '../tool-result'

const upsertBudgetLines = tools.find((t) => t.name === 'gnubok_upsert_budget_lines')!

const BUDGET_ID = '7c1d0000-0000-4000-8000-000000000001'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('operation refusal details over MCP', () => {
  it('staging amounts on accounts missing from the chart names them in details.account_numbers', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: BUDGET_ID, archived_at: null } })
    // The preview RPC's answer, as the migration builds it.
    enqueue({ data: { ok: false, code: 'BUDGET_ACCOUNT_NOT_FOUND', account_numbers: ['6070', '6310'] } })

    let thrown: unknown
    try {
      await upsertBudgetLines.execute(
        {
          budget_id: BUDGET_ID,
          lines: [
            { account_number: '6310', month: '2027-01', amount: 500 },
            { account_number: '6070', month: '2027-01', amount: 300 },
          ],
        },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      )
    } catch (err) {
      thrown = err
    }

    const error = toToolError(thrown, { toolName: 'gnubok_upsert_budget_lines' }).error
    expect(error.code).toBe('BUDGET_ACCOUNT_NOT_FOUND')
    expect(error.remediation?.description).toContain('details.account_numbers')
    expect(error.details).toEqual({ account_numbers: ['6070', '6310'] })
  })
})
