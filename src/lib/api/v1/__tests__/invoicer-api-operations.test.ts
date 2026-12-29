/**
 * An API key acting for the invoicing role (Fakturering) is refused on v1
 * what the dashboard refuses the role (lib/auth/invoicer-role.ts):
 *   - every operation of INVOICER_API_OPERATION_ROUTES answers the
 *     dashboard's 403 at the company gate, before its handler reads or
 *     writes anything, for a commit, a dry run and a staging alike;
 *   - a call carrying an input of INVOICER_API_INPUT_ROUTES answers the same
 *     before the operation runs.
 * An owner's, admin's or member's key still reaches the handler.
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
import {
  INVOICER_API_INPUT_ROUTES,
  INVOICER_API_OPERATION_ROUTES,
  INVOICER_API_SCOPES,
  INVOICER_ROUTE_REFUSAL,
} from '@/lib/auth/invoicer-role'
import { resetPermissionShadowForTests } from '@/lib/permissions/shadow'
import { insertShadowRow } from '@/lib/permissions/shadow-writer'
import { ALL_OPERATIONS } from '@/lib/operations/registry'
import type { AnyOperation } from '@/lib/operations/types'
import { createTableMockSupabase } from '@/tests/helpers'
import { POST as markPaid } from '@/app/api/v1/companies/[companyId]/invoices/[id]/mark-paid/route'
import { POST as book } from '@/app/api/v1/companies/[companyId]/invoices/[id]/book/route'
import { POST as bulkBook } from '@/app/api/v1/companies/[companyId]/invoices/bulk-book/route'
import { GET as listUnderlag, POST as attachUnderlag } from '@/app/api/v1/companies/[companyId]/invoices/[id]/underlag/route'
import { DELETE as detachUnderlag } from '@/app/api/v1/companies/[companyId]/invoices/[id]/underlag/[documentId]/route'
import { GET as listAttachments, POST as attachAttachments } from '@/app/api/v1/companies/[companyId]/invoices/[id]/attachments/route'
import { DELETE as detachAttachment } from '@/app/api/v1/companies/[companyId]/invoices/[id]/attachments/[documentId]/route'
import { POST as cancel } from '@/app/api/v1/companies/[companyId]/invoices/[id]/cancel/route'
import { GET as peppolReadiness } from '@/app/api/v1/companies/[companyId]/invoices/[id]/peppol/route'
import { GET as peppolDeliveries } from '@/app/api/v1/companies/[companyId]/invoices/[id]/peppol/deliveries/route'
import { POST as sendPeppol } from '@/app/api/v1/companies/[companyId]/invoices/[id]/send-peppol/route'
import { POST as sendDigitalMailbox } from '@/app/api/v1/companies/[companyId]/invoices/[id]/send-digital-mailbox/route'
import { GET as latePaymentInterest } from '@/app/api/v1/companies/[companyId]/invoices/late-payment-interest/route'
import {
  GET as listRecurring,
  POST as createRecurring,
} from '@/app/api/v1/companies/[companyId]/recurring-invoice-schedules/route'
import { PATCH as updateRecurring } from '@/app/api/v1/companies/[companyId]/recurring-invoice-schedules/[id]/route'
import { POST as mergeCustomers } from '@/app/api/v1/companies/[companyId]/customers/merge/route'
import { POST as undoCustomerMerge } from '@/app/api/v1/companies/[companyId]/customers/merges/[mergeId]/undo/route'
import { GET as collectionCandidates } from '@/app/api/v1/companies/[companyId]/collections/candidates/route'
import {
  GET as getCollectionCase,
  POST as openCollectionCase,
} from '@/app/api/v1/companies/[companyId]/invoices/[id]/collection/route'
import { POST as collectionCaseAction } from '@/app/api/v1/companies/[companyId]/invoices/[id]/collection/actions/route'
import { GET as collectionSettlements } from '@/app/api/v1/companies/[companyId]/collections/settlements/route'
import { POST as bookCollectedPayment } from '@/app/api/v1/companies/[companyId]/collections/payments/[paymentId]/book/route'
import { POST as bookSetoff } from '@/app/api/v1/companies/[companyId]/setoffs/route'
import { POST as linkCreditNote } from '@/app/api/v1/companies/[companyId]/invoices/[id]/link-credit-note/route'
import { POST as sendInvoice } from '@/app/api/v1/companies/[companyId]/invoices/[id]/send/route'
import { POST as sendPaymentConfirmation } from '@/app/api/v1/companies/[companyId]/invoices/[id]/send-payment-confirmation/route'
import { POST as createInvoiceFromWebshopOrder } from '@/app/api/v1/companies/[companyId]/webshop-orders/[orderId]/create-invoice/route'
import { listEndpoints } from '../registry'
import '../load-routes'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

type Handler = (request: Request, params: { params: Promise<Record<string, string>> }) => Promise<Response>

/** The route export of every operation the role is refused. */
const HANDLERS: Record<string, Handler> = {
  'invoices.mark-paid': markPaid as Handler,
  'invoices.book': book as Handler,
  'invoices.bulk-book': bulkBook as Handler,
  'invoices.underlag.list': listUnderlag as Handler,
  'invoices.underlag.attach': attachUnderlag as Handler,
  'invoices.underlag.detach': detachUnderlag as Handler,
  'invoices.attachments.list': listAttachments as Handler,
  'invoices.attachments.attach': attachAttachments as Handler,
  'invoices.attachments.detach': detachAttachment as Handler,
  'invoices.cancel': cancel as Handler,
  'invoices.peppol-readiness': peppolReadiness as Handler,
  'invoices.peppol-deliveries': peppolDeliveries as Handler,
  'invoices.send-peppol': sendPeppol as Handler,
  'invoices.send-digital-mailbox': sendDigitalMailbox as Handler,
  'invoices.late-payment-interest.get': latePaymentInterest as Handler,
  'recurring-invoice-schedules.list': listRecurring as Handler,
  'recurring-invoice-schedules.create': createRecurring as Handler,
  'recurring-invoice-schedules.update': updateRecurring as Handler,
  'customers.merge': mergeCustomers as Handler,
  'customers.merge.undo': undoCustomerMerge as Handler,
  'collections.candidates.list': collectionCandidates as Handler,
  'collections.cases.get': getCollectionCase as Handler,
  'collections.cases.open': openCollectionCase as Handler,
  'collections.cases.action': collectionCaseAction as Handler,
  'collections.settlements.list': collectionSettlements as Handler,
  'collections.payments.book': bookCollectedPayment as Handler,
  'invoices.setoff.book': bookSetoff as Handler,
  'invoices.send-payment-confirmation': sendPaymentConfirmation as Handler,
  'webshop-orders.create-invoice': createInvoiceFromWebshopOrder as Handler,
}

