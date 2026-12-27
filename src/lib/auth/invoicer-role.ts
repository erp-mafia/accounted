/**
 * The invoicing-only company role: `invoicer`, shown as "Fakturering".
 *
 * Someone who makes quotes and invoices but must not see payroll, the ledger
 * or the bank (crm#1014, accounted#39). Hiding payroll from a member cannot
 * hold: a salary voucher is an ordinary verifikat and the bank feed shows each
 * net salary. So the role starts from nothing and is given back only what
 * invoicing needs.
 *
 * The enforcement, layer by layer:
 *   - Database (20261027130000_invoicer_company_role): the shared membership
 *     checks leave the role out, so its own session reads nothing but the
 *     invoicing tables and writes nothing at all.
 *   - Web routes (withRouteContext): a route outside INVOICER_ROUTES is
 *     refused with 403. A `scoped` route runs its handler with a
 *     company-scoped service client (lib/auth/company-scoped-client.ts): the
 *     writes, sending and the voucher it books. A `session` route keeps the
 *     user's own session, so RLS decides what it returns. These routes rely
 *     on these code checks, not on the database. A database check that names
 *     the person a scoped route acts for must admit the role as well: the
 *     delivery a send or mark-sent records does
 *     (authorize_invoice_delivery_service_actor,
 *     20261203161700_invoicer_records_invoice_deliveries).
 *   - Pages (dashboard layout): a page outside INVOICER_PAGES redirects to
 *     INVOICER_HOME, and the menu shows only those pages. Next renders a page
 *     in parallel with its layout, and a client navigation does not render
 *     the layout at all, so a page whose own server reads go through the
 *     user's session also redirects first (redirectInvoicerOffPage in the
 *     dashboard's request-context.ts).
 *   - API keys and MCP: only INVOICER_API_SCOPES (with-api-v1 company gate,
 *     MCP company routing, the portfolio scope). Inside those scopes a door
 *     that does what a route outside INVOICER_ROUTES does is refused too:
 *     the v1 operations of INVOICER_API_OPERATION_ROUTES, the inputs of
 *     INVOICER_API_INPUT_ROUTES, the MCP tools that run on the call and the
 *     staging tools of INVOICER_MCP_PREVIEW_ROUTES (roleAllowsMcpTool).
 *
 * Pure data and matchers, no server imports: the menu bundles it.
 * __tests__/invoicer-role.test.ts pins every list, so a route or page joins
 * only through a reviewed edit of that test.
 */
import type { ApiKeyScope } from '@/lib/auth/scope-catalog'
import type { CompanyRole } from '@/types'

export const INVOICER_ROLE = 'invoicer' satisfies CompanyRole

export function isInvoicerRole(role: string | null | undefined): boolean {
  return role === INVOICER_ROLE
}

/**
 * Roles that keep the books: they may write anywhere the company is open to
 * writes. Viewer reads everything and writes nothing; invoicer reaches only
 * the invoicing area. Use it wherever a list of people who may act on the
 * books is built; who may attest is isAttestRole.
 */
export function isBookkeepingWriterRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member'
}

/**
 * Roles whose attest of a supplier invoice counts where the company's attest
 * policy names them: those who keep the books, and viewer, who can say yes or
 * no to paying an invoice and change nothing else (a byrå's client who only
 * reads the books, crm#1569). An invoice no policy governs is still attested
 * only by isBookkeepingWriterRole, the one click it was before the policy;
 * invoicer never attests. The database's supplier_invoice_attest_ruling
 * holds the same roles.
 */
export function isAttestRole(role: string | null | undefined): boolean {
  return isBookkeepingWriterRole(role) || role === 'viewer'
}

/** The API key and MCP scopes an invoicer membership may use: customers, invoices (quotes and orders included) and articles. */
export const INVOICER_API_SCOPES: readonly ApiKeyScope[] = [
  'customers:read',
  'customers:write',
  'invoices:read',
  'invoices:draft',
  'invoices:write',
  'articles:read',
  'articles:write',
]

/**
 * May a membership with this role use a door that requires `scope`?
 * Every role but invoicer may (the key's own scopes still apply). An
 * invoicer may only use the INVOICER_API_SCOPES; a door with no scope or
 * one that only needs any valid key ('authenticated') is refused, since
 * neither says it stays inside the invoicing area.
 */
