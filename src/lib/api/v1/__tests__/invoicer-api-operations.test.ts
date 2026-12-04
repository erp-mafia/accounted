/**
 * An API key acting for the invoicing role (Fakturering) is refused on v1
 * what the dashboard refuses the role (lib/auth/invoicer-role.ts
 * roleAllowsApiOperation): every operation of INVOICER_API_OPERATION_ROUTES
 * answers the dashboard's 403 at the company gate, before its handler reads
 * or writes anything, for a commit, a dry run and a staging alike. An
 * owner's, admin's or member's key still reaches the handler.
 *
 * And every v1 endpoint the role's scopes reach is either refused or named
 * below, so an endpoint added under those scopes is a reviewed decision.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
// The permission shadow's row, written after the response.
vi.mock('@/lib/permissions/shadow-writer', () => ({ insertShadowRow: vi.fn() }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { INVOICER_API_OPERATION_ROUTES, INVOICER_API_SCOPES, INVOICER_ROUTE_REFUSAL } from '@/lib/auth/invoicer-role'
import { resetPermissionShadowForTests } from '@/lib/permissions/shadow'
import { insertShadowRow } from '@/lib/permissions/shadow-writer'
import { invoicesBook, invoicesBulkBook } from '@/lib/operations/invoice-booking'
import { invoicesUnderlagAttach, invoicesUnderlagDetach } from '@/lib/operations/invoice-underlag'
import { invoicesCancel } from '@/lib/operations/invoice-cancel'
import { collectionsPaymentsBook } from '@/lib/operations/collections-booking'
import { invoicesSetoffBook } from '@/lib/operations/counterparty-setoff'
import type { AnyOperation } from '@/lib/operations/types'
import { createTableMockSupabase } from '@/tests/helpers'
import { POST as markPaid } from '@/app/api/v1/companies/[companyId]/invoices/[id]/mark-paid/route'
import { POST as book } from '@/app/api/v1/companies/[companyId]/invoices/[id]/book/route'
import { POST as bulkBook } from '@/app/api/v1/companies/[companyId]/invoices/bulk-book/route'
import { POST as attachUnderlag } from '@/app/api/v1/companies/[companyId]/invoices/[id]/underlag/route'
import { DELETE as detachUnderlag } from '@/app/api/v1/companies/[companyId]/invoices/[id]/underlag/[documentId]/route'
import { POST as cancel } from '@/app/api/v1/companies/[companyId]/invoices/[id]/cancel/route'
import { POST as bookCollectedPayment } from '@/app/api/v1/companies/[companyId]/collections/payments/[paymentId]/book/route'
import { POST as bookSetoff } from '@/app/api/v1/companies/[companyId]/setoffs/route'
import { listEndpoints } from '../registry'
import '../load-routes'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DOCUMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAYMENT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SUPPLIER_INVOICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}`

type Handler = (request: Request, params: { params: Promise<Record<string, string>> }) => Promise<Response>

interface Door {
  operation: string
  handler: Handler
  method: 'POST' | 'DELETE'
  url: string
  params: Record<string, string>
  body?: Record<string, unknown>
  /** The operation behind an operation door; mark-paid is hand-written. */
  op?: AnyOperation
}

