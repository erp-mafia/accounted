/**
 * gnubok_approve_pending_operation with operation_ids: several of one
 * company's operations in one call.
 *
 * Agents approving their proposals one call each stopped part way and left
 * the rest pending. One call settles them, but each operation keeps the gates
 * a single approval has: high-risk ones need their own acknowledgment and
 * web-only ones a person in the app, so both are only listed, like one that
 * skips the check for double booking; an id that is not this company's is
 * reported as not found; nothing is ever approved with confirmed=true on the
 * caller's behalf.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const commitSpy = vi.fn()
vi.mock('@/lib/pending-operations/commit', () => ({
  commitPendingOperation: (...args: unknown[]) => commitSpy(...args),
}))

import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'
import { tools } from '../server'

const approve = tools.find((t) => t.name === 'gnubok_approve_pending_operation')!

const ID = {
  low: '11111111-1111-4111-8111-111111111111',
  medium: '22222222-2222-4222-8222-222222222222',
  high: '33333333-3333-4333-8333-333333333333',
  webOnly: '44444444-4444-4444-8444-444444444444',
  settled: '55555555-5555-4555-8555-555555555555',
  elsewhere: '66666666-6666-4666-8666-666666666666',
}

function operation(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    operation_type: 'categorize_transaction',
    company_id: 'company-1',
    status: 'pending',
    risk_level: 'medium',
    params: {},
    result_data: null,
    ...overrides,
  }
}

const run = (supabase: unknown, args: Record<string, unknown>) =>
  approve.execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' }) as Promise<Record<string, unknown>>

beforeEach(() => {
  vi.clearAllMocks()
  commitSpy.mockResolvedValue({ status: 'committed', data: {}, operation_status: 'committed' })
})

describe('gnubok_approve_pending_operation: operation_ids', () => {
  it('commits the low and medium ones and only lists what needs its own approval', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: [
        operation(ID.low, { risk_level: 'low' }),
        operation(ID.medium),
        operation(ID.high, { operation_type: 'create_voucher', risk_level: 'high' }),
        operation(ID.webOnly, { operation_type: 'create_grant' }),
        operation(ID.settled, { status: 'committed' }),
      ],
      error: null,
    })

    const result = await run(supabase, {
      operation_ids: [ID.low, ID.medium, ID.high, ID.webOnly, ID.settled, ID.elsewhere],
    })

    // Read within this company only: an id staged elsewhere is not found here.
    expect(findCall('pending_operations', 'eq')).toEqual(['company_id', 'company-1'])
    expect(commitSpy).toHaveBeenCalledTimes(2)
    for (const [call] of commitSpy.mock.calls) {
      expect((call as { confirmed?: boolean }).confirmed).not.toBe(true)
    }
    expect(result).toMatchObject({ status: 'batch', committed: 2, skipped: 3, failed: 1 })
    expect(result.results).toEqual([
      expect.objectContaining({ operation_id: ID.low, status: 'committed' }),
      expect.objectContaining({ operation_id: ID.medium, status: 'committed' }),
      expect.objectContaining({ operation_id: ID.high, status: 'skipped', reason: 'high_risk_requires_individual_approval' }),
      expect.objectContaining({ operation_id: ID.webOnly, status: 'skipped', reason: 'person_approves_in_app' }),
      expect.objectContaining({ operation_id: ID.settled, status: 'skipped', reason: 'not_pending', operation_status: 'committed' }),
      expect.objectContaining({ operation_id: ID.elsewhere, status: 'failed', error_code: 'NOT_FOUND' }),
    ])
  })

  it('leaves out one that skips the check for double booking, as the app does, and hands on its warning', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const warning = 'Varningen för dubbel bokföring hoppas över: verifikat A12 (2026-12-20) bokför redan samma belopp.'
    enqueue({
      data: [
        operation(ID.low, { params: { allow_duplicate: false } }),
        operation(ID.medium, { params: { allow_duplicate: true }, preview_data: { compliance_warning: warning } }),
        operation(ID.high, { risk_level: 'low', params: { allow_duplicate: true }, preview_data: {} }),
      ],
      error: null,
    })

    const result = await run(supabase, { operation_ids: [ID.low, ID.medium, ID.high] })

    expect(commitSpy.mock.calls.map((call) => (call[3] as { id: string }).id)).toEqual([ID.low])
    expect(result).toMatchObject({ status: 'batch', committed: 1, skipped: 2, failed: 0 })
    const [, warned, older] = result.results as Array<Record<string, unknown>>
    expect(warned).toMatchObject({
      operation_id: ID.medium,
      status: 'skipped',
      reason: 'skips_duplicate_check_requires_individual_approval',
      message: expect.stringContaining('approve it alone with operation_id'),
      compliance_warning: warning,
    })
    expect(older).toMatchObject({ operation_id: ID.high, status: 'skipped', reason: 'skips_duplicate_check_requires_individual_approval' })
    expect(older).not.toHaveProperty('compliance_warning')
  })

  it('reports a commit that fails and goes on with the rest', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [operation(ID.low), operation(ID.medium)], error: null })
    commitSpy
      .mockResolvedValueOnce({
        status: 'failed',
        error: 'Möjlig dubblettbokföring',
        code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
        data: { message_en: 'Possible duplicate booking', remediation: { description: 'Match the invoice instead.' }, candidates: [] },
        operation_status: 'rejected',
      })
      .mockResolvedValueOnce({ status: 'committed', data: {}, operation_status: 'committed' })

    const result = await run(supabase, { operation_ids: [ID.low, ID.medium] })

    expect(result).toMatchObject({ status: 'batch', committed: 1, skipped: 0, failed: 1 })
    expect(result.results).toEqual([
      expect.objectContaining({
        operation_id: ID.low,
        status: 'failed',
        error: 'Möjlig dubblettbokföring',
        message_en: 'Possible duplicate booking',
        remediation: { description: 'Match the invoice instead.' },
        error_code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
      }),
      expect.objectContaining({ operation_id: ID.medium, status: 'committed' }),
    ])
  })

  it('names the verifikat of an operation that ended half done', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [operation(ID.low)], error: null })
    commitSpy.mockResolvedValueOnce({
      status: 'failed',
      error: 'En verifikation bokfördes, men sedan gick något fel.',
      code: 'partial_commit',
      data: { posted_ids: { journal_entry_id: 'je-1' }, message_en: 'A voucher was booked, but then something went wrong.' },
      operation_status: 'failed_partial',
    })

    const result = await run(supabase, { operation_ids: [ID.low] })

    expect(result.results).toEqual([
      expect.objectContaining({
        operation_id: ID.low,
        status: 'failed',
        error_code: 'partial_commit',
        operation_status: 'failed_partial',
        posted_ids: { journal_entry_id: 'je-1' },
      }),
    ])
  })

  it('says none of the database\'s words when an approval throws, and goes on with the rest', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [operation(ID.low), operation(ID.medium)], error: null })
    commitSpy.mockRejectedValueOnce(new Error('free email count failed: canceling statement due to statement timeout'))

    const result = await run(supabase, { operation_ids: [ID.low, ID.medium] })

    expect(result).toMatchObject({ status: 'batch', committed: 1, failed: 1 })
    const [first, second] = result.results as Array<Record<string, unknown>>
    expect(first).toMatchObject({ operation_id: ID.low, status: 'failed', message_en: 'free email count failed.' })
    expect(first!.error).toMatch(/^Ett oväntat fel uppstod/)
    expect(JSON.stringify(first)).not.toContain('statement timeout')
    expect(second).toMatchObject({ operation_id: ID.medium, status: 'committed' })
  })

  // crm#1908: the rows of this answer carry no data, so a retag that left
  // lines untagged read as a bare 'committed' here.
  it('says which committed operation went through only in part', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        operation(ID.low, { operation_type: 'retag_line_dimensions' }),
        operation(ID.medium, { operation_type: 'retag_line_dimensions' }),
      ],
      error: null,
    })
    const warning = 'PARTIAL: 4 of 9 lines were NOT tagged (4 period_closed).'
    commitSpy
      .mockResolvedValueOnce({ status: 'committed', data: { outcome: 'partial', warning, retagged: 5 }, operation_status: 'committed' })
      .mockResolvedValueOnce({ status: 'committed', data: { outcome: 'complete', retagged: 2 }, operation_status: 'committed' })

    const result = await run(supabase, { operation_ids: [ID.low, ID.medium] })

    expect(result).toMatchObject({ status: 'batch', committed: 2, failed: 0 })
    const [first, second] = result.results as Array<Record<string, unknown>>
    expect(first).toMatchObject({ operation_id: ID.low, status: 'committed', warning })
    expect(second).toMatchObject({ operation_id: ID.medium, status: 'committed' })
    expect(second).not.toHaveProperty('warning')
  })

  // The rows of this answer carry no data: an approval that went through
  // although the duplicate check could not be made was a bare 'committed'.
  it('says which committed operation could not be checked for double booking', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [operation(ID.low), operation(ID.medium)], error: null })
    const judgedWhenStaged = { code: 'SI_BANK_PAYMENT_CHECK_FAILED', message_sv: 'sv', message_en: 'en' }
    commitSpy
      .mockResolvedValueOnce({
        status: 'committed',
        data: { journal_entry_id: 'je-1', warnings: [judgedWhenStaged, DUPLICATE_CHECK_FAILED_WARNING] },
        operation_status: 'committed',
      })
      .mockResolvedValueOnce({ status: 'committed', data: { journal_entry_id: 'je-2', warnings: [judgedWhenStaged] }, operation_status: 'committed' })

    const result = await run(supabase, { operation_ids: [ID.low, ID.medium] })

    expect(result).toMatchObject({ status: 'batch', committed: 2, failed: 0 })
    const [unchecked, checked] = result.results as Array<Record<string, unknown>>
    expect(unchecked).toMatchObject({ operation_id: ID.low, status: 'committed' })
    expect(unchecked.warnings).toEqual([
      {
        code: DUPLICATE_CHECK_FAILED_WARNING.code,
        message: DUPLICATE_CHECK_FAILED_WARNING.message_sv,
        message_en: DUPLICATE_CHECK_FAILED_WARNING.message_en,
      },
    ])
    expect(checked).toMatchObject({ operation_id: ID.medium, status: 'committed' })
    expect(checked).not.toHaveProperty('warnings')
  })

  it('commits oldest staged first, whatever order the ids are listed in (crm#1815)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        operation(ID.medium, { created_at: '2026-03-02T10:00:02.000000+00:00' }),
        operation(ID.low, { created_at: '2026-03-02T10:00:01.000000+00:00' }),
      ],
      error: null,
    })

    const result = await run(supabase, { operation_ids: [ID.medium, ID.low] })

    expect(commitSpy.mock.calls.map((call) => (call[3] as { id: string }).id)).toEqual([ID.low, ID.medium])
    expect(result.results).toEqual([
      expect.objectContaining({ operation_id: ID.low, status: 'committed' }),
      expect.objectContaining({ operation_id: ID.medium, status: 'committed' }),
    ])
  })

  it('settles a repeated id once', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [operation(ID.low)], error: null })

    const result = await run(supabase, { operation_ids: [ID.low, ID.low] })

    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(result.results).toHaveLength(1)
  })

  it.each([
    ['an empty list', []],
    ['an id that is not a UUID', ['op-1']],
    ['more than 50 ids', Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)],
  ])('refuses %s before reading anything', async (_label, ids) => {
    const { supabase, findCall } = createQueuedMockSupabase()

    await expect(run(supabase, { operation_ids: ids })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(findCall('pending_operations', 'select')).toBeUndefined()
    expect(commitSpy).not.toHaveBeenCalled()
  })

  it('takes one of operation_id, operation_ids and batch_id', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(run(supabase, { operation_id: ID.low, operation_ids: [ID.medium] })).rejects.toThrow(
      'Pass only one of operation_id, operation_ids and batch_id',
    )
    await expect(run(supabase, { batch_id: ID.high, operation_ids: [ID.medium] })).rejects.toThrow(
      'Pass only one of operation_id, operation_ids and batch_id',
    )
    expect(commitSpy).not.toHaveBeenCalled()
  })
})