export function roleAllowsScope(
  role: string | null | undefined,
  scope: ApiKeyScope | 'authenticated' | undefined,
): boolean {
  if (!isInvoicerRole(role)) return true
  return scope !== undefined && scope !== 'authenticated' && INVOICER_API_SCOPES.includes(scope)
}

/**
 * May a membership with this role issue an invoice already paid, mark-sent's
 * paid_at_issue (the kontantfaktura, crm#1281)? Issuing it paid also
 * registers the payment, which the invoicing role may not do, so the
 * dashboard and v1 mark-sent both ask this, and a refusal answers 403 with
 * INVOICER_PAID_AT_ISSUE_REFUSAL. Every other role may (the door's own checks
 * still apply). One staged over MCP is issued by whoever approves it, and
 * approving is outside the role: INVOICER_ROUTES holds no approval route and
 * INVOICER_API_SCOPES no pending_operations scope.
 */
export function roleMayIssueInvoicePaid(role: string | null | undefined): boolean {
  return !isInvoicerRole(role)
}

/** What a door answers when roleMayIssueInvoicePaid says no. */
export const INVOICER_PAID_AT_ISSUE_REFUSAL = {
  code: 'INVOICER_PAID_AT_ISSUE_NOT_ALLOWED',
  messageSv: 'Rollen Fakturering kan inte registrera en faktura som betald.',
  messageEn: 'The Invoicing role cannot register an invoice as paid.',
} as const

/** How an invoicer reaches an allowed web route. */
export type InvoicerRouteAccess = 'scoped' | 'session'

/**
 * Every dashboard API route an invoicer may call, as `METHOD /api/path`
 * with `[id]` for a uuid path segment.
 *
 * `scoped`: the handler gets a company-scoped service client, because the
 * route writes (the role writes nothing through its own session) or books
 * the invoice's voucher through the engine when sending.
 * `session`: a read; the handler keeps the user's session and RLS returns
 * only the invoicing tables.
 */
export const INVOICER_ROUTES: Readonly<Record<string, InvoicerRouteAccess>> = {
  'GET /api/invoices': 'session',
  'POST /api/invoices': 'scoped',
  'PATCH /api/invoices/[id]': 'scoped',
  'DELETE /api/invoices/[id]': 'scoped',
  'POST /api/invoices/[id]/send': 'scoped',
  // How the list's Bokför och skicka would send the ticked drafts: a read.
  'GET /api/invoices/send-plan': 'session',
  // Numbers a draft the role saved: what POST /api/invoices does when it
  // creates the invoice numbered. Books nothing.
  'POST /api/invoices/[id]/finalize': 'scoped',
  // Issues without sending: books what send books, never more. The route
  // refuses the role paid_at_issue, which would also register a payment.
  'POST /api/invoices/[id]/mark-sent': 'scoped',
  // The delivery history (masked recipients). The definer reader admits any
  // member of the company by its own session.
  'GET /api/invoices/[id]/deliveries': 'session',
  // The archived PDF of a delivery of this invoice, and nothing else in the
  // document archive (/api/documents stays closed).
  'GET /api/invoices/[id]/archived-pdf': 'scoped',
  'POST /api/invoices/[id]/convert': 'scoped',
  'POST /api/invoices/[id]/convert-to-order': 'scoped',
  'POST /api/invoices/[id]/quote-status': 'scoped',
  'GET /api/invoices/[id]/pdf': 'scoped',
  'POST /api/invoices/preview-pdf': 'scoped',
  'POST /api/invoices/preview-email': 'scoped',
  // The send dialog's subject and message of a saved document.
  'GET /api/invoices/[id]/preview-email': 'scoped',
  'GET /api/invoices/next-number': 'scoped',
  'GET /api/customers': 'session',
  'POST /api/customers': 'scoped',
  'GET /api/customers/[id]': 'session',
  'PATCH /api/customers/[id]': 'scoped',
  'DELETE /api/customers/[id]': 'scoped',
  // Arkivera and Återställ on the customer card, as the role edits and deletes it.
  'POST /api/customers/[id]/archive': 'scoped',
  'DELETE /api/customers/[id]/archive': 'scoped',
  'GET /api/articles': 'session',
  'POST /api/articles': 'scoped',
  'GET /api/articles/[id]': 'session',
  'PATCH /api/articles/[id]': 'scoped',
  'DELETE /api/articles/[id]': 'scoped',
  'GET /api/sales-orders': 'session',
  'POST /api/sales-orders': 'scoped',
  'GET /api/sales-orders/[id]': 'session',
  'PATCH /api/sales-orders/[id]': 'scoped',
  'DELETE /api/sales-orders/[id]': 'scoped',
  'POST /api/sales-orders/[id]/transition': 'scoped',
  'POST /api/sales-orders/[id]/create-invoice': 'scoped',
  'GET /api/settings': 'session',
  'POST /api/vat/validate': 'session',
  // The VAT numbers from other countries an invoice can be made under.
  'GET /api/vat/registrations': 'session',
  // The looks an invoice can print in.
  'GET /api/invoice-designs': 'session',
  'POST /api/customers/peppol-lookup': 'session',
  'GET /api/currency/rate': 'session',
}

