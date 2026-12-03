/**
 * Recalling the approval of one run of a month summed over several runs
 * (SALARY_EXTRA_RUNS_COMPANY_IDS), or sending it back to draft: the month's
 * declaration is not deleted with it, since it carries the month's tax
 * payment tracking. The run leaves the runs the declaration covers instead,
 * so the declaration is neither paid nor answered as filed until the month
 * is generated again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/events', () => ({ eventBus: { emit: vi.fn().mockResolvedValue(undefined) } }))

import { revertSalaryRunToDraft, unapproveSalaryRun } from '../run-status-recall'

const COMPANY_ID = 'company-1'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => log } as unknown as Logger

/** The rollout as the environment had it, restored after each test that sets it. */
const rolloutBefore = process.env.SALARY_EXTRA_RUNS_COMPANY_IDS

const APPROVED = {
  status: 'approved',
  is_correction: false,
  agi_submitted_at: null,
  agi_generated_at: '2026-12-01T10:00:00Z',
  payment_file_format: null,
  payment_file_generated_at: null,
}

/** The month's declaration as the step back reads it: its period, its runs and its version. */
function monthRow(id: string, holder: string, runs: string[] | null, patch: Record<string, unknown> = {}) {
  return {
    id,
    status: 'generated',
    period_year: 2026,
    period_month: 12,
    salary_run_id: holder,
    salary_run_ids: runs,
    updated_at: '2026-12-01T10:00:00.123456+00:00',
    ...patch,
  }
}

/** The Skatteverket submission record of the month: none. */
const NO_SUBMISSION = { data: [] }

function context(supabase: unknown): OperationContext {
  return { supabase, companyId: COMPANY_ID, userId: 'user-1', log } as unknown as OperationContext
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = COMPANY_ID
})

afterEach(() => {
  if (rolloutBefore === undefined) delete process.env.SALARY_EXTRA_RUNS_COMPANY_IDS
  else process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = rolloutBefore
})

describe('unapproveSalaryRun: a run of a month with several runs', () => {
  it("keeps the month's declaration and leaves it covering no run until the month is generated again", async () => {
    const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED }, // the run
      // The month's declaration, taken over by this run after the month was
      // filed and paid for the other run.
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      NO_SUBMISSION,
      { data: [{ id: 'agi-1' }] }, // the declaration left covering no run, before the status moves
      { data: { id: 'run-c', status: 'review' } }, // the status flip
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: null } })
    expect(findCall('agi_declarations', 'delete')).toBeUndefined()
    expect(findCalls('agi_declarations', 'update')).toEqual([[{ salary_run_ids: [] }]])
  })

  it("leaves the month's declaration covering no run when the recalled run is a correction", async () => {
    const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: { ...APPROVED, is_correction: true } }, // a correction of one of the month's runs
      // The month's declaration, held by the correction, covering it and the other run.
      { data: [monthRow('agi-1', 'run-c2', ['run-a', 'run-c2'])] },
      NO_SUBMISSION,
      { data: [{ id: 'agi-1' }] }, // left covering no run
      { data: { id: 'run-c2', status: 'review' } }, // the status flip
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c2')

    // Kept for the month's tax payment tracking, and not payable with the
    // correction's old totals until the month is generated again.
    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: null } })
    expect(findCall('agi_declarations', 'delete')).toBeUndefined()
    expect(findCalls('agi_declarations', 'update')).toEqual([[{ salary_run_ids: [] }]])
  })

  it("keeps the month's declaration when the run holding it is recalled after the month's other run", async () => {
    const { supabase, enqueueMany, findCall, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED }, // the run holding the declaration
      // Left covering no run by the other run's recall, or by this run's own
      // recall that cleared it and then stopped before the status moved.
      { data: [monthRow('agi-1', 'run-c', [])] },
      NO_SUBMISSION,
      { data: [{ id: 'agi-1' }] }, // still covering no run
      { data: { id: 'run-c', status: 'review' } }, // the status flip
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    // Its tax payment tracking stays with the month.
    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: null } })
    expect(findCall('agi_declarations', 'delete')).toBeUndefined()
    expect(findCalls('agi_declarations', 'update')).toEqual([[{ salary_run_ids: [] }]])
  })

  it("leaves the month's declaration exactly as it is while its underlag is with Skatteverket", async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED },
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      // The underlag posted, the row not yet pending_signature: it may be
      // signed as it stands, so it keeps the runs it covers.
      { data: [{ key: 'agi_submission_202612' }] },
      { data: { id: 'run-c', status: 'review' } }, // the status flip
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: null } })
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
    expect(findCall('agi_declarations', 'delete')).toBeUndefined()
  })

  it('refuses and writes nothing when the submission record cannot be read', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED },
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      { error: { message: 'boom' } }, // the submission record read
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' })
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('previews that recall without deleting the declaration', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED },
      { data: [monthRow('agi-1', 'run-c', [])] },
      NO_SUBMISSION,
      { count: 0 }, // payslips already sent
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c', { dryRun: true })

    expect(result).toMatchObject({ ok: true, dryRun: true, preview: { would_delete_agi_declaration_id: null } })
  })

  it('does not recall the run when the declaration moved on before the clear', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED },
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      NO_SUBMISSION,
      // Signing started after the read: the clear matches no row.
      { data: [] },
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_STATUS_CHANGED' })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it("still deletes a stale declaration of the run's own month alone", async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED },
      { data: [monthRow('agi-2', 'run-c', ['run-c'])] },
      NO_SUBMISSION,
      { data: { id: 'run-c', status: 'review' } },
      { data: [{ id: 'agi-2' }] }, // the delete
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: 'agi-2' } })
    expect(findCall('agi_declarations', 'delete')).toBeDefined()
  })

  it('stops the recall when the declaration cannot be cleared', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED },
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      NO_SUBMISSION,
      { error: { message: 'boom' } },
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_UNAPPROVE_FAILED' })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('refuses while the month\'s filed declaration covers the run', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: APPROVED },
      { data: [monthRow('agi-1', 'run-a', ['run-a', 'run-c'], { status: 'submitted' })] },
    ])

    const result = await unapproveSalaryRun(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_UNAPPROVE_AGI_FILED' })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })
})

