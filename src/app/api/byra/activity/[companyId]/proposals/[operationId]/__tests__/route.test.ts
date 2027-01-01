import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn(), sign: vi.fn(), emit: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => service.supabase),
}))
vi.mock('@/lib/core/documents/storage-key', () => ({
  isDocumentKeyOfCompany: (path: string, companyId: string) => path.startsWith(`documents/${companyId}/`),
  signDocumentObject: (...a: unknown[]) => mocks.sign(...a),
}))
vi.mock('@/lib/events', () => ({ eventBus: { emit: (...a: unknown[]) => mocks.emit(...a) } }))

import { GET } from '../route'

const CLIENT = '11111111-1111-4111-8111-111111111111'
const OPERATION = '22222222-2222-4222-8222-222222222222'
const ANNA = '33333333-3333-4333-8333-333333333333'
const DOCUMENT = '44444444-4444-4444-8444-444444444444'
const BANK_ROW = '55555555-5555-4555-8555-555555555555'

type ErrorBody = { error: { code: string } }
type DataBody = {
  data: {
    op: { operation_type: string; params: Record<string, unknown>; preview_data: Record<string, unknown> }
    documents: Array<{ id: string; url: string | null }>
    expectsUnderlag: boolean
    accountNames: Record<string, string>
  }
}

const call = (companyId = CLIENT, operationId = OPERATION) =>
  GET(new Request(`https://app.test/api/byra/activity/${companyId}/proposals/${operationId}`), { params: Promise.resolve({ companyId, operationId }) })

const proposal = (over: Record<string, unknown> = {}) => ({
  id: OPERATION,
  company_id: CLIENT,
  operation_type: 'create_voucher',
  status: 'pending',
  title: 'Verifikat: Ahlsell',
  params: { document_id: DOCUMENT, file_base64: 'AAAA', notes: 'Material' },
  preview_data: { lines: [{ account_number: '4010', debit_amount: 100, credit_amount: 0 }, { account_number: '2440', debit_amount: 0, credit_amount: 100 }] },
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: ANNA }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  mocks.sign.mockResolvedValue({ data: { signedUrl: 'https://files.test/signed' }, error: null })
  mocks.emit.mockResolvedValue(undefined)
  session.setTable('companies', { data: { id: CLIENT } })
  session.setTable('pending_operations', { data: proposal() })
  session.setTable('chart_of_accounts', { data: [{ account_number: '4010', account_name: 'Inköp av material' }] })
  session.setTable('document_attachments', { data: [{ id: DOCUMENT, file_name: 'ahlsell.pdf', mime_type: 'application/pdf', storage_path: `documents/${CLIENT}/a.pdf` }] })
})

describe('GET /api/byra/activity/:companyId/proposals/:operationId', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await call()).status).toBe(401)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 403 outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    const { status, body } = await parseJsonResponse<ErrorBody>(await call())
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
  })

  it('answers 400 for an id that is not a uuid', async () => {
    expect((await call(CLIENT, 'nope')).status).toBe(400)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 404 for a company that is not a live client of the team', async () => {
    session.setTable('companies', { data: null })
    expect((await call()).status).toBe(404)
    expect(session.calls.some((c) => c.table === 'pending_operations')).toBe(false)
  })

  it('answers 404 for a proposal that no longer waits', async () => {
    session.setTable('pending_operations', { data: null })
    expect((await call()).status).toBe(404)
    expect(session.calls).toContainEqual(expect.objectContaining({ table: 'pending_operations', method: 'eq', args: ['status', 'pending'] }))
  })

  it('answers the proposal with its signed underlag and the client’s account names', async () => {
    const { status, body } = await parseJsonResponse<DataBody>(await call())
    expect(status).toBe(200)
    expect(body.data.documents).toEqual([expect.objectContaining({ id: DOCUMENT, url: 'https://files.test/signed' })])
    expect(body.data.expectsUnderlag).toBe(true)
    expect(body.data.accountNames).toEqual({ '4010': 'Inköp av material' })
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'document.accessed' }))
  })

  it('sends only the params the drawer reads, never a staged file', async () => {
    const { body } = await parseJsonResponse<DataBody>(await call())
    expect(body.data.op.params).toEqual({ document_id: DOCUMENT, notes: 'Material' })
  })

  it('says that a changed employee is to be paid on another account, and not which: that is for who approves it', async () => {
    const raise = { field: 'monthly_salary', from: 32000, to: 34000 }
    const account = [{ field: 'clearing_number', from: '6000', to: '9999' }, { field: 'bank_account_number', from: '1234567', to: '7654321' }]
    const preview_data = { employee_name: 'Anna Ek', changes: [raise, ...account], bank_details_changed: true }
    session.setTable('pending_operations', { data: proposal({ operation_type: 'update_employee', params: { employee_id: ANNA, patch: { bank_account_number: '7654321' } }, preview_data }) })
    const { body } = await parseJsonResponse<DataBody>(await call())
    expect(body.data.op.preview_data).toEqual({ ...preview_data, changes: [raise] })
    expect(body.data.op.params).toEqual({})
  })

  it('finds the underlag on the bank row a proposal books', async () => {
    session.setTable('pending_operations', { data: proposal({ operation_type: 'categorize_transaction', params: { transaction_id: BANK_ROW } }) })
    session.setTable('transactions', { data: { id: BANK_ROW, document_id: DOCUMENT, date: '2026-12-16', description: 'Ahlsell', merchant_name: null, amount: -100, currency: 'SEK' } })
    session.setTable('invoice_inbox_items', { data: null })
    // The bank row's document, then its row to sign.
    session.setTable('document_attachments', [
      { data: { id: DOCUMENT, file_name: 'ahlsell.pdf', mime_type: 'application/pdf', extracted_data: null } },
      { data: [{ id: DOCUMENT, file_name: 'ahlsell.pdf', mime_type: 'application/pdf', storage_path: `documents/${CLIENT}/a.pdf` }] },
    ])
    const { body } = await parseJsonResponse<DataBody>(await call())
    expect(body.data.documents.map((d) => d.id)).toEqual([DOCUMENT])
  })
})