/**
 * What a door answers an invoicer outside the role's routes: the dashboard
 * (withRouteContext), the extension dispatcher and the v1 gate alike.
 */
export const INVOICER_ROUTE_REFUSAL = {
  code: 'INVOICER_ROUTE_NOT_ALLOWED',
  messageSv: 'Rollen Fakturering når bara kunder, fakturor, offerter, order och artiklar.',
  messageEn: 'The Invoicing role reaches only customers, invoices, quotes, orders and articles.',
} as const

/** A uuid for a bracketed segment, so a route is matched as a request to it is. */
const ANY_UUID = '00000000-0000-4000-8000-000000000000'

/**
 * May a membership with this role do what this dashboard route does? Every
 * role but invoicer may (the route's own checks still apply); an invoicer
 * only where INVOICER_ROUTES holds the route, as withRouteContext decides
 * it. A route is `METHOD /api/path` with each uuid segment bracketed, as the
 * route files name them.
 */
export function roleReachesRoute(role: string | null | undefined, route: string): boolean {
  if (!isInvoicerRole(role)) return true
  const [method, path] = route.split(' ')
  return invoicerRouteAccess(method, path.replace(/\[\w+\]/g, ANY_UUID)) !== null
}

/**
 * v1 operations inside INVOICER_API_SCOPES that do what a dashboard route
 * does, each with that route. INVOICER_ROUTES holds none of them, so the
 * role does none of this in the app. A generated MCP tool is its
 * operation's: refused where it runs on the call (a read), staged otherwise.
 */
export const INVOICER_API_OPERATION_ROUTES: Readonly<Record<string, string>> = {
  // Debit the bank, credit 1510 (or the sale itself, kontantmetoden).
  'invoices.mark-paid': 'POST /api/invoices/[id]/mark-paid',
  // The deferred Bokför step of an invoice sent without its verifikat.
  'invoices.book': 'POST /api/invoices/[id]/book',
  'invoices.bulk-book': 'POST /api/invoices/bulk-book',
  // The document archive around the invoice.
  'invoices.underlag.list': 'GET /api/invoices/[id]/underlag',
  'invoices.underlag.attach': 'POST /api/invoices/[id]/underlag',
  'invoices.underlag.detach': 'DELETE /api/invoices/[id]/underlag/[documentId]',
  // The files emailed with a draft invoice (the invoice page's attachments).
  'invoices.attachments.list': 'GET /api/invoices/[id]/attachments',
  'invoices.attachments.attach': 'POST /api/invoices/[id]/attachments',
  'invoices.attachments.detach': 'DELETE /api/invoices/[id]/attachments/[documentId]',
  // Makulerar a quote or a proforma invoice.
  'invoices.cancel': 'POST /api/invoices/[id]/cancel',
  // Peppol: the invoice's readiness, its deliveries and sending it there.
  'invoices.peppol-readiness': 'GET /api/invoices/[id]/peppol',
  'invoices.peppol-deliveries': 'GET /api/invoices/[id]/peppol/deliveries',
  'invoices.send-peppol': 'POST /api/invoices/[id]/peppol/send',
  // Kivra and Billo: sending the invoice to the customer's digital mailbox.
  'invoices.send-digital-mailbox': 'POST /api/invoices/[id]/digital-mailbox/send',
  'invoices.late-payment-interest.get': 'GET /api/invoices/late-payment-interest',
  'recurring-invoice-schedules.list': 'GET /api/invoices/recurring',
  'recurring-invoice-schedules.create': 'POST /api/invoices/recurring',
  'recurring-invoice-schedules.update': 'PATCH /api/invoices/recurring/[id]',
  'customers.merge': 'POST /api/customers/merge',
  'customers.merge.undo': 'POST /api/customers/merge/undo',
  // Inkasso: the cases, their actions and what the agency took in.
  'collections.candidates.list': 'GET /api/collections/candidates',
  'collections.cases.get': 'GET /api/invoices/[id]/collection',
  'collections.cases.open': 'POST /api/invoices/[id]/collection',
  'collections.cases.action': 'POST /api/invoices/[id]/collection/actions',
  'collections.settlements.list': 'GET /api/collections/settlements',
  'collections.payments.book': 'POST /api/collections/payments/[id]/book',
  // Settles the invoice against a supplier invoice of the same party.
  'invoices.setoff.book': 'POST /api/parties/[id]/setoffs',
  // Emails a paid invoice as its betalningsbekräftelse.
  'invoices.send-payment-confirmation': 'POST /api/invoices/[id]/send-payment-confirmation',
  // A draft invoice from a webshop order, which takes the order off the day booking.
  'webshop-orders.create-invoice': 'POST /api/webshop-orders/[id]/create-invoice',
}