describe('revertSalaryRunToDraft: a run of a month with several runs', () => {
  const REVIEW = { status: 'review', is_correction: false, agi_submitted_at: null }

  it("keeps the month's declaration and leaves it covering no run, before the status moves", async () => {
    const { supabase, enqueueMany, findCall, findCalls, calls } = createQueuedMockSupabase()
    enqueueMany([
      { data: REVIEW }, // the run
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      NO_SUBMISSION,
      { data: [{ id: 'agi-1' }] }, // left covering no run
      { data: { id: 'run-c', status: 'draft' } }, // the status flip
    ])

    const result = await revertSalaryRunToDraft(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: null } })
    expect(findCall('agi_declarations', 'delete')).toBeUndefined()
    expect(findCalls('agi_declarations', 'update')).toEqual([[{ salary_run_ids: [] }]])
    const writes = calls.filter((c) => c.method === 'update').map((c) => c.table)
    expect(writes).toEqual(['agi_declarations', 'salary_runs'])
  })

  it("leaves the month's declaration exactly as it is while its underlag is with Skatteverket", async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: REVIEW },
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      { data: [{ key: 'agi_submission_202612' }] },
      { data: { id: 'run-c', status: 'draft' } }, // the status flip
    ])

    const result = await revertSalaryRunToDraft(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: null } })
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
  })

  it('does not revert the run when the declaration moved on before the clear', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: REVIEW },
      { data: [monthRow('agi-1', 'run-c', ['run-a', 'run-c'])] },
      NO_SUBMISSION,
      { data: [] }, // signing started after the read: the clear matches no row
    ])

    const result = await revertSalaryRunToDraft(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_STATUS_CHANGED' })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it("deletes a stale declaration of the run's own month alone", async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: REVIEW },
      { data: [monthRow('agi-2', 'run-c', ['run-c'])] },
      NO_SUBMISSION,
      { data: { id: 'run-c', status: 'draft' } },
      { data: [{ id: 'agi-2' }] }, // the delete
    ])

    const result = await revertSalaryRunToDraft(context(supabase), 'run-c')

    expect(result).toMatchObject({ ok: true, data: { deletedAgiDeclarationId: 'agi-2' } })
    expect(findCall('agi_declarations', 'delete')).toBeDefined()
  })
})
