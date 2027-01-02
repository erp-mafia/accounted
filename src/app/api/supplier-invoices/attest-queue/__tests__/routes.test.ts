import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createRowsMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { ActiveCompanyFacts } from '@/lib/company/active-company'
import type { CompanyRole } from '@/types'

/**
 * The attest page's two routes: the signed-in person's answers, and the
 * document of an invoice that waits for them. Both go through the real route
 * wrapper with the role resolved, since an attester reaches them only by the
 * allowlist, and both read as the service role: what waits for the person is
 * the whole of what they may see or decide.
 */

type Row = Record<string, unknown>
const state = vi.hoisted(() => ({
  user: { id: 'kim' } as { id: string } | null,
  role: 'attester' as string,
  /** The person's own session: an attester's reads nothing, so any read on it fails the test. */
  session: {
    from: () => {
      throw new Error('read on the own session of the person')
    },
  } as unknown,
  service: null as unknown,
}))

vi.mock('@/lib/auth/require-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/require-auth')>()),
  requireAuth: vi.fn(async () =>
    state.user
      ? { user: state.user, supabase: state.session }
      : { user: null, supabase: state.session, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) },
  ),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn(async (_supabase: unknown, _userId: string, facts?: ActiveCompanyFacts) => {
    if (facts) facts.role = state.role as CompanyRole
    return 'c1'
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => state.session,
  createServiceClient: () => state.service,
}))

const approveSupplierInvoice = vi.fn()
const rejectSupplierInvoice = vi.fn()
vi.mock('@/lib/supplier-invoices/attest-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supplier-invoices/attest-service')>()),
  approveSupplierInvoice: (...args: unknown[]) => approveSupplierInvoice(...args),
  rejectSupplierInvoice: (...args: unknown[]) => rejectSupplierInvoice(...args),
  loadAttestPeople: async (_s: unknown, _companyId: string, ids: string[]) =>
    new Map(ids.map((id) => [id, { user_id: id, name: id === 'alex' ? 'Alex' : 'Kim', email: null }])),
}))
const collector = { add: vi.fn(), flush: vi.fn(), size: 0 }
vi.mock('@/lib/supplier-invoices/attest-decision-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supplier-invoices/attest-decision-notify')>()),
  createAttestDecisionBatch: () => collector,
}))
const attestInvoiceDocumentResponse = vi.fn()
vi.mock('@/lib/supplier-invoices/attest-link-route', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supplier-invoices/attest-link-route')>()),
  attestInvoiceDocumentResponse: (...args: unknown[]) => attestInvoiceDocumentResponse(...args),
}))

import { POST as decide, maxDuration } from '../decisions/route'
import { GET as readDocument } from '../document/[id]/route'

const FIRST = '11111111-1111-4111-8111-111111111111'
const SECOND = '22222222-2222-4222-8222-222222222222'
const APPROVED = '33333333-3333-4333-8333-333333333333'
const OWN = '44444444-4444-4444-8444-444444444444'
const OTHER_COMPANY = '55555555-5555-4555-8555-555555555555'

const invoice = (id: string, overrides: Row = {}): Row => ({
  id,
  company_id: 'c1',
  user_id: 'alex',
  supplier_id: 's1',
  status: 'registered',
  approved_at: null,
  is_credit_note: false,
  currency: 'SEK',
  total: 1000,
  total_sek: null,
  exchange_rate: null,
  supplier_invoice_number: `F-${id.slice(0, 4)}`,
  arrival_number: 7,
  invoice_date: '2026-12-01',
  due_date: '2999-12-31',
  remaining_amount: 1000,
  document_id: 'doc-1',
  supplier: { name: 'Möbelfirman AB' },
  ...overrides,
})

// The policy read filters its embedded substitutions by day, which the rows mock reads as columns of the row itself.
const RUNNING = { 'company_attest_substitutes.starts_on': '2000-01-01', 'company_attest_substitutes.ends_on': '2999-12-31' }
const policy = (attesters: string[]): Row => ({
  company_id: 'c1',
  enabled: true,
  threshold_amount: null,
  mode: 'any',
  attesters,
  preparer_may_attest: false,
  updated_by: null,
  updated_at: null,
  ...RUNNING,
})

let tables: Record<string, Row[]>

function seed(overrides: Record<string, Row[]> = {}) {
  tables = {
    company_attest_policies: [policy(['kim'])],
    company_attest_limits: [],
    company_settings: [{ company_id: 'c1', accounting_method: 'accrual' }],
    companies: [{ id: 'c1', name: 'Kundbolaget AB' }],
    company_members: [
      { company_id: 'c1', user_id: 'kim', role: state.role },
      { company_id: 'c1', user_id: 'alex', role: 'member' },
    ],
    supplier_invoices: [
      invoice(SECOND, { due_date: '2999-12-31', supplier: { name: 'Konsultbolaget AB' } }),
      invoice(FIRST, { due_date: '2999-01-01' }),
      invoice(APPROVED, { status: 'approved', approved_at: '2026-12-02T10:00:00Z' }),
      invoice(OWN, { user_id: 'kim' }),
      invoice(OTHER_COMPANY, { company_id: 'c2' }),
    ],
    supplier_invoice_attestations: [],
    ...overrides,
  }
  state.service = createRowsMockSupabase(tables).supabase
}

