/**
 * Approving a year-end of a year that has no result to carry into equity
 * answers the sentence and the code Bokslut answers, not the English text the
 * service threw (it stood on the approvals page).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/core/bookkeeping/year-end-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/year-end-service')>()),
  executeYearEndClosing: vi.fn(),
}))

import { commitPendingOperation } from '../commit'
import { nothingToClose } from '@/lib/core/bookkeeping/nothing-to-close'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const PROPOSAL = {
  id: 'op-1',
  user_id: 'user-1',
  company_id: 'company-1',
  operation_type: 'run_year_end',
  status: 'pending',
  title: 'Bokslut: Räkenskapsår 2025',
  params: { fiscal_period_id: 'fp-1' },
  preview_data: {},
  result_data: null,
  actor_type: 'mcp_oauth',
  actor_id: null,
  actor_label: null,
  risk_level: 'high',
  created_at: '2026-12-01T00:00:00Z',
  resolved_at: null,
  updated_at: '2026-12-01T00:00:00Z',
} as unknown as PendingOperation

async function approve(failure: unknown) {
  vi.mocked(executeYearEndClosing).mockRejectedValue(failure)
  const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
  enqueue({ data: { id: 'op-1' } }) // CAS claim
  enqueue({ data: { id: 'op-1' } }) // the refusal on the row
  const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', PROPOSAL)
  return { result, written: findCalls('pending_operations', 'update').map(([row]) => row) }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: run_year_end with nothing to close', () => {
  it.each([
    ['YEAR_END_NO_ACTIVITY', []],
    ['YEAR_END_RESULT_ZERO', [{ account_number: '3001', account_name: 'Försäljning', amount: 500 }]],
  ])('answers %s in Swedish and keeps it on the proposal', async (code, resultAccountSummary) => {
    const { result, written } = await approve(nothingToClose({ closingLines: [], resultAccountSummary }))

    const sentence = getErrorEntry(code)!.message_sv
    expect(result).toMatchObject({ status: 'rejected', code, http_status: 409, error: sentence })
    expect(written.at(-1)).toMatchObject({
      status: 'rejected',
      rejection_category: 'failed',
      result_data: { reason: sentence, error_code: code },
    })
  })

  it('leaves any other failure as it was', async () => {
    const { result } = await approve(new Error('Bokslutsverifikationen balanserar inte'))
    expect(result).toMatchObject({ status: 'failed', http_status: 400, error: 'Bokslutsverifikationen balanserar inte' })
    expect(result.code).toBeUndefined()
  })
})
