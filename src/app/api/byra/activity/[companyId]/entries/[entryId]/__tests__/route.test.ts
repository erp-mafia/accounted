import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
  sign: vi.fn(),
  emit: vi.fn(),
  references: vi.fn(),
}))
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
vi.mock('@/lib/core/bookkeeping/journal-entry-references', () => ({ getJournalEntryUnderlagReferences: (...a: unknown[]) => mocks.references(...a) }))
vi.mock('@/lib/events', () => ({ eventBus: { emit: (...a: unknown[]) => mocks.emit(...a) } }))

import { GET } from '../route'

const CLIENT = '11111111-1111-4111-8111-111111111111'
const ENTRY = '22222222-2222-4222-8222-222222222222'
const ANNA = '33333333-3333-4333-8333-333333333333'

type ErrorBody = { error: { code: string } }
type DataBody = {
  data: {
    voucher: string
    lines: Array<{ account_number: string }>
    accountNames: Record<string, string>
    references: Array<{ type: string; number: string | null }>
    documents: Array<{ fileName: string; url: string | null }>
    booked: { actorType: string; personName: string | null }
    proposal: { approval: { kind: string; userId?: string } | null; approverName: string | null } | null
  }
}

const call = (companyId = CLIENT, entryId = ENTRY) =>
  GET(new Request(`https://app.test/api/byra/activity/${companyId}/entries/${entryId}`), { params: Promise.resolve({ companyId, entryId }) })

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: ANNA }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  mocks.sign.mockResolvedValue({ data: { signedUrl: 'https://files.test/signed' }, error: null })
  mocks.emit.mockResolvedValue(undefined)
  mocks.references.mockResolvedValue([])
  session.setTable('companies', { data: { id: CLIENT } })
  session.setTable('journal_entries', {
    data: {
      id: ENTRY,
      voucher_series: 'A',
      voucher_number: 412,
      entry_date: '2026-12-17',
      description: 'Telia',
      status: 'posted',
      committed_at: '2026-12-17T14:32:00Z',
      committed_actor_type: 'mcp_oauth',
      committed_actor_label: 'Claude (Anthropic)',
      committed_by: ANNA,
      user_id: ANNA,
      lines: [
        { account_number: '2440', debit_amount: 0, credit_amount: 1250, line_description: null, sort_order: 2 },
        { account_number: '6212', debit_amount: 1000, credit_amount: 0, line_description: null, sort_order: 0 },
        { account_number: '2641', debit_amount: 250, credit_amount: 0, line_description: null, sort_order: 1 },
      ],
    },
  })
  session.setTable('chart_of_accounts', { data: [{ account_number: '6212', account_name: 'Mobiltelefon' }] })
  session.setTable('document_attachments', {
    data: [{ id: 'doc-1', file_name: 'telia.pdf', mime_type: 'application/pdf', storage_path: `documents/${CLIENT}/telia.pdf` }],
  })
  session.setTable('pending_operations', {
    data: [{ created_at: '2026-12-17T14:31:00Z', actor_type: 'mcp_oauth', actor_label: 'Claude (Anthropic)', user_id: ANNA, result_data: { journal_entry_id: ENTRY, approver: { actor_type: 'user', actor_label: null, user_id: ANNA } }, resolved_at: '2026-12-17T14:32:00Z', operation_number: 9 }],
  })
  service.setTable('profiles', { data: [{ id: ANNA, email: 'anna@byra.test', full_name: 'Anna Ek' }] })
})

describe('GET /api/byra/activity/:companyId/entries/:entryId', () => {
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
    const { status, body } = await parseJsonResponse<ErrorBody>(await call(CLIENT, 'nope'))
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 404 for a company that is not a live client of the team', async () => {
    session.setTable('companies', { data: null })
    const { status } = await parseJsonResponse<ErrorBody>(await call())
    expect(status).toBe(404)
    expect(session.calls.some((c) => c.table === 'journal_entries')).toBe(false)
  })

  it('answers 404 for a verifikat the person cannot read', async () => {
    session.setTable('journal_entries', { data: null })
    expect((await call()).status).toBe(404)
  })

  it('answers the verifikat with its lines in order, its signed underlag and how it came in', async () => {
    const { status, body } = await parseJsonResponse<DataBody>(await call())
    expect(status).toBe(200)
    expect(body.data.voucher).toBe('A412')
    expect(body.data.lines.map((l) => l.account_number)).toEqual(['6212', '2641', '2440'])
    expect(body.data.accountNames).toEqual({ '6212': 'Mobiltelefon' })
    expect(body.data.documents).toEqual([expect.objectContaining({ fileName: 'telia.pdf', url: 'https://files.test/signed' })])
    expect(body.data.booked).toEqual(expect.objectContaining({ actorType: 'mcp_oauth', personName: 'Anna Ek' }))
    expect(body.data.proposal?.approval).toEqual({ kind: 'person', userId: ANNA })
    expect(body.data.proposal?.approverName).toBe('Anna Ek')
    // The company is named on every read, and the team on the client check.
    expect(session.calls.filter((c) => c.table === 'companies' && c.method === 'eq').map((c) => c.args)).toEqual([
      ['id', CLIENT],
      ['team_id', 'team-1'],
    ])
    expect(mocks.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'document.accessed' }))
  })

  it('leaves a file whose key is outside the company unsigned', async () => {
    session.setTable('document_attachments', {
      data: [{ id: 'doc-2', file_name: 'x.pdf', mime_type: 'application/pdf', storage_path: 'documents/other-company/x.pdf' }],
    })
    const { body } = await parseJsonResponse<DataBody>(await call())
    expect(body.data.documents[0].url).toBeNull()
    expect(mocks.sign).not.toHaveBeenCalled()
  })

  it('shows the supplier invoice’s own file for a payment, and names what has no file', async () => {
    // Nothing on the verifikat itself, then the invoice's own file.
    session.setTable('document_attachments', [
      { data: [] },
      { data: [{ id: 'doc-1', file_name: 'telia.pdf', mime_type: 'application/pdf', storage_path: `documents/${CLIENT}/telia.pdf` }] },
    ])
    mocks.references.mockResolvedValue([
      { type: 'supplier_invoice', id: 's1', number: '4471', document_id: 'doc-1' },
      { type: 'invoice', id: 'i1', number: '1042' },
    ])
    const { body } = await parseJsonResponse<DataBody>(await call())
    expect(body.data.documents).toEqual([expect.objectContaining({ fileName: 'telia.pdf', url: 'https://files.test/signed' })])
    expect(body.data.references).toEqual([{ type: 'invoice', number: '1042' }])
    expect(mocks.references).toHaveBeenCalledWith(session.supabase, CLIENT, ENTRY)
  })

  it('leaves out a file whose link was struck', async () => {
    await call()
    expect(session.calls).toContainEqual(expect.objectContaining({ table: 'document_attachments', method: 'is', args: ['link_struck_at', null] }))
  })
})