type Answer = { data: { results: Row[]; page: { attests: boolean; waiting: number; invoices: Array<Row & { id: string }> } } }
const answer = (decisions: unknown[]) =>
  decide(createMockRequest('/api/supplier-invoices/attest-queue/decisions', { method: 'POST', body: { decisions } }), createMockRouteParams({}))
const document = (id: string) => readDocument(createMockRequest(`/api/supplier-invoices/attest-queue/document/${id}`), createMockRouteParams({ id }))

/** The attest is complete: the invoice leaves the queue, as the database leaves it. */
function approveInTable(id: string) {
  Object.assign(tables.supplier_invoices.find((row) => row.id === id)!, { status: 'approved', approved_at: '2026-12-03T10:00:00Z' })
}

describe('the attest page of the app: its routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.user = { id: 'kim' }
    state.role = 'attester'
    collector.flush.mockResolvedValue(undefined)
    attestInvoiceDocumentResponse.mockResolvedValue(new Response('pdf', { status: 200 }))
    approveSupplierInvoice.mockImplementation(async (_op: unknown, { invoiceId }: { invoiceId: string }) => {
      approveInTable(invoiceId)
      return { ok: true, data: { approved: true, invoice: { approved_at: '2026-12-03T10:00:00Z' }, attest: { remaining: [] }, attestation_id: 'a-1' } }
    })
    rejectSupplierInvoice.mockImplementation(async (_op: unknown, { invoiceId, comment }: { invoiceId: string; comment: string | null }) => {
      tables.supplier_invoice_attestations.push({
        id: 'r-new',
        company_id: 'c1',
        supplier_invoice_id: invoiceId,
        user_id: 'kim',
        decision: 'rejected',
        comment,
        decided_at: '2026-12-03T10:00:00.000Z',
      })
      return { ok: true, data: { supplier_invoice_id: invoiceId, attestation_id: 'r-new', status: 'registered' } }
    })
    seed()
  })

  it('answers 401 without a session', async () => {
    state.user = null
    expect((await answer([{ invoice_id: FIRST, decision: 'approve', seen_rejection_at: null }])).status).toBe(401)
    expect((await document(FIRST)).status).toBe(401)
    expect(approveSupplierInvoice).not.toHaveBeenCalled()
    expect(attestInvoiceDocumentResponse).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not a list of answers', async () => {
    const one = { invoice_id: FIRST, decision: 'approve', seen_rejection_at: null }
    for (const decisions of [
      [],
      [{ ...one, invoice_id: 'not-a-uuid' }],
      [{ ...one, decision: 'maybe' }],
      // What the person was shown is part of the answer, never assumed.
      [{ invoice_id: FIRST, decision: 'approve' }],
      [{ ...one, user_id: 'alex' }],
      Array.from({ length: 101 }, () => one),
    ]) {
      expect((await answer(decisions)).status).toBe(400)
    }
    expect(approveSupplierInvoice).not.toHaveBeenCalled()
  })

  it('records the answers as the signed-in person, in one collector, and answers with what waits after them', async () => {
    const { status, body } = await parseJsonResponse<Answer>(
      await answer([
        { invoice_id: FIRST, decision: 'approve', seen_rejection_at: null },
        { invoice_id: SECOND, decision: 'reject', comment: '  Fel belopp  ', seen_rejection_at: null },
      ]),
    )
    expect(status).toBe(200)
    expect(body.data.results).toEqual([
      { invoice_id: FIRST, ok: true, decision: 'approved', attested: true },
      { invoice_id: SECOND, ok: true, decision: 'rejected' },
    ])
    expect(approveSupplierInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'c1', userId: 'kim', supabase: state.service }),
      expect.objectContaining({ invoiceId: FIRST, source: 'app', writer: state.service, decisions: collector }),
    )
    expect(rejectSupplierInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'c1', userId: 'kim' }),
      expect.objectContaining({ invoiceId: SECOND, comment: 'Fel belopp', source: 'app' }),
    )
    expect(collector.flush).toHaveBeenCalledTimes(1)
    // The approved one is gone, and so is the rejected one: it waits on whoever corrects it.
    expect(body.data.page).toEqual({ attests: true, waiting: 0, invoices: [] })
  })

  it("decides nothing that does not wait for the person: approved, their own, another company's", async () => {
    const { status, body } = await parseJsonResponse<Answer>(
      await answer([APPROVED, OWN, OTHER_COMPANY].map((id) => ({ invoice_id: id, decision: 'approve', seen_rejection_at: null }))),
    )
    expect(status).toBe(200)
    expect(body.data.results).toEqual([APPROVED, OWN, OTHER_COMPANY].map((id) => ({ invoice_id: id, ok: false, code: 'NOT_FOUND' })))
    expect(body.data.page.invoices.map((i) => i.id)).toEqual([FIRST, SECOND])
    expect(approveSupplierInvoice).not.toHaveBeenCalled()
  })

  it('decides nothing for an attester the policy does not name', async () => {
    seed({ company_attest_policies: [policy(['alex'])] })
    const { body } = await parseJsonResponse<Answer>(await answer([{ invoice_id: FIRST, decision: 'approve', seen_rejection_at: null }]))
    expect(body.data.results).toEqual([{ invoice_id: FIRST, ok: false, code: 'NOT_FOUND' }])
    expect(body.data.page).toEqual({ attests: false, waiting: 0, invoices: [] })
    expect((await document(FIRST)).status).toBe(404)
    expect(approveSupplierInvoice).not.toHaveBeenCalled()
  })

  it('takes no answer to an invoice that stands rejected, nor opens its document, until it is sent for attest again', async () => {
    const rejection = { id: 'r-1', company_id: 'c1', supplier_invoice_id: FIRST, user_id: 'alex', decision: 'rejected', comment: null, decided_at: '2026-12-02T12:00:00Z' }
    seed({ supplier_invoice_attestations: [rejection] })
    const { body } = await parseJsonResponse<Answer>(await answer([{ invoice_id: FIRST, decision: 'approve', seen_rejection_at: null }]))
    expect(body.data.results).toEqual([{ invoice_id: FIRST, ok: false, code: 'NOT_FOUND' }])
    expect(body.data.page.invoices.map((i) => i.id)).toEqual([SECOND])
    expect((await document(FIRST)).status).toBe(404)
    expect(approveSupplierInvoice).not.toHaveBeenCalled()

    seed({ supplier_invoice_attestations: [{ ...rejection, resubmitted_at: '2026-12-02T13:00:00Z', resubmitted_by: 'alex' }] })
    expect((await document(FIRST)).status).toBe(200)
  })

  it('records no answer given before a rejection the person has not seen, and takes one that had seen it', async () => {
    const at = '2026-12-02T12:00:00.123Z'
    seed({
      supplier_invoice_attestations: [
        {
          id: 'r-1',
          company_id: 'c1',
          supplier_invoice_id: FIRST,
          user_id: 'alex',
          decision: 'rejected',
          comment: null,
          decided_at: at,
          resubmitted_at: '2026-12-02T13:00:00Z',
          resubmitted_by: 'alex',
        },
      ],
    })
    const unseen = await parseJsonResponse<Answer>(await answer([{ invoice_id: FIRST, decision: 'approve', seen_rejection_at: null }]))
    expect(unseen.body.data.results).toEqual([{ invoice_id: FIRST, ok: false, code: 'ATTEST_NOT_PENDING' }])
    expect(approveSupplierInvoice).not.toHaveBeenCalled()
    expect(unseen.body.data.page.invoices[0]).toMatchObject({ id: FIRST, rejection: { by: 'Alex', own: false, at } })

    const seen = await parseJsonResponse<Answer>(await answer([{ invoice_id: FIRST, decision: 'approve', seen_rejection_at: at }]))
    expect(seen.body.data.results).toEqual([{ invoice_id: FIRST, ok: true, decision: 'approved', attested: true }])
  })

  it('serves the document of an invoice that waits for the person, and of no other', async () => {
    expect((await document(FIRST)).status).toBe(200)
    expect(attestInvoiceDocumentResponse).toHaveBeenCalledWith(state.service, 'c1', FIRST, expect.anything(), expect.any(String))
    attestInvoiceDocumentResponse.mockClear()
    for (const id of [APPROVED, OWN, OTHER_COMPANY]) expect((await document(id)).status, id).toBe(404)
    expect(attestInvoiceDocumentResponse).not.toHaveBeenCalled()
  })

  it('answers 404 to a malformed id, for a role the wrapper lets past', async () => {
    state.role = 'viewer'
    seed()
    expect((await document('not-an-id')).status).toBe(404)
  })

  it('is open to a viewer the policy names, and closed to an invoicer', async () => {
    state.role = 'viewer'
    seed()
    const { body } = await parseJsonResponse<Answer>(await answer([{ invoice_id: FIRST, decision: 'approve', seen_rejection_at: null }]))
    expect(body.data.results).toEqual([{ invoice_id: FIRST, ok: true, decision: 'approved', attested: true }])

    approveSupplierInvoice.mockClear()
    state.role = 'invoicer'
    seed()
    expect((await answer([{ invoice_id: FIRST, decision: 'approve', seen_rejection_at: null }])).status).toBe(403)
    expect((await document(FIRST)).status).toBe(403)
    expect(approveSupplierInvoice).not.toHaveBeenCalled()
  })

  it('has time for a page of approvals, one after the other', () => {
    expect(maxDuration).toBe(300)
  })
})