/**
 * May a membership with this role use this v1 operation? The scope gate
 * (roleAllowsScope) runs first; inside the role's scopes an operation of
 * INVOICER_API_OPERATION_ROUTES is the role's only where it reaches the
 * operation's dashboard route (roleReachesRoute), so the dashboard list
 * stays the one definition of what the role may do. withApiV1 refuses the
 * rest before the handler runs (commit, dry run and staging alike), with
 * INVOICER_ROUTE_REFUSAL. Over MCP the same writes only stage, and
 * approving is outside the role.
 */
export function roleAllowsApiOperation(role: string | null | undefined, operation: string): boolean {
  if (!Object.hasOwn(INVOICER_API_OPERATION_ROUTES, operation)) return true
  return roleReachesRoute(role, INVOICER_API_OPERATION_ROUTES[operation])
}

/**
 * Inputs of v1 operations the role keeps that do what a dashboard route the
 * role does not reach does: the operation stays the role's, a call carrying
 * the input (set, not null or false) is that route's.
 */
export const INVOICER_API_INPUT_ROUTES: Readonly<Record<string, { input: string; route: string }>> = {
  // A received självfaktura, booked at once.
  'invoices.create': { input: 'is_self_billed', route: 'POST /api/invoices/self-billed' },
  // An existing verifikat as the credit note's refund: the payment row
  // link-to-voucher records for an invoice.
  'invoices.link-credit-note': { input: 'journal_entry_id', route: 'POST /api/invoices/[id]/link-to-voucher' },
  // Archived documents linked to the invoice and mailed with it.
  'invoices.send': { input: 'attachment_document_ids', route: 'POST /api/invoices/[id]/attachments' },
}

/**
 * May a membership with this role make this call with these inputs
 * (INVOICER_API_INPUT_ROUTES)? An input counts once it is set: not missing,
 * null, false or an empty list.
 */
export function roleAllowsApiInput(
  role: string | null | undefined,
  operation: string,
  input: Readonly<Record<string, unknown>>,
): boolean {
  if (!Object.hasOwn(INVOICER_API_INPUT_ROUTES, operation)) return true
  const { input: field, route } = INVOICER_API_INPUT_ROUTES[operation]
  const value = input[field]
  if (value === undefined || value === null || value === false) return true
  if (Array.isArray(value) && value.length === 0) return true
  return roleReachesRoute(role, route)
}

/**
 * Hand-written MCP tools inside INVOICER_API_SCOPES that run on the call
 * and do what a dashboard route does, each with that route. A generated
 * tool is its operation's (INVOICER_API_OPERATION_ROUTES).
 */
export const INVOICER_MCP_TOOL_ROUTES: Readonly<Record<string, string>> = {
  // The party behind a customer or supplier, with what the ledger has seen.
  gnubok_get_party: 'GET /api/parties/[id]',
  // Posted verifikat that could be the invoice's payment.
  gnubok_find_voucher_candidates_for_invoice: 'GET /api/invoices/[id]/voucher-candidates',
  // ROT/RUT begäran om utbetalning and Skatteverket's beslut.
  gnubok_list_rot_rut_payout_requests: 'GET /api/rot-rut/payout-requests',
  gnubok_generate_rot_rut_file: 'POST /api/rot-rut/payout-file',
  gnubok_import_rot_rut_beslut: 'POST /api/rot-rut/beslut/import',
}

/**
 * Staging MCP tools whose dry run reads, on the call, what the role reads
 * nowhere, and shows it in the preview or the title: a verifikat's date and
 * text (a voucher link), an archived file's name (underlag). Each with the
 * dashboard route that does what it stages.
 */
