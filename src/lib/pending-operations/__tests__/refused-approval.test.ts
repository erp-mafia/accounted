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
  bookMileagePeriod: vi.fn(),
  closePeriod: vi.fn(),
  unmatchLink: vi.fn(),
  linkRotRutPayoutVoucher: vi.fn(),
  convertToInvoice: vi.fn(),
  createEmployee: vi.fn(),
  updateEmployee: vi.fn(),
}))
vi.mock('@/lib/transactions/ignore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/ignore')>()),
  setTransactionIgnored: executor.setTransactionIgnored,
}))
vi.mock('@/lib/salary/book-run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/book-run')>()),
  advanceAndBookSalaryRun: executor.advanceAndBookSalaryRun,
}))
vi.mock('@/lib/mileage/mileage-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/mileage/mileage-service')>()),
  bookMileagePeriod: executor.bookMileagePeriod,
}))
vi.mock('@/lib/core/bookkeeping/period-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/period-service')>()),
  closePeriod: executor.closePeriod,
}))
vi.mock('@/lib/reconciliation/actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reconciliation/actions')>()),
  unmatchLink: executor.unmatchLink,
}))
vi.mock('@/lib/invoices/rot-rut-link-voucher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/rot-rut-link-voucher')>()),
  linkRotRutPayoutVoucher: executor.linkRotRutPayoutVoucher,
}))
vi.mock('@/lib/invoices/convert-to-invoice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/convert-to-invoice')>()),
  convertToInvoice: executor.convertToInvoice,
}))
vi.mock('@/lib/salary/employee-commands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/employee-commands')>()),
  createEmployee: executor.createEmployee,
  updateEmployee: executor.updateEmployee,
}))

import { DimensionValidationError } from '@/lib/bookkeeping/dimension-errors'
import {
  AccountsNotInChartError,
  BookedSalaryRunStornoError,
  BookkeepingDatabaseError,
  JournalEntryNotBalancedError,
} from '@/lib/bookkeeping/errors'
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
const UNEXPECTED_SV = 'Ett oväntat fel uppstod. Försök igen om en stund, och kontakta supporten om det fortsätter.'

const THROWS = { operation_type: 'ignore_transaction', params: { transaction_id: TX, ignored: true } } as const
const BOOK_RUN = { operation_type: 'book_salary_run', params: { salary_run_id: 'run-1' } } as const
const BOOK_MILEAGE = {
  operation_type: 'book_mileage_period',
  params: { from: '2026-01-01', to: '2026-01-31', entry_date: '2026-01-31' },
} as const
const CLOSE = { operation_type: 'close_period', params: { fiscal_period_id: 'fp-1' } } as const
const UNMATCH = { operation_type: 'reconciliation_unmatch', params: { account_key: 'bank:1', external_id: 'x' } } as const

let logged: string[]
beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  logged = []
  vi.spyOn(console, 'error').mockImplementation((...args) => void logged.push(JSON.stringify(args)))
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

  it.each([
    ['a salary run', BOOK_RUN, executor.advanceAndBookSalaryRun],
    ['a milersättning', BOOK_MILEAGE, executor.bookMileagePeriod],
  ])('%s waits, as every other booking does, for the accounts it needs to be activated', async (_name, proposal, books) => {
    books.mockRejectedValue(new AccountsNotInChartError(['7331']))
    const { answer, row } = await approve(proposal)
    expect(answer).toMatchObject({ code: 'ACCOUNTS_NOT_IN_CHART', account_numbers: ['7331'], operation_status: 'pending' })
    expect(row).toEqual({ status: 'pending' })
  })

  it('a milersättning whose verifikat is posted ends half done, with the verifikat named', async () => {
    executor.bookMileagePeriod.mockResolvedValue({ ok: false, code: 'STAMP_FAILED', journalEntryId: 'je-1', voucher: 'A7' })
    const { answer, row } = await approve(BOOK_MILEAGE)
    const { message_sv, message_en } = getErrorEntry('MILEAGE_STAMP_FAILED')!
    expect(answer).toMatchObject({
      operation_status: 'failed_partial',
      error: `${message_sv} Verifikationen är A7.`,
      data: { posted_ids: { journal_entry_id: 'je-1' }, message_en: `${message_en} The voucher is A7.` },
    })
    expect(row).toMatchObject({ status: 'failed_partial', result_data: { posted_ids: { journal_entry_id: 'je-1' } } })
  })

  it('a link that cannot be removed keeps its own sentence and code', async () => {
    executor.unmatchLink.mockRejectedValue(new SkattekontoLinkError('Transaktionen är inte kopplad till något verifikat.', 'NOT_LINKED'))
    const { answer } = await approve(UNMATCH)
    expect(answer).toMatchObject({ code: 'NOT_LINKED', error: 'Transaktionen är inte kopplad till något verifikat.', http_status: 400 })
  })
})