interface Door {
  operation: string
  handler: Handler
  method: string
  url: string
  params: Record<string, string>
  /** The operation behind an operation door; mark-paid is hand-written. */
  op?: AnyOperation
}

/** A request to an endpoint path, with a uuid for every path parameter. */
function doorFor(operation: string, method: string, path: string, op?: AnyOperation): Door {
  const params: Record<string, string> = {}
  const url = path.replace(/:(\w+)/g, (_match, name: string) => {
    params[name] = name === 'companyId' ? COMPANY_ID : Object.keys(params).length > 1 ? OTHER_ID : ID
    return params[name]
  })
  return { operation, handler: HANDLERS[operation], method, url: `https://x.test${url}`, params, op }
}

const OPERATIONS = new Map(ALL_OPERATIONS.map((op) => [op.id, op]))

const DOORS: Door[] = Object.keys(INVOICER_API_OPERATION_ROUTES).map((operation) => {
  const op = OPERATIONS.get(operation)
  if (op?.http) return doorFor(operation, op.http.method, op.http.path, op)
  return doorFor(operation, 'POST', '/api/v1/companies/:companyId/invoices/:id/mark-paid')
})

function call(door: Door, query = '', body?: Record<string, unknown>): Promise<Response> {
  const sendsBody = door.method !== 'GET' && door.method !== 'DELETE'
  return door.handler(
    new Request(`${door.url}${query}`, {
      method: door.method,
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Idempotency-Key': 'idem0206-7777-4abc-8def-1234567890ab',
        'Content-Type': 'application/json',
      },
      ...(sendsBody ? { body: JSON.stringify(body ?? {}) } : {}),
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

/** Only the wrapper's own reads: the membership and the Idempotency-Key cache. */
const WRAPPER_TABLES = ['company_members', 'idempotency_keys', 'rpc:claim_idempotency_key']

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
  it('covers every operation of INVOICER_API_OPERATION_ROUTES with its own route', () => {
    expect(DOORS.map((door) => door.operation).sort()).toEqual(Object.keys(INVOICER_API_OPERATION_ROUTES).sort())
    for (const door of DOORS) expect(door.handler, door.operation).toBeTypeOf('function')
  })

  describe.each(DOORS.map((door) => [door.operation, door] as const))('%s', (_operation, door) => {
    const writes = door.method !== 'GET'
    const queries = [
      ['the call', ''],
      ...(writes ? [['the dry run', '?dry_run=true']] : []),
      ...(door.op?.mcp?.stage ? [['the staging', '?stage=true']] : []),
    ]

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

      // A read is not compared for a person, but is for an agent.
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
      const { calls } = asRole(role)
      if (!door.op) {
        // mark-paid reads the invoice, which this company does not have.
        const res = await call(door)
        expect(res.status).toBe(404)
        expect((await res.json()).error.code).toBe('INVOICE_PAID_NOT_FOUND')
        expect(calls.some((c) => c.table === 'invoices')).toBe(true)
        return
      }
      // The input is not what this test is about: the handler takes any.
      vi.spyOn(door.op.input as unknown as { safeParse: (value: unknown) => unknown }, 'safeParse').mockReturnValue({
        success: true,
        data: {},
      })
      const run = vi
        .spyOn(door.op, 'run')
        .mockResolvedValue(writes ? { ok: true, dryRun: true, preview: { done: true } } : { ok: true, data: { done: true } })

      // A write's dry run: the operation runs as for a commit, writing nothing.
      const res = await call(door, writes ? '?dry_run=true' : '')

      expect(res.status).toBe(200)
      expect(run).toHaveBeenCalledTimes(1)
      expect(run.mock.calls[0]![2]).toEqual({ dryRun: writes })
    })
  })
})