export const INVOICER_MCP_PREVIEW_ROUTES: Readonly<Record<string, string>> = {
  gnubok_link_invoice_to_voucher: 'POST /api/invoices/[id]/link-to-voucher',
  gnubok_register_booked_invoice: 'POST /api/invoices/[id]/registration-voucher',
  gnubok_attach_invoice_underlag: INVOICER_API_OPERATION_ROUTES['invoices.underlag.attach'],
  gnubok_detach_invoice_underlag: INVOICER_API_OPERATION_ROUTES['invoices.underlag.detach'],
}

/**
 * May a membership with this role call this MCP tool? A tool that stages
 * may: what it stages is approved by someone the invoicing role is not (no
 * approval route, no pending_operations scope). One that runs on the call
 * is the role's only where it reaches the tool's dashboard route: its
 * operation's (roleAllowsApiOperation) or its own (INVOICER_MCP_TOOL_ROUTES).
 * So is a staging tool whose preview shows what the role reads nowhere
 * (INVOICER_MCP_PREVIEW_ROUTES), since the preview is read on the call.
 */
export function roleAllowsMcpTool(
  role: string | null | undefined,
  tool: { name: string; operation?: string; stages: boolean },
): boolean {
  if (Object.hasOwn(INVOICER_MCP_PREVIEW_ROUTES, tool.name)) return roleReachesRoute(role, INVOICER_MCP_PREVIEW_ROUTES[tool.name])
  if (tool.stages) return true
  if (tool.operation !== undefined && !roleAllowsApiOperation(role, tool.operation)) return false
  if (!Object.hasOwn(INVOICER_MCP_TOOL_ROUTES, tool.name)) return true
  return roleReachesRoute(role, INVOICER_MCP_TOOL_ROUTES[tool.name])
}

/**
 * May a membership with this role read the MCP data resources
 * (Accounted://recent-activity, ledger/context, attention, arkiv/*, the
 * company context, ...)? They read the books, the bank, the archive and the
 * company's state, which no route of INVOICER_ROUTES serves, so an invoicer
 * reads none of them.
 */
export function roleReadsMcpResources(role: string | null | undefined): boolean {
  return !isInvoicerRole(role)
}

/** Where an invoicer lands, and where a page outside INVOICER_PAGES sends them. */
export const INVOICER_HOME = '/invoices'

/** Every dashboard page an invoicer may open, `[id]` for a uuid path segment. */
export const INVOICER_PAGES: readonly string[] = [
  '/invoices',
  '/invoices/new',
  '/invoices/[id]',
  '/invoices/[id]/edit',
  '/quotes',
  '/customers',
  '/customers/[id]',
  '/articles',
  '/articles/[id]',
  '/sales-orders',
  '/sales-orders/new',
  '/sales-orders/[id]',
  '/sales-orders/[id]/edit',
  '/settings/account',
]

const UUID_SEGMENT = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split('[id]')
    .map((part) => part.replace(/[.*+?^${}()|\\]/g, '\\$&'))
    .join(UUID_SEGMENT)
  return new RegExp(`^${escaped}/?$`)
}

const ROUTE_MATCHERS = Object.entries(INVOICER_ROUTES).map(([key, access]) => {
  const [method, path] = key.split(' ')
  return { method, regexp: patternToRegExp(path), access }
})

const PAGE_MATCHERS = INVOICER_PAGES.map(patternToRegExp)

/** How an invoicer may reach this request, or null when the route is outside the allowlist. */
export function invoicerRouteAccess(method: string, pathname: string): InvoicerRouteAccess | null {
  const upper = method.toUpperCase()
  const match = ROUTE_MATCHERS.find((m) => m.method === upper && m.regexp.test(pathname))
  return match ? match.access : null
}

/** May an invoicer open this dashboard page? */
export function isInvoicerPagePath(pathname: string): boolean {
  return PAGE_MATCHERS.some((regexp) => regexp.test(pathname))
}

/**
 * Where a dashboard render sends a member with this role in the active
 * company: INVOICER_HOME for an invoicer on a page outside INVOICER_PAGES,
 * otherwise null (the page renders). An empty or unknown path counts as
 * outside, so a lost pathname sends an invoicer home, never further in.
 */
export function invoicerPageRedirect(role: string | null | undefined, pathname: string): string | null {
  return isInvoicerRole(role) && !isInvoicerPagePath(pathname) ? INVOICER_HOME : null
}