const DOORS: Door[] = [
  {
    operation: 'invoices.mark-paid',
    handler: markPaid as Handler,
    method: 'POST',
    url: `${BASE}/invoices/${INVOICE_ID}/mark-paid`,
    params: { companyId: COMPANY_ID, id: INVOICE_ID },
    body: { payment_date: '2026-05-12' },
  },
  {
    operation: 'invoices.book',
    handler: book as Handler,
    method: 'POST',
    url: `${BASE}/invoices/${INVOICE_ID}/book`,
    params: { companyId: COMPANY_ID, id: INVOICE_ID },
    op: invoicesBook,
  },
  {
    operation: 'invoices.bulk-book',
    handler: bulkBook as Handler,
    method: 'POST',
    url: `${BASE}/invoices/bulk-book`,
    params: { companyId: COMPANY_ID },
    body: { invoice_ids: [INVOICE_ID] },
    op: invoicesBulkBook,
  },
  {
    operation: 'invoices.underlag.attach',
    handler: attachUnderlag as Handler,
    method: 'POST',
    url: `${BASE}/invoices/${INVOICE_ID}/underlag`,
    params: { companyId: COMPANY_ID, id: INVOICE_ID },
    body: { document_ids: [DOCUMENT_ID] },
    op: invoicesUnderlagAttach,
  },
  {
    operation: 'invoices.underlag.detach',
    handler: detachUnderlag as Handler,
    method: 'DELETE',
    url: `${BASE}/invoices/${INVOICE_ID}/underlag/${DOCUMENT_ID}`,
    params: { companyId: COMPANY_ID, id: INVOICE_ID, documentId: DOCUMENT_ID },
    op: invoicesUnderlagDetach,
  },
  {
    operation: 'invoices.cancel',
    handler: cancel as Handler,
    method: 'POST',
    url: `${BASE}/invoices/${INVOICE_ID}/cancel`,
    params: { companyId: COMPANY_ID, id: INVOICE_ID },
    op: invoicesCancel,
  },
  {
    operation: 'collections.payments.book',
    handler: bookCollectedPayment as Handler,
    method: 'POST',
    url: `${BASE}/collections/payments/${PAYMENT_ID}/book`,
    params: { companyId: COMPANY_ID, paymentId: PAYMENT_ID },
    op: collectionsPaymentsBook,
  },
  {
    operation: 'invoices.setoff.book',
    handler: bookSetoff as Handler,
    method: 'POST',
    url: `${BASE}/setoffs`,
    params: { companyId: COMPANY_ID },
    body: { invoice_id: INVOICE_ID, supplier_invoice_id: SUPPLIER_INVOICE_ID },
    op: invoicesSetoffBook,
  },
]

function call(door: Door, query = ''): Promise<Response> {
  return door.handler(
    new Request(`${door.url}${query}`, {
      method: door.method,
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Idempotency-Key': 'idem0206-7777-4abc-8def-1234567890ab',
        'Content-Type': 'application/json',
      },
      ...(door.body ? { body: JSON.stringify(door.body) } : {}),
    }),
    { params: Promise.resolve(door.params) },
  )
}