describe('inputs the invoicing role is refused on an operation it keeps', () => {
  const door = doorFor(
    'invoices.link-credit-note',
    'POST',
    '/api/v1/companies/:companyId/invoices/:id/link-credit-note',
    OPERATIONS.get('invoices.link-credit-note'),
  )
  door.handler = linkCreditNote as Handler
  const op = door.op!
  const LINK = { credit_note_id: OTHER_ID }
  const LINK_WITH_REFUND = { credit_note_id: OTHER_ID, journal_entry_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }

  it('names every input rule here or in self-billed.test.ts', () => {
    expect(Object.keys(INVOICER_API_INPUT_ROUTES).sort()).toEqual(['invoices.create', 'invoices.link-credit-note', 'invoices.send'])
  })

  it.each([
    ['the commit', ''],
    ['the dry run', '?dry_run=true'],
    ['the staging', '?stage=true'],
  ])('refuses an invoicer key a credit-note link that records a refund: %s', async (_door, query) => {
    const run = vi.spyOn(op, 'run')
    const { calls } = asRole('invoicer')

    const res = await call(door, query, LINK_WITH_REFUND)

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.code).toBe(INVOICER_ROUTE_REFUSAL.code)
    expect(calls.filter((c) => !WRAPPER_TABLES.includes(c.table))).toEqual([])
    expect(run).not.toHaveBeenCalled()
  })

  it('leaves the invoicer the link that records no payment', async () => {
    const run = vi.spyOn(op, 'run').mockResolvedValue({ ok: true, dryRun: true, preview: { linked: true } })
    asRole('invoicer')

    const res = await call(door, '?dry_run=true', LINK)

    expect(res.status).toBe(200)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it.each(['owner', 'admin', 'member'])('leaves the refund to a key of the %s role', async (role) => {
    const run = vi.spyOn(op, 'run').mockResolvedValue({ ok: true, dryRun: true, preview: { linked: true } })
    asRole(role)

    const res = await call(door, '?dry_run=true', LINK_WITH_REFUND)

    expect(res.status).toBe(200)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]![1]).toEqual(expect.objectContaining(LINK_WITH_REFUND))
  })
})

