/**
 * gnubok_approve_pending_operation resent after the approval went through.
 *
 * The stateless MCP revision recovers a broken call by sending it again. An
 * approval whose answer was lost has already committed; the repeat must
 * neither commit again (the claim in commitPendingOperation guarantees that,
 * see lib/pending-operations/__tests__/commit-double-approval.test.ts) nor
 * answer a bare conflict an agent could read as "stage it again", which is
 * how a second verifikat would get made. It answers the stored outcome.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const commitSpy = vi.fn()
vi.mock('@/lib/pending-operations/commit', () => ({
  commitPendingOperation: (...args: unknown[]) => commitSpy(...args),
}))

import { BOOKED_MEANWHILE_NEXT } from '@/lib/pending-operations/booked-invoice-note'
import { tools } from '../server'

const approve = tools.find((t) => t.name === 'gnubok_approve_pending_operation')!

function operation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'op-1',
    operation_type: 'create_voucher',
    company_id: 'company-1',
    status: 'pending',
    risk_level: 'high',
    params: {},
    result_data: null,
    ...overrides,
  }
}

const run = (supabase: unknown) =>
  approve.execute({ operation_id: 'op-1', confirmed: true }, 'company-1', 'user-1', supabase as never, { type: 'api_key' }) as Promise<
    Record<string, unknown>
  >

beforeEach(() => vi.clearAllMocks())

describe('gnubok_approve_pending_operation: a resent approval', () => {
  it('answers the stored result of an operation already committed, without committing again', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ status: 'committed', result_data: { journal_entry_id: 'je-1', voucher_number: 'A12' } }), error: null })

    const result = await run(supabase)

    expect(commitSpy).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'committed',
      operation_id: 'op-1',
      data: { journal_entry_id: 'je-1', voucher_number: 'A12' },
      operation_status: 'committed',
      idempotency_replay: true,
    })
  })

  it('answers the outcome of a concurrent approval that won the claim and settled meanwhile', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation(), error: null }) // read: still pending
    enqueue({ data: operation({ status: 'committed', result_data: { journal_entry_id: 'je-1' } }), error: null }) // re-read after the lost claim
    commitSpy.mockResolvedValue({ status: 'failed', error: 'Operation already claimed or resolved by another caller', http_status: 409 })

    const result = await run(supabase)

    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ status: 'committed', data: { journal_entry_id: 'je-1' }, idempotency_replay: true })
  })

  it('keeps the conflict while the other approval is still committing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation(), error: null })
    enqueue({ data: operation({ status: 'committing' }), error: null })
    commitSpy.mockResolvedValue({ status: 'failed', error: 'Operation already claimed or resolved by another caller', http_status: 409 })

    const result = await run(supabase)

    expect(result).toMatchObject({ status: 'failed', error: 'Operation already claimed or resolved by another caller' })
    expect(result).not.toHaveProperty('idempotency_replay')
  })

  // crm#1908: a bulk retag left the lines of a closed year untagged and the
  // approval answered a plain 'committed'.
  it('answers a partial commit with its warning beside the status, also when resent', async () => {
    const partial = {
      outcome: 'partial',
      warning: 'PARTIAL: 2 of 3 lines were NOT tagged (2 period_closed).',
      retagged: 1,
      failed_count: 2,
    }
    const retag = { operation_type: 'retag_line_dimensions', risk_level: 'medium' }

    const first = createQueuedMockSupabase()
    first.enqueue({ data: operation(retag), error: null })
    commitSpy.mockResolvedValue({ status: 'committed', data: partial, operation_status: 'committed' })
    expect(await run(first.supabase)).toMatchObject({ status: 'committed', warning: partial.warning, data: partial })

    // The stored result of the same approval says it again.
    const resent = createQueuedMockSupabase()
    resent.enqueue({ data: operation({ ...retag, status: 'committed', result_data: partial }), error: null })
    expect(await run(resent.supabase)).toMatchObject({
      status: 'committed',
      warning: partial.warning,
      idempotency_replay: true,
    })
  })

  it('adds no warning to a commit that went through whole', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ operation_type: 'retag_line_dimensions', risk_level: 'medium' }), error: null })
    commitSpy.mockResolvedValue({ status: 'committed', data: { outcome: 'complete', retagged: 3 }, operation_status: 'committed' })

    expect(await run(supabase)).not.toHaveProperty('warning')
  })

  it('says a rejected operation was rejected and commits nothing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ status: 'rejected', result_data: { auto_rejected: true, reason: 'Transaktionen är redan bokförd.' } }), error: null })

    const result = await run(supabase)

    expect(commitSpy).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'rejected',
      error: 'Transaktionen är redan bokförd.',
      auto_rejected: true,
      operation_status: 'rejected',
    })
  })

  it('names the verifikat an operation posted before it failed, in the words of its first approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const stopped = {
      error: 'En verifikation bokfördes, men sedan gick något fel.',
      threw: true,
      error_code: 'VOUCHER_POSTED_THEN_FAILED',
      details: { message_en: 'A voucher was booked, but then something went wrong.' },
      posted_ids: { journal_entry_id: 'je-1' },
    }
    enqueue({ data: operation({ status: 'failed_partial', result_data: stopped }), error: null })

    const result = await run(supabase)

    expect(commitSpy).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'failed',
      error: stopped.error,
      error_code: 'partial_commit',
      data: { posted_ids: stopped.posted_ids, message_en: stopped.details.message_en },
      operation_status: 'failed_partial',
    })
  })

  it('says why, with the code and the way forward, when the operation failed at its first approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const details = { salaryRunId: 'run-1', message_en: 'Correct the payroll run instead.', remediation: { description: 'Stage gnubok_correct_salary_run.' } }
    const failed = { error: 'Rätta lönekörningen i stället.', threw: true, http_status: 409, error_code: 'SALARY_RUN_STORNO_BOOKED', details }
    enqueue({ data: operation({ operation_type: 'reverse_journal_entry', status: 'rejected', result_data: failed }), error: null })

    const result = await run(supabase)

    expect(commitSpy).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'rejected', error: failed.error, error_code: failed.error_code, data: details, operation_status: 'rejected' })
  })

  const native = 'unexpected data beyond EOF in block 4 of relation base/16384/16402'
  it.each([
    [
      'listed ones, with the code',
      { error: 'violates check constraint "x"', error_code: 'LINK_TX_DB_ERROR', details: { reason: 'violates check constraint "x"', transaction_id: 'tx-1' } },
    ],
    ['others, with the code', { error: 'Kunde inte koppla.', error_code: 'LINK_TX_DB_ERROR', details: { reason: native, transaction_id: 'tx-1' } }],
    ['others, with the status alone', { error: `Kunde inte koppla: ${native}`, http_status: 500, details: { reason: native, transaction_id: 'tx-1' } }],
    ['others, as short as they come', { error: 'Kunde inte koppla.', error_code: 'LINK_TX_DB_ERROR', details: { reason: 'invalid relation: 0', transaction_id: 'tx-1' } }],
    ['others, all code', { error: 'Kunde inte koppla.', error_code: 'LINK_TX_DB_ERROR', details: { reason: 'relation_open failed: XX000', transaction_id: 'tx-1' } }],
  ])('says none of the database\'s words that an older row was stored with: %s', async (_case, failed) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ status: 'rejected', result_data: failed }), error: null })

    const result = await run(supabase)

    expect(result).toMatchObject({ status: 'rejected', data: { transaction_id: 'tx-1' } })
    expect(result.error).toBeTruthy()
    expect(JSON.stringify(result)).not.toMatch(/relation|constraint/)
  })

  it('says none of them of an older one that threw, whose text alone was stored', async () => {
    for (const [error, said] of [
      [`Kunde inte läsa året: ${native}`, 'Kunde inte läsa året.'],
      [`Failed to read the year: ${native}`, 'Failed to read the year.'],
      ['The year is not locked.', 'The year is not locked.'],
    ]) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: operation({ status: 'rejected', result_data: { error, threw: true } }), error: null })
      expect(await run(supabase)).toMatchObject({ status: 'rejected', error: said })
    }
  })

  it('says how far one that ended half done came, not what its cause is called', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const stopped = {
      error: 'The salary run correction stopped after reversing 1 of 3 verifikat: an unexpected error. The run is still booked.',
      threw: true,
      error_code: 'BOOKKEEPING_DATABASE_ERROR',
      posted_ids: { reversed_journal_entry_id_1: 'je-1' },
    }
    enqueue({ data: operation({ status: 'failed_partial', result_data: stopped }), error: null })

    expect(await run(supabase)).toMatchObject({ error: stopped.error, error_code: 'partial_commit', data: { posted_ids: stopped.posted_ids } })
  })

  it('names the field and the tool when the commit refuses a voucher with new warnings (crm#1714)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation(), error: null })
    const warnings = [{ code: 'BANK_MOVEMENT_ALREADY_BOOKED', message_sv: 'x', message_en: 'x', details: {} }]
    commitSpy.mockResolvedValue({
      status: 'rejected',
      auto_rejected: true,
      error: 'Verifikationen avviker.',
      http_status: 409,
      code: 'VOUCHER_NEEDS_CONFIRMATION',
      data: { warnings },
      operation_status: 'rejected',
    })

    const result = await run(supabase)

    expect(result).toMatchObject({
      status: 'rejected',
      error_code: 'VOUCHER_NEEDS_CONFIRMATION',
      data: { warnings },
      next: { tool: 'gnubok_create_voucher' },
    })
    expect((result.next as { description: string }).description).toContain('acknowledged_warnings')
  })

  it('says to reject it first when the invoice of a bank row was booked meanwhile: staged again unchanged it answers the same card', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ operation_type: 'categorize_transaction', risk_level: 'medium' }), error: null })
    commitSpy.mockResolvedValue({
      status: 'failed',
      error: 'Fakturanummer 1042 är redan bokfört på verifikat A1.',
      http_status: 409,
      code: 'VOUCHER_NEEDS_CONFIRMATION',
      data: { warnings: [], message_en: 'x', remediation: BOOKED_MEANWHILE_NEXT },
      operation_status: 'pending',
    })

    expect(await run(supabase)).toMatchObject({ status: 'failed', operation_status: 'pending', next: BOOKED_MEANWHILE_NEXT })
  })

  // crm#1813: two attaches of one statement staged together; the first
  // approval puts the document on its verifikat, the second is refused.
  it('hands on the copy link when an attach is refused because the document went to another verifikat', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ operation_type: 'attach_document_to_transaction', risk_level: 'medium' }), error: null })
    const next = {
      description: 'Link a copy to the row\'s verifikat.',
      tool: 'gnubok_link_document_to_voucher',
      args: { document_id: 'doc-1', journal_entry_id: 'je-row', copy: true },
    }
    commitSpy.mockResolvedValue({
      status: 'rejected',
      auto_rejected: true,
      error: 'Underlaget är redan kopplat till en annan verifikation.',
      http_status: 409,
      code: 'DOC_ATTACH_OTHER_VERIFIKAT',
      data: { journal_entry_id: 'je-held', document_id: 'doc-1', transaction_journal_entry_id: 'je-row', next },
      operation_status: 'rejected',
    })

    const result = await run(supabase)

    expect(result).toMatchObject({
      status: 'rejected',
      error_code: 'DOC_ATTACH_OTHER_VERIFIKAT',
      data: { transaction_journal_entry_id: 'je-row' },
      next,
    })
  })

  it('adds no next call to that refusal on an unbooked row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ operation_type: 'attach_document_to_transaction', risk_level: 'medium' }), error: null })
    commitSpy.mockResolvedValue({
      status: 'rejected',
      auto_rejected: true,
      error: 'Underlaget är redan kopplat till en annan verifikation.',
      http_status: 409,
      code: 'DOC_ATTACH_OTHER_VERIFIKAT',
      data: { journal_entry_id: 'je-held', document_id: 'doc-1', transaction_journal_entry_id: null },
      operation_status: 'rejected',
    })

    const result = await run(supabase)

    expect(result).toMatchObject({ status: 'rejected', error_code: 'DOC_ATTACH_OTHER_VERIFIKAT' })
    expect(result).not.toHaveProperty('next')
  })

  it('adds no voucher hint to any other refusal', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation(), error: null })
    commitSpy.mockResolvedValue({ status: 'rejected', auto_rejected: true, error: 'Perioden är låst.', http_status: 409, code: 'PERIOD_LOCKED', operation_status: 'rejected' })

    const result = await run(supabase)

    expect(result).toMatchObject({ status: 'rejected', error_code: 'PERIOD_LOCKED' })
    expect(result).not.toHaveProperty('next')
  })

  it('still demands confirmed=true for a high-risk operation, settled or not', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: operation({ status: 'committed' }), error: null })
    await expect(
      approve.execute({ operation_id: 'op-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' }),
    ).rejects.toThrow('confirmed=true')
    expect(commitSpy).not.toHaveBeenCalled()
  })
})