/** The key acts for a member of the company with this role; every table but the membership answers nothing. */
function asRole(role: string) {
  const mock = createTableMockSupabase({ company_members: { data: { company_id: COMPANY_ID, role }, error: null } })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

/** Let the shadow's write, queued after the response, run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  resetPermissionShadowForTests()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: [...INVOICER_API_SCOPES],
    mode: 'live',
  })
})

describe('v1 doors the invoicing role is refused', () => {
  it('covers every operation of INVOICER_API_OPERATION_ROUTES', () => {
    expect(DOORS.map((door) => door.operation).sort()).toEqual(Object.keys(INVOICER_API_OPERATION_ROUTES).sort())
  })

  describe.each(DOORS.map((door) => [door.operation, door] as const))('%s', (_operation, door) => {
    const queries = [['the commit', ''], ['the dry run', '?dry_run=true'], ...(door.op ? [['the staging', '?stage=true']] : [])]

    it.each(queries)('refuses an invoicer key %s with the dashboard 403, reading nothing past the membership', async (_door, query) => {
      const run = door.op ? vi.spyOn(door.op, 'run') : null
      const { calls } = asRole('invoicer')

      const res = await call(door, query)

      expect(res.status).toBe(403)
      const body = await res.json()
      expect(body.error.code).toBe('FORBIDDEN')
      expect(body.error.details.code).toBe(INVOICER_ROUTE_REFUSAL.code)
      expect(body.error.message).toBe(INVOICER_ROUTE_REFUSAL.messageSv)
      expect(body.error.message_en).toBe(INVOICER_ROUTE_REFUSAL.messageEn)
      expect(calls.filter((c) => c.table !== 'company_members')).toEqual([])
      if (run) expect(run).not.toHaveBeenCalled()
    })

    it('logs the refusal in the permission shadow as the documented exception', async () => {
      asRole('invoicer')

      await call(door)
      await flush()

      expect(insertShadowRow).toHaveBeenCalledWith(
        expect.objectContaining({
          door: `v1:${door.operation}`,
          today_outcome: 'deny',
          today_code: INVOICER_ROUTE_REFUSAL.code,
          expected: true,
          expected_reason: 'INVOICER_OUTSIDE_ALLOWLIST',
        }),
      )
    })

    it.each(['owner', 'admin', 'member'])('lets a key of the %s role reach the handler', async (role) => {
      const run = door.op ? vi.spyOn(door.op, 'run').mockResolvedValue({ ok: true, data: { done: true } }) : null
      const { calls } = asRole(role)

      const res = await call(door)

      if (run) {
        expect(res.status).toBe(200)
        expect(run).toHaveBeenCalledTimes(1)
        expect(run.mock.calls[0]![2]).toEqual({ dryRun: false })
      } else {
        // mark-paid reads the invoice, which this company does not have.
        expect(res.status).toBe(404)
        expect((await res.json()).error.code).toBe('INVOICE_PAID_NOT_FOUND')
        expect(calls.some((c) => c.table === 'invoices')).toBe(true)
      }
    })
  })
})

describe("the v1 endpoints the role's scopes reach", () => {
  const reachable = listEndpoints().filter(
    (endpoint) => endpoint.scope !== null && (INVOICER_API_SCOPES as readonly string[]).includes(endpoint.scope),
  )

  it('refuses only operations an invoicer key could otherwise call', () => {
    for (const operation of Object.keys(INVOICER_API_OPERATION_ROUTES)) {
      expect(reachable.some((endpoint) => endpoint.operation === operation), operation).toBe(true)
    }
  })

  // The guard: an endpoint joins the role's reach on the API only by an
  // edit of this list (or of INVOICER_API_OPERATION_ROUTES to refuse it),
  // as a route joins INVOICER_ROUTES only by an edit of its test.
  it('leaves exactly these to the role', () => {
    const left = reachable
      .map((endpoint) => endpoint.operation)
      .filter((operation) => !Object.hasOwn(INVOICER_API_OPERATION_ROUTES, operation))
      .sort()
    expect(left).toEqual(
      [
        // What its dashboard routes do: customers, articles, invoices from
        // draft to sent, credit notes (POST /api/invoices with
        // credited_invoice_id) and quotes. Two inputs are refused in the
        // handler, as the dashboard has no route of the role's for them:
        // mark-sent's paid_at_issue and create's is_self_billed.
        'articles.list',
        'customers.bulk-create',
        'customers.create',
        'customers.delete',
        'customers.get',
        'customers.list',
        'customers.update',
        'invoices.bulk-create',
        'invoices.create',
        'invoices.credit',
        'invoices.delete',
        'invoices.get',
        'invoices.list',
        'invoices.mark-sent',
        'invoices.pdf',
        'invoices.quote-status',
        'invoices.send',
        'invoices.update',
        // Crediting's other half, which only v1 and MCP offer; no dashboard
        // route to follow. It books nothing; with journal_entry_id it also
        // records the refund an existing verifikat booked.
        'invoices.link-credit-note',
        // Opening a collection case: staged only, and a person approves it in the app.
        'collections.cases.open',
        // No route of the role's in the dashboard, and still open here: reads
        // around the invoice, Peppol, collection cases, recurring schedules and
        // customer merges. None registers a payment; whether the role keeps
        // them on the API is a decision of its own.
        'collections.candidates.list',
        'collections.cases.action',
        'collections.cases.get',
        'collections.settlements.list',
        'customers.merge',
        'customers.merge.undo',
        'invoices.late-payment-interest.get',
        'invoices.peppol-deliveries',
        'invoices.peppol-readiness',
        'invoices.send-peppol',
        'invoices.underlag.list',
        'recurring-invoice-schedules.create',
        'recurring-invoice-schedules.list',
        'recurring-invoice-schedules.update',
      ].sort(),
    )
  })
})
