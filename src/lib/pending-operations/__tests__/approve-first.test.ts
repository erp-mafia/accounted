/**
 * The rule for a proposal approved before the one it needs
 * (approve-first.ts). The retag's own path through the dispatcher is in
 * retag-line-dimensions-executor.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { DimensionValidationError, type DimensionValidationIssue } from '@/lib/bookkeeping/dimension-errors'
import type { PendingOperation } from '@/types'

const { mockCreateJournalEntry } = vi.hoisted(() => ({ mockCreateJournalEntry: vi.fn() }))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/operations/pending-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/operations/pending-type')>()),
  operationForPendingType: vi.fn(() => ({
    id: 'test.booking',
    load: async () => ({
      id: 'test.booking',
      input: { safeParse: (data: unknown) => ({ success: true, data }) },
      run: mockCreateJournalEntry,
    }),
  })),
}))

import { commitPendingOperation } from '../commit'
import { approveFirstRefusal, valuesMissingIn } from '../approve-first'
import { commitRefusalAnswer } from '../refusal-answer'
import { personRefusalText } from '../approval-refusal'

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

const unknown = (code: string): DimensionValidationIssue => ({ sie_dim_no: '1', code, reason: 'unknown_value', dimension_name: 'Kostnadsställe' })
const creating = (code: string, extra: Record<string, unknown> = {}) => ({
  id: `create-${code}`,
  title: `Nytt värde i Kostnadsställe: ${code}`,
  params: { sie_dim_no: 1, code, name: code },
  preview_data: { dimension_name: 'Kostnadsställe' },
  operation_number: 12,
  ...extra,
})

describe('valuesMissingIn', () => {
  it('gives the unknown values, and nothing once another reason is among them', () => {
    expect(valuesMissingIn([unknown('NORD')])).toEqual([{ sieDimNo: '1', code: 'NORD' }])
    expect(valuesMissingIn([unknown('NORD'), { sie_dim_no: '1', code: 'SYD', reason: 'archived_value' }])).toBeNull()
    expect(valuesMissingIn([{ sie_dim_no: '20', code: null, reason: 'unknown_dimension' }])).toBeNull()
    expect(valuesMissingIn([])).toBeNull()
  })
})

describe('approveFirstRefusal', () => {
  it('names every proposal once, and the same code under another dimension is another value', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [creating('NORD'), creating('SYD', { operation_number: 13 })], error: null })
    const both = await approveFirstRefusal(supabase as never, 'company-1', [
      { sieDimNo: '1', code: 'NORD' },
      { sieDimNo: '1', code: 'NORD' },
      { sieDimNo: '1', code: 'SYD' },
    ])
    expect(both?.error).toBe(
      'Förslaget väntar fortfarande: godkänn först förslag 12 som skapar NORD (Kostnadsställe) och förslag 13 som skapar SYD (Kostnadsställe), och sedan det här.',
    )

    enqueue({ data: [creating('NORD')], error: null })
    expect(await approveFirstRefusal(supabase as never, 'company-1', [{ sieDimNo: '6', code: 'NORD' }])).toBeNull()
  })

  it('reads as a whole sentence in the app, also for a code with an underscore', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    for (const code of ['NORD', 'NORD_2']) {
      enqueue({ data: [creating(code)], error: null })
      const refusal = await approveFirstRefusal(supabase as never, 'company-1', [{ sieDimNo: '1', code }])
      // What the app's commit route answers: the executor's sentence cleaned
      // for a person, else the refusal's own pair.
      expect(personRefusalText(refusal?.error) ?? commitRefusalAnswer({ error: refusal?.error, data: refusal?.data }).messageSv).toBe(
        `Förslaget väntar fortfarande: godkänn först förslag 12 som skapar ${code} (Kostnadsställe), och sedan det här.`,
      )
    }
  })
})

describe('commitPendingOperation: a booking tagged with a value that waits in another proposal', () => {
  const op = {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'create_account',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    risk_level: 'low',
    created_at: '2026-07-02T00:00:00Z',
  } as unknown as PendingOperation

  it.each([
    ['thrown by the booking', () => { throw new DimensionValidationError([unknown('NORD')]) }],
    ['answered by a register check', async () => ({ ok: false, code: 'DIMENSION_VALIDATION_FAILED', details: { issues: [unknown('NORD')] }, messageSv: 'Okänt värde.' })],
  ])('goes back to pending: %s', async (_name, run) => {
    mockCreateJournalEntry.mockImplementation(run)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: [creating('NORD')], error: null }) // waiting proposals
    enqueue({ data: null, error: null }) // the claim is released

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({ status: 'failed', code: 'PENDING_OPERATION_APPROVE_FIRST', operation_status: 'pending' })
  })

  it('stays refused when nothing that waits creates the value', async () => {
    mockCreateJournalEntry.mockImplementation(() => { throw new DimensionValidationError([unknown('NORD')]) })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: { id: 'op-1' }, error: null })

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({ status: 'failed', http_status: 400, operation_status: 'rejected' })
  })
})