describe.each([
  ['in a wording that is known', 'invalid input syntax for type uuid: "x"'],
  ['in any other wording', 'unexpected data beyond EOF in block 4 of relation base/16384/16402'],
])('the database\'s own words, %s', (_kind, raw) => {
  /** Neither the answer nor the row holds them; the log does, with the proposal's id. */
  function expectWithheld({ answer, row }: Awaited<ReturnType<typeof approve>>) {
    const words = raw.slice(0, 20)
    expect(JSON.stringify([answer, row])).not.toContain(words)
    // Under 500 it is a warning, which the logger leaves out in a test.
    if (answer.http_status! < 500) return
    expect(logged.join('\n')).toContain(words)
    expect(logged.join('\n')).toContain('op-1')
  }

  it('are not answered or stored when an operation throws them', async () => {
    executor.setTransactionIgnored.mockRejectedValue(dbError({ message: raw, code: '22P02' }))
    const refused = await approve(THROWS)
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ status: 'failed', error: UNEXPECTED_SV, http_status: 500, operation_status: 'rejected' })
    expect(refused.answer.code).toBeUndefined()
    expect(refused.row.result_data).not.toHaveProperty('error_code')
    expect(closedByRefusalReason(refused.row)).toBe(UNEXPECTED_SV)
  })

  it('are not answered or stored when an executor catches them, nor the SQLSTATE as a code', async () => {
    executor.unmatchLink.mockRejectedValue(dbError({ message: raw, code: '22P02' }, 'Kunde inte läsa banktransaktionen'))
    const refused = await approve(UNMATCH)
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ error: 'Kunde inte läsa banktransaktionen.', http_status: 500, operation_status: 'rejected' })
    expect(refused.answer.code).toBeUndefined()
    expect(closedByRefusalReason(refused.row)).toBe('Kunde inte läsa banktransaktionen.')
  })

  it('leave an unlink that timed out open, to be approved again', async () => {
    executor.unmatchLink.mockRejectedValue(dbError({ message: raw, code: '57014' }, 'Kunde inte koppla från'))
    const waiting = await approve(UNMATCH)
    expect(JSON.stringify(waiting)).not.toContain(raw.slice(0, 20))
    expect(waiting.answer).toMatchObject({ code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(waiting.row).toEqual({ status: 'pending' })
  })

  // Both can be made again whether or not they landed, and a gateway's page
  // has no code to tell it apart by.
  it.each([
    ['an unlink', UNMATCH, executor.unmatchLink, { message: 'Supabase answered HTTP 502 without JSON: 502 Bad Gateway' }],
    ['an ignored bank row', THROWS, executor.setTransactionIgnored, { message: 'Supabase answered HTTP 502 without JSON: 502 Bad Gateway' }],
    ['an ignored bank row that timed out', THROWS, executor.setTransactionIgnored, { message: raw, code: '57014' }],
  ])('leave %s open when the database gave no answer', async (_what, proposal, fails, failure) => {
    fails.mockRejectedValue(dbError(failure, 'Kunde inte spara'))
    const waiting = await approve(proposal)
    expect(waiting.answer).toMatchObject({ code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(waiting.row).toEqual({ status: 'pending' })
  })

  it.each([
    ['throws', THROWS, executor.setTransactionIgnored],
    ['catches', CLOSE, executor.closePeriod],
  ])('are not answered or stored when our code rethrows them in a sentence of its own, which an executor %s', async (_way, proposal, fails) => {
    fails.mockRejectedValue(new Error(`Kunde inte läsa perioden: ${raw}`))
    const swedish = await approve(proposal)
    expectWithheld(swedish)
    expect(swedish.answer.error).toBe('Kunde inte läsa perioden.')

    fails.mockRejectedValue(new Error(`Failed to read the period: ${raw}`))
    const english = await approve(proposal)
    expectWithheld(english)
    expect(english.answer).toMatchObject({ error: UNEXPECTED_SV, data: { message_en: 'Failed to read the period.' } })
  })

  it('are not in what is said of a link that could not be removed', async () => {
    executor.unmatchLink.mockRejectedValue(new SkattekontoLinkError(`Kunde inte koppla från: ${raw}`, 'LINK_RACE'))
    const refused = await approve(UNMATCH)
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ code: 'LINK_RACE', error: 'Kunde inte koppla från.', http_status: 400 })
  })

  it.each([
    ['link_rot_rut_payout_voucher', { journal_entry_id: 'je-1', request_ids: ['r-1'] }, executor.linkRotRutPayoutVoucher, { kind: 'error' }],
    ['convert_invoice', { invoice_id: 'inv-1' }, executor.convertToInvoice, { code: 'INVOICE_CONVERT_FAILED' }],
    ['create_employee', { first_name: 'Test' }, executor.createEmployee, { code: 'INTERNAL_ERROR' }],
    ['update_employee', { employee_id: 'emp-1', patch: { is_active: true } }, executor.updateEmployee, { code: 'INTERNAL_ERROR' }],
  ])('are not answered or stored when a service hands them on: %s', async (operation_type, params, service, failure) => {
    const error = { message: raw, code: '22P02' }
    service.mockResolvedValue({ ok: false, ...failure, details: { message: raw }, error, cause: error })
    const refused = await approve({ operation_type, params })
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ status: 'failed', error: UNEXPECTED_SV, http_status: 500, operation_status: 'rejected' })
  })

  it('are not answered or stored when an executor reads them in the answer of a call', async () => {
    const refused = await approve(
      { operation_type: 'link_invoice_voucher', params: { invoice_id: 'inv-1', journal_entry_id: 'je-1' } },
      { invoices: { error: { message: raw, code: '22P02' } } },
    )
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ status: 'failed', error: UNEXPECTED_SV, http_status: 500, operation_status: 'rejected' })
  })

  it('are not answered or stored when an executor returns them in its sentence', async () => {
    const refused = await approve(
      { operation_type: 'create_dimension_value', params: { sie_dim_no: 6, code: 'P1', name: 'Etapp 1' } },
      { 'rpc:ensure_company_dimensions': { error: { message: raw, code: '22P02' } } },
    )
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({ error: 'Kunde inte skapa systemdimensionerna.', http_status: 500, operation_status: 'rejected' })
    expect(closedByRefusalReason(refused.row)).toBe('Kunde inte skapa systemdimensionerna.')
  })

  it('are not answered or stored when an executor returns them in its details', async () => {
    const refused = await approve(
      { operation_type: 'create_fiscal_period', params: { name: 'Räkenskapsår 2026', period_start: '2026-01-01', period_end: '2026-12-31' } },
      {
        companies: { data: { entity_type: 'aktiebolag' } },
        fiscal_periods: (calls) => (calls.some(({ method }) => method === 'insert') ? { error: { message: raw, code: '22P02' } } : { data: [] }),
      },
    )
    expectWithheld(refused)
    expect(refused.answer).toMatchObject({
      code: 'FISCAL_PERIOD_CREATE_FAILED',
      error: getErrorEntry('FISCAL_PERIOD_CREATE_FAILED')!.message_sv,
      operation_status: 'rejected',
    })
  })

  it('are not answered when a period cannot be read for want of a grant, and the proposal still waits', async () => {
    executor.closePeriod.mockRejectedValue(dbError({ message: 'permission denied for table fiscal_periods', code: '42501' }))
    const { answer, row } = await approve(CLOSE)
    expect(answer).toMatchObject({ code: 'FORBIDDEN', error: UNEXPECTED_SV, http_status: 403, operation_status: 'pending' })
    expect(JSON.stringify(answer)).not.toContain('permission denied')
    expect(row).toEqual({ status: 'pending' })
  })

  it.each([
    ['throws it', THROWS, executor.setTransactionIgnored],
    ['catches it', BOOK_RUN, executor.advanceAndBookSalaryRun],
  ])('are not in what is said of a verifikat that is posted but could not be read back, which is half done: an executor that %s', async (_way, proposal, fails) => {
    fails.mockRejectedValue(
      new BookkeepingDatabaseError('fetch_committed_entry', `storno voucher is committed but could not be reloaded: ${raw}`, undefined, 'je-1'),
    )
    const refused = await approve(proposal)
    expectWithheld(refused)
    const { message_sv, message_en } = getErrorEntry('VOUCHER_POSTED_THEN_FAILED')!
    expect(refused.answer).toMatchObject({
      code: 'partial_commit',
      error: message_sv,
      data: { posted_ids: { journal_entry_id: 'je-1' }, message_en },
      operation_status: 'failed_partial',
    })
    expect(refused.row).toMatchObject({
      status: 'failed_partial',
      result_data: { error: message_sv, error_code: 'VOUCHER_POSTED_THEN_FAILED', details: { message_en }, posted_ids: { journal_entry_id: 'je-1' } },
    })
  })

  it('are not in what is said of an operation that failed after it had posted', async () => {
    executor.setTransactionIgnored.mockRejectedValue(new PartialCommitError(`Kunde inte spara: ${raw}`, { journal_entry_id: 'je-1' }))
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
