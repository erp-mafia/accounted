/**
 * An approval whose operation fails (../commit.ts), thrown or handed on as a
 * failed write's own text: the answer, the stored row and the history say why
 * with the registry's code, and the database's own words are in the log alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

const executor = vi.hoisted(() => ({
  setTransactionIgnored: vi.fn(),
  advanceAndBookSalaryRun: vi.fn(),
  closePeriod: vi.fn(),
  unmatchLink: vi.fn(),
}))
vi.mock('@/lib/transactions/ignore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/ignore')>()),
  setTransactionIgnored: executor.setTransactionIgnored,
}))
vi.mock('@/lib/salary/book-run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/book-run')>()),
  advanceAndBookSalaryRun: executor.advanceAndBookSalaryRun,
}))
vi.mock('@/lib/core/bookkeeping/period-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/period-service')>()),
  closePeriod: executor.closePeriod,
}))
vi.mock('@/lib/reconciliation/actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reconciliation/actions')>()),
  unmatchLink: executor.unmatchLink,
}))

import { DimensionValidationError } from '@/lib/bookkeeping/dimension-errors'
import { BookedSalaryRunStornoError, JournalEntryNotBalancedError } from '@/lib/bookkeeping/errors'
import { dbError } from '@/lib/errors/db-error'
import { codedRefusal } from '@/lib/errors/refusal'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { eventBus } from '@/lib/events/bus'
import { SkattekontoLinkError } from '@/lib/skatteverket/skattekonto-link'
import { closedByRefusalReason } from '../approval-refusal'
import { commitPendingOperation } from '../commit'
import { PartialCommitError } from '../errors'
import { pendingOperationTaskState } from '../task-state'

const TX = '22222222-2222-4222-8222-222222222222'
const RAW = 'invalid input syntax for type uuid: "x"'
const UNEXPECTED_SV = 'Ett oväntat fel uppstod. Försök igen om en stund, och kontakta supporten om det fortsätter.'

const THROWS = { operation_type: 'ignore_transaction', params: { transaction_id: TX, ignored: true } } as const
const BOOK_RUN = { operation_type: 'book_salary_run', params: { salary_run_id: 'run-1' } } as const
const CLOSE = { operation_type: 'close_period', params: { fiscal_period_id: 'fp-1' } } as const
const UNMATCH = { operation_type: 'reconciliation_unmatch', params: { account_key: 'bank:1', external_id: 'x' } } as const

let logged: string[]
beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  logged = []
  vi.spyOn(console, 'error').mockImplementation((...args) => void logged.push(args.join(' ')))
})
afterEach(() => vi.restoreAllMocks())

/** Approves the proposal in the app: its answer, and the row as it was stored. */
async function approve(proposal: { operation_type: string; params: object }, tables: Parameters<typeof createTableMockSupabase>[0] = {}) {
  const { supabase, payloads } = createTableMockSupabase({ pending_operations: { data: { id: 'op-1' } }, ...tables })
  const operation = { id: 'op-1', company_id: 'company-1', user_id: 'user-1', status: 'pending', preview_data: {}, risk_level: 'medium', ...proposal }
  const answer = await commitPendingOperation(supabase as never, 'user-1', 'company-1', operation as unknown as PendingOperation, {
    keepFixableRefusals: true,
  })
  const row = payloads('pending_operations', 'update').at(-1) as Parameters<typeof closedByRefusalReason>[0] & { result_data: Record<string, unknown> }
  return { answer, row }
}