describe('archived documents mailed with an invoice', () => {
  const send: Door = {
    operation: 'invoices.send',
    handler: sendInvoice as Handler,
    method: 'POST',
    url: `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${ID}/send`,
    params: { companyId: COMPANY_ID, id: ID },
  }

  it.each([
    ['the commit', ''],
    ['the dry run', '?dry_run=true'],
  ])('refuses an invoicer key the attachments: %s, before anything is read', async (_door, query) => {
    const { calls } = asRole('invoicer')

    const res = await call(send, query, { attachment_document_ids: [OTHER_ID] })

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.code).toBe(INVOICER_ROUTE_REFUSAL.code)
    expect(calls.filter((c) => !WRAPPER_TABLES.includes(c.table))).toEqual([])
  })

  it('leaves the invoicer a send without attachments, and the attachments to the other roles', async () => {
    for (const [role, ids] of [
      ['invoicer', []],
      ['owner', [OTHER_ID]],
      ['member', [OTHER_ID]],
    ] as const) {
      asRole(role)
      const res = await call(send, '?dry_run=true', { attachment_document_ids: ids })
      const body = res.status === 200 ? {} : await res.json()
      expect(body.error?.details?.code, role).not.toBe(INVOICER_ROUTE_REFUSAL.code)
    }
  })
})

describe("the v1 endpoints the role's scopes reach", () => {
  const reachable = listEndpoints().filter(
    (endpoint) => endpoint.scope !== null && (INVOICER_API_SCOPES as readonly string[]).includes(endpoint.scope),
  )

  it('refuses only operations an invoicer key could otherwise call', () => {
    for (const operation of [...Object.keys(INVOICER_API_OPERATION_ROUTES), ...Object.keys(INVOICER_API_INPUT_ROUTES)]) {
      expect(reachable.some((endpoint) => endpoint.operation === operation), operation).toBe(true)
    }
  })

  // The guard: an endpoint joins the role's reach on the API only by an
  // edit of this list (or of INVOICER_API_OPERATION_ROUTES to refuse it),
  // as a route joins INVOICER_ROUTES only by an edit of its test.
  it('leaves exactly these to the role, each what its dashboard routes do', () => {
    const left = reachable
      .map((endpoint) => endpoint.operation)
      .filter((operation) => !Object.hasOwn(INVOICER_API_OPERATION_ROUTES, operation))
      .sort()
    expect(left).toEqual(
      [
        // Customers, articles, invoices from draft to sent, credit notes
        // (POST /api/invoices with credited_invoice_id) and quotes. Inputs
        // refused in the handler: mark-sent's paid_at_issue
        // (roleMayIssueInvoicePaid), create's is_self_billed and
        // link-credit-note's journal_entry_id (INVOICER_API_INPUT_ROUTES).
        // byra-invoicing.create-invoices asks for more than the role by itself:
        // an owner or admin of the byrå team who keeps the company's books
        // (lib/byra/time/invoicing/load.ts invoicingScope).
        'articles.bulk-create',
        'articles.bulk-update',
        'articles.create',
        'articles.get',
        'articles.list',
        'articles.update',
        'byra-invoicing.create-invoices',
        'customers.bulk-create',
        'customers.create',
        'customers.delete',
        'customers.get',
        'customers.list',
        'customers.update',
        'invoice-designs.list',
        'invoices.bulk-create',
        'invoices.create',
        'invoices.credit',
        'invoices.delete',
        'invoices.get',
        'invoices.link-credit-note',
        'invoices.list',
        'invoices.mark-sent',
        'invoices.pdf',
        'invoices.quote-status',
        'invoices.send',
        'invoices.update',
      ].sort(),
    )
  })
})
