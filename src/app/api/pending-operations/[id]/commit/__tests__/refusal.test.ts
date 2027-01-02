/**
 * The commit route's answer to a refused approval (tracker #206 point 2):
 * the structured code and details reach the client, agent wording never
 * reaches a person, and the answer says where the proposal landed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockRequest, createMockRouteParams, parseJsonResponse, createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { CommitResult } from '@/lib/pending-operations/commit'
import { BookedSalaryRunStornoError } from '@/lib/bookkeeping/errors'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { thrownRefusal } from '@/lib/pending-operations/thrown-refusal'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/pending-operations/record-app-approval', () => ({
  recordAppApproval: vi.fn(async () => undefined),
}))
const mockCommit = vi.fn(async (..._args: unknown[]): Promise<CommitResult> => ({ status: 'committed' }))
vi.mock('@/lib/pending-operations/commit', () => ({
  commitPendingOperation: (...args: unknown[]) => mockCommit(...args),
}))
// The session client the approval commits through, pinned to the company the
// door checked: its own object here, never the one that follows the tab.
const pinnedClient = vi.hoisted(() => ({ pinned: true }))
const pinnedApprovalClient = vi.hoisted(() => vi.fn(async (_companyId: string) => pinnedClient))
vi.mock('@/lib/pending-operations/approval-client', () => ({ pinnedApprovalClient }))

import { POST } from '../route'
import { getActiveCompanyId } from '@/lib/company/context'

type Envelope = {
  error: { code: string; message: string; details?: Record<string, unknown> } | string
  operation_status?: string
  data?: unknown
}

const routeParams = createMockRouteParams({ id: 'op-1' })

function operationRow(operationType: string) {
  return { id: 'op-1', user_id: 'user-1', company_id: 'company-1', operation_type: operationType, status: 'pending', params: {}, preview_data: {} }
}

async function approve(operationType: string, result: CommitResult, body?: unknown) {
  enqueue({ data: operationRow(operationType), error: null })
  mockCommit.mockResolvedValueOnce(result)
  const request = createMockRequest('/api/pending-operations/op-1/commit', { method: 'POST', ...(body ? { body } : {}) })
  return parseJsonResponse<Envelope>(await POST(request, routeParams))
}

describe('POST /api/pending-operations/:id/commit: a refused approval', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    reset()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const request = createMockRequest('/api/pending-operations/op-1/commit', { method: 'POST' })
    const { status } = await parseJsonResponse(await POST(request, routeParams))
    expect(status).toBe(401)
    expect(mockCommit).not.toHaveBeenCalled()
  })

  it('returns 404 when the operation is not found', async () => {
    enqueue({ data: null, error: { message: 'not found' } })
    const request = createMockRequest('/api/pending-operations/op-1/commit', { method: 'POST' })
    const { status } = await parseJsonResponse(await POST(request, routeParams))
    expect(status).toBe(404)
    expect(mockCommit).not.toHaveBeenCalled()
  })

  it('answers a committed approval with its data, unchanged', async () => {
    const { status, body } = await approve('create_voucher', {
      status: 'committed',
      data: { journal_entry_id: 'je-1' },
      operation_status: 'committed',
    })
    expect(status).toBe(200)
    expect(body).toEqual({ data: { journal_entry_id: 'je-1' } })
  })

  it('carries the code, the details and where the proposal landed', async () => {
    const { status, body } = await approve('create_voucher', {
      status: 'rejected',
      auto_rejected: true,
      error: 'Underlaget är redan bokfört.',
      http_status: 409,
      code: 'INBOX_ITEM_ALREADY_BOOKED',
      data: { journal_entry_id: 'je-9' },
      operation_status: 'rejected',
    })
    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'INBOX_ITEM_ALREADY_BOOKED',
      message: 'Underlaget är redan bokfört.',
      details: { journal_entry_id: 'je-9', operation_status: 'rejected' },
    })
  })

  it('keeps the executor sentence but drops the sentence written for an agent', async () => {
    const { status, body } = await approve('mark_invoice_paid', {
      status: 'rejected',
      auto_rejected: true,
      error:
        'Möjlig dubbelbetalning: en obokförd banktransaktion ser ut att vara betalningen för faktura F-12. ' +
        'Matcha banktransaktionen mot fakturan (gnubok_match_transaction_to_invoice) i stället för att bokföra en separat betalning. ' +
        'Om det verkligen rör sig om en annan betalning, kör om med allow_duplicate=true.',
      http_status: 409,
      operation_status: 'rejected',
    })
    expect(status).toBe(409)
    expect(body.operation_status).toBe('rejected')
    expect(body.error).toBe(
      'Möjlig dubbelbetalning: en obokförd banktransaktion ser ut att vara betalningen för faktura F-12. ' +
        'Matcha banktransaktionen mot fakturan i stället för att bokföra en separat betalning.',
    )
  })

  // An approval that added accounts to the chart and was then refused
  // (lib/pending-operations/added-accounts-answer.ts).
  it.each([
    ['a closing refusal', 'PERIOD_LOCKED', 'rejected', {}],
    ['a possible duplicate the person answers', 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', 'pending', { candidate: { journal_entry_id: 'je-9' } }],
  ] as const)('says that the account was added and nothing booked: %s', async (_case, code, operationStatus, data) => {
    const added = 'Kontot 6990 Övriga externa kostnader lades till i kontoplanen, men förslaget bokfördes inte.'
    const { body } = await approve('categorize_transaction', {
      status: 'failed',
      error: `Perioden är låst. Kör om med allow_duplicate=true. ${added}`,
      http_status: 409,
      code,
      data: { ...data, message_en: 'Refused. Account 6990 was added.', added_accounts: ['6990'] },
      operation_status: operationStatus,
    })
    expect(body.error).toMatchObject({ code, message: `Perioden är låst. ${added}`, details: { ...data, added_accounts: ['6990'] } })
  })

  // #248: a document on a locked year keeps PERIOD_LOCKED but speaks the
  // document answer; its English and next step were the registry's for the
  // code (change the entry date).
  it('answers a refusal\'s own English and next step for its code, not the registry\'s', async () => {
    const answer = getErrorEntry('DOC_UPLOAD_PERIOD_LOCKED')!
    const { status, body } = await approve('attach_document_to_transaction', {
      status: 'failed',
      error: answer.message_sv,
      http_status: 400,
      code: 'PERIOD_LOCKED',
      data: { journal_entry_id: 'je-9', message_en: answer.message_en, remediation: answer.remediation },
      operation_status: 'rejected',
    })
    expect(status).toBe(400)
    expect(body.error).toMatchObject({
      code: 'PERIOD_LOCKED',
      message: answer.message_sv,
      message_en: answer.message_en,
      remediation: answer.remediation,
      details: { journal_entry_id: 'je-9', operation_status: 'rejected' },
    })
  })

  it('answers the registry\'s English and next step for a refusal that brings none', async () => {
    const { body } = await approve('attach_document_to_transaction', {
      status: 'failed',
      error: 'Bokföringen är låst för perioden.',
      http_status: 400,
      code: 'PERIOD_LOCKED',
      operation_status: 'rejected',
    })
    const registry = getErrorEntry('PERIOD_LOCKED')!
    expect(body.error).toMatchObject({ code: 'PERIOD_LOCKED', message_en: registry.message_en, remediation: registry.remediation })
  })

  // The dispatcher answers a thrown error with thrownRefusal.
  it.each([
    ['an error the registry knows', new BookedSalaryRunStornoError('run-1'), 409, getErrorEntry('SALARY_RUN_STORNO_BOOKED')!.message_sv],
    ['the database\'s own words', new Error('permission denied for table peppol_access'), 500, 'Ett oväntat fel uppstod.'],
  ])('says why an operation threw: %s', async (_case, thrown, httpStatus, sentence) => {
    const { error, errorCode, data } = thrownRefusal(thrown)
    const { status, body } = await approve('reverse_journal_entry', {
      status: 'failed',
      error,
      http_status: httpStatus,
      ...(errorCode ? { code: errorCode } : {}),
      data,
      operation_status: 'rejected',
    })
    expect(status).toBe(httpStatus)
    expect(typeof body.error === 'string' ? body.error : body.error.message).toContain(sentence)
    expect(JSON.stringify(body)).not.toMatch(/permission denied|Några uppgifter stämmer inte/)
    if (errorCode) {
      expect(body.error).toMatchObject({
        code: errorCode,
        message_en: thrown.message,
        remediation: getErrorEntry(errorCode)!.remediation,
        details: { salaryRunId: 'run-1', operation_status: 'rejected' },
      })
    } else {
      expect(body.operation_status).toBe('rejected')
    }
  })

  it('answers the registry sentence for the code when the executor sentence is only a raw code', async () => {
    const { body } = await approve('create_voucher', {
      status: 'rejected',
      auto_rejected: true,
      error: 'ENTRY_NOT_OPEN',
      http_status: 409,
      code: 'VOUCHER_NEEDS_CONFIRMATION',
      operation_status: 'rejected',
    })
    const error = body.error as { code: string; message: string }
    expect(error.code).toBe('VOUCHER_NEEDS_CONFIRMATION')
    expect(error.message).not.toContain('ENTRY_NOT_OPEN')
    expect(error.message).toContain('Läs varningarna')
  })

  it('says why an approved match linked nothing, though its code has no sentence in the registry', async () => {
    const error = 'Ingen koppling kunde göras. Transaktionen är redan kopplad till en verifikation.'
    const { status, body } = await approve('reconciliation_match', {
      status: 'rejected',
      auto_rejected: true,
      error,
      http_status: 409,
      code: 'ALREADY_LINKED',
      operation_status: 'rejected',
    })
    expect(status).toBe(409)
    expect(body).toEqual({ error, operation_status: 'rejected' })
  })

  it('never answers raw English: an uncoded English refusal gets the sentence for its status', async () => {
    const { status, body } = await approve('send_invoice', {
      status: 'rejected',
      auto_rejected: true,
      error: 'Credit notes must be issued through the invoice send flow',
      http_status: 409,
      operation_status: 'rejected',
    })
    expect(status).toBe(409)
    expect(typeof body.error).toBe('string')
    expect(body.error).not.toContain('Credit notes')
    expect(body.operation_status).toBe('rejected')
  })

  // The sentence for a 500 says to try again: what is booked would be booked twice.
  it('says that something was booked when an approval that ended half done has no sentence for a person', async () => {
    const { status, body } = await approve('settle_rot_rut_payout', {
      status: 'failed',
      error: 'rot/rut payout settle failed (stage: update)',
      http_status: 500,
      code: 'partial_commit',
      data: { posted_ids: { journal_entry_id: 'je-1' } },
      operation_status: 'failed_partial',
    })
    expect(status).toBe(500)
    expect(body).toEqual({ error: getErrorEntry('VOUCHER_POSTED_THEN_FAILED')!.message_sv, operation_status: 'failed_partial' })
  })

  it('approves as the app door: fixable refusals keep the proposal, no warnings confirmed', async () => {
    await approve('create_voucher', { status: 'committed', operation_status: 'committed' })
    const opts = mockCommit.mock.calls[0][4] as Record<string, unknown>
    expect(opts.keepFixableRefusals).toBe(true)
    expect(opts.commitMethod).toBe('user_accept')
    expect(opts).not.toHaveProperty('acknowledgedWarnings')
    // Pinned to the company: nothing in it stops at a switch.
    expect(opts).not.toHaveProperty('stopAtCompanySwitch')
  })

  it('commits through the pinned client in the company the door checked', async () => {
    const { status } = await approve('categorize_transaction', { status: 'committed', operation_status: 'committed' })
    expect(status).toBe(200)
    const [client, userId, companyId] = mockCommit.mock.calls[0]
    expect(client).toBe(pinnedClient)
    expect(pinnedApprovalClient).toHaveBeenCalledWith('company-1')
    expect(userId).toBe('user-1')
    expect(companyId).toBe('company-1')
  })

  it('finishes in its own company when the active company is switched in another tab while it runs', async () => {
    // The door resolves company-1; from the moment the approval starts, the
    // person's active company is company-2, as after a switch in another tab.
    mockCommit.mockImplementationOnce(async () => {
      vi.mocked(getActiveCompanyId).mockResolvedValue('company-2')
      return { status: 'committed', data: { journal_entry_id: 'je-1' }, operation_status: 'committed' }
    })
    enqueue({ data: operationRow('categorize_transaction'), error: null })
    const request = createMockRequest('/api/pending-operations/op-1/commit', { method: 'POST' })
    const { status, body } = await parseJsonResponse<Envelope>(await POST(request, routeParams))
    vi.mocked(getActiveCompanyId).mockResolvedValue('company-1')

    expect(status).toBe(200)
    expect(body).toEqual({ data: { journal_entry_id: 'je-1' } })
    expect(mockCommit).toHaveBeenCalledTimes(1)
    expect(mockCommit.mock.calls[0][0]).toBe(pinnedClient)
    expect(mockCommit.mock.calls[0][2]).toBe('company-1')
  })

  it('VOUCHER_NEEDS_CONFIRMATION: the proposal stays pending and the warnings reach the client', async () => {
    const warnings = [{ code: 'VOUCHER_DUPLICATE_IN_BOOKS', message_sv: 'Finns redan.', message_en: 'Exists.', details: {} }]
    const { status, body } = await approve('create_voucher', {
      status: 'failed',
      error: 'Verifikationen behöver bekräftas innan den bokförs. Läs varningarna och bekräfta att den stämmer, eller rätta den.',
      http_status: 409,
      code: 'VOUCHER_NEEDS_CONFIRMATION',
      data: { warnings },
      operation_status: 'pending',
    })
    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'VOUCHER_NEEDS_CONFIRMATION',
      details: { warnings, operation_status: 'pending' },
    })
  })

  it('passes the warnings the person confirmed on to the approval', async () => {
    const { status } = await approve(
      'create_voucher',
      { status: 'committed', data: { journal_entry_id: 'je-1' }, operation_status: 'committed' },
      { acknowledged_warnings: ['VOUCHER_DUPLICATE_IN_BOOKS'] },
    )
    expect(status).toBe(200)
    expect(mockCommit.mock.calls[0][4]).toMatchObject({
      keepFixableRefusals: true,
      acknowledgedWarnings: ['VOUCHER_DUPLICATE_IN_BOOKS'],
    })
  })

  it('takes both answers in one body: the duplicate booked over and the warnings confirmed', async () => {
    const duplicate = '7b1f6f0e-51c4-4a0a-9a1e-0f5e3c1b2a10'
    const { status } = await approve(
      'create_voucher',
      { status: 'committed', data: { journal_entry_id: 'je-1' }, operation_status: 'committed' },
      { acknowledged_warnings: ['VOUCHER_DUPLICATE_IN_BOOKS'], expected_duplicate_journal_entry_id: duplicate },
    )
    expect(status).toBe(200)
    expect(mockCommit.mock.calls[0][4]).toMatchObject({
      keepFixableRefusals: true,
      acknowledgedWarnings: ['VOUCHER_DUPLICATE_IN_BOOKS'],
      duplicateReview: { expectedJournalEntryId: duplicate },
    })
  })

  it('returns 400 for a body that is not the approval body, before anything runs', async () => {
    const request = createMockRequest('/api/pending-operations/op-1/commit', {
      method: 'POST',
      body: { acknowledged_warnings: 'VOUCHER_DUPLICATE_IN_BOOKS' },
    })
    const { status, body } = await parseJsonResponse<Envelope>(await POST(request, routeParams))
    expect(status).toBe(400)
    expect((body.error as { code: string }).code).toBe('VALIDATION_ERROR')
    expect(mockCommit).not.toHaveBeenCalled()
  })

  it('says a proposal kept by a recoverable refusal is still pending', async () => {
    const { status, body } = await approve('submit_vat_declaration', {
      status: 'failed',
      error: 'Sessionen har gått ut. Logga in med BankID igen.',
      http_status: 401,
      code: 'SKATTEVERKET_NOT_CONNECTED',
      operation_status: 'pending',
    })
    expect(status).toBe(401)
    expect(body.error).toMatchObject({
      code: 'SKATTEVERKET_NOT_CONNECTED',
      details: { operation_status: 'pending' },
    })
  })
})