describe('an operation that throws an error the registry knows', () => {
  it('answers and stores its code and sentences, and the history shows the reason', async () => {
    executor.setTransactionIgnored.mockRejectedValue(new BookedSalaryRunStornoError('run-1'))
    const { answer, row } = await approve(THROWS)

    const entry = getErrorEntry('SALARY_RUN_STORNO_BOOKED')!
    const details = {
      salaryRunId: 'run-1',
      message_en: 'The voucher belongs to a booked payroll run. Correct the payroll run instead.',
      remediation: entry.remediation,
    }
    expect(answer).toEqual({
      status: 'failed',
      code: 'SALARY_RUN_STORNO_BOOKED',
      error: entry.message_sv,
      http_status: 409,
      data: details,
      operation_status: 'rejected',
    })
    expect(row).toMatchObject({
      status: 'rejected',
      rejection_category: 'failed',
      result_data: { error: entry.message_sv, threw: true, http_status: 409, error_code: 'SALARY_RUN_STORNO_BOOKED', details },
    })
    expect(closedByRefusalReason(row)).toBe(entry.message_sv)
    expect(pendingOperationTaskState(row)).toBe('failed')
  })

  it('keeps the code through an executor that catches what it runs', async () => {
    executor.advanceAndBookSalaryRun.mockRejectedValue(new JournalEntryNotBalancedError(100, 90))
    const run = await approve(BOOK_RUN)
    expect(run.answer).toMatchObject({ code: 'JOURNAL_ENTRY_NOT_BALANCED', operation_status: 'rejected' })
    expect(run.row.result_data).toMatchObject({ error_code: 'JOURNAL_ENTRY_NOT_BALANCED' })
    expect(closedByRefusalReason(run.row)).toBe(run.answer.error)

    executor.closePeriod.mockRejectedValue(codedRefusal('PERIOD_NOT_LOCKED', 'Period must be locked before closing'))
    const close = await approve(CLOSE)
    expect(close.answer).toMatchObject({
      code: 'PERIOD_NOT_LOCKED',
      error: getErrorEntry('PERIOD_NOT_LOCKED')!.message_sv,
      data: { message_en: 'Period must be locked before closing' },
    })
    expect(closedByRefusalReason(close.row)).toBe(close.answer.error)
  })

  it('waits, as every other booking does, when its dimension value is created by another waiting proposal', async () => {
    executor.advanceAndBookSalaryRun.mockRejectedValue(
      new DimensionValidationError([{ sie_dim_no: '1', code: 'NORD', reason: 'unknown_value', dimension_name: 'Kostnadsställe' }]),
    )
    const createsIt = { id: 'op-2', title: 'Nytt värde', params: { sie_dim_no: 1, code: 'NORD', name: 'Nord' }, preview_data: {}, operation_number: 12 }
    const { answer, row } = await approve(BOOK_RUN, {
      pending_operations: [{ data: { id: 'op-1' } }, { data: [createsIt] }, { data: { id: 'op-1' } }],
    })
    expect(answer).toMatchObject({ code: 'PENDING_OPERATION_APPROVE_FIRST', operation_status: 'pending' })
    expect(row).toEqual({ status: 'pending' })
  })

  it('a link that cannot be removed keeps its own sentence and code', async () => {
    executor.unmatchLink.mockRejectedValue(new SkattekontoLinkError('Transaktionen är inte kopplad till något verifikat.', 'NOT_LINKED'))
    const { answer } = await approve(UNMATCH)
    expect(answer).toMatchObject({ code: 'NOT_LINKED', error: 'Transaktionen är inte kopplad till något verifikat.', http_status: 400 })
  })
})

describe('the database\'s own words', () => {
  /** Neither the answer nor the row holds them; the log does. */
  function expectWithheld({ answer, row }: Awaited<ReturnType<typeof approve>>) {
    expect(JSON.stringify([answer, row])).not.toContain('invalid input syntax')
    expect(logged.join('\n')).toContain('invalid input syntax')
  }

  it('are not answered or stored when an operation throws them', async () => {
    executor.setTransactionIgnored.mockRejectedValue(dbError({ message: RAW, code: '22P02' }))
    const refused = await approve(THROWS)
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ status: 'failed', error: UNEXPECTED_SV, http_status: 500, operation_status: 'rejected' })
    expect(refused.answer.code).toBeUndefined()
    expect(refused.row.result_data).not.toHaveProperty('error_code')
    expect(closedByRefusalReason(refused.row)).toBe(UNEXPECTED_SV)
  })

  it('are not answered or stored when an executor catches them, nor the SQLSTATE as a code', async () => {
    executor.unmatchLink.mockRejectedValue(dbError({ message: RAW, code: '22P02' }, 'Kunde inte läsa banktransaktionen'))
    const refused = await approve(UNMATCH)
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ error: 'Kunde inte läsa banktransaktionen.', http_status: 500, operation_status: 'rejected' })
    expect(refused.answer.code).toBeUndefined()
    expect(closedByRefusalReason(refused.row)).toBe('Kunde inte läsa banktransaktionen.')
  })

  it('are not answered or stored when an executor returns them as its sentence', async () => {
    const refused = await approve(
      { operation_type: 'link_invoice_voucher', params: { invoice_id: 'inv-1', journal_entry_id: 'je-1' } },
      { invoices: { error: { message: RAW, code: '22P02' } } },
    )
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ status: 'failed', error: UNEXPECTED_SV, http_status: 500, operation_status: 'rejected' })
  })

  it('are not in what is said of an operation that failed after it had posted', async () => {
    executor.setTransactionIgnored.mockRejectedValue(new PartialCommitError(`Kunde inte spara: ${RAW}`, { journal_entry_id: 'je-1' }))
    const refused = await approve(THROWS)
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({
      code: 'partial_commit',
      error: 'Kunde inte spara.',
      data: { posted_ids: { journal_entry_id: 'je-1' } },
      operation_status: 'failed_partial',
    })
    expect(refused.row).toMatchObject({ status: 'failed_partial', result_data: { error: 'Kunde inte spara.', threw: true } })
  })
})
