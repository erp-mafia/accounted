/**
 * The approval door of the inline rättelse operations for the verifikat a K3
 * transition was booked with. The staging dry run refuses it already
 * (extensions/general/mcp-server/__tests__/operation-tools.test.ts); a
 * rättelse staged before the transition was booked still reaches the
 * database at approval, where correct_entry_metadata and
 * correct_entry_lines_inline refuse it with a registered PT409 name
 * (migration 20261210142317). The approval answers it as the registry's 409,
 * auto-rejected so it can be staged again, never as a 500.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: vi.fn().mockResolvedValue([]),
}))

import { commitPendingOperation } from '../commit'

const ENTRY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const LINE_ID = '11111111-1111-4111-8111-111111111111'

function pendingOperation(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'correct_entry_metadata',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'high',
    created_at: '2026-12-10T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-12-10T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe("approving an inline rättelse of the K3 transition's verifikat", () => {
  it.each([
    [
      'correct_entry_metadata',
      { journal_entry_id: ENTRY_ID, entry_date: '2026-06-30' },
      'JOURNAL_RATTELSE_K3_TRANSITION_DATE',
    ],
    [
      'correct_entry_lines_inline',
      { journal_entry_id: ENTRY_ID, strike_line_ids: [LINE_ID], lines: [{ account_number: '2099', debit_amount: 20600, credit_amount: 0 }] },
      'JOURNAL_RATTELSE_K3_TRANSITION_LINES',
    ],
  ])('%s: the refusal is rejected as the registry\'s 409, naming the verifikat', async (operationType, params, code) => {
    const { supabase } = createTableMockSupabase({
      // The claim, then the dispatcher's reject.
      pending_operations: [{ data: { id: 'op-1' } }, { data: null }],
      [`rpc:${operationType}`]: {
        data: null,
        error: { code: 'PT409', message: code, hint: 'reverse it (storno)', details: ENTRY_ID },
      },
    })

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      pendingOperation({ operation_type: operationType as PendingOperation['operation_type'], params }),
    )

    expect(result).toMatchObject({ status: 'rejected', auto_rejected: true, http_status: 409, code })
    expect(result.error).toMatch(/övergången till K3/)
    expect(result.data).toMatchObject({ journal_entry_id: ENTRY_ID })
  })
})
