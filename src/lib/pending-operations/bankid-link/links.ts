/**
 * BankID links for staged proposals only a person may approve
 * (pending_operation_bankid_links, migration 20261208101500).
 *
 * An agent stages the proposal; the staging answer carries a link the agent's
 * own app can show to its customer, and the agent's list of pending proposals
 * carries one again whenever it reads the proposal (at least 72 hours valid,
 * the same link all day). Handing a link out writes nothing (./token.ts): its
 * row is made the first time the person opens it. The person opens
 * /godkann/<token> without an Accounted login and approves or rejects the
 * proposal with BankID (./decide.ts). Two proposal types are served, both
 * web-only for every machine door (WEB_ONLY_APPROVAL_TYPES): a supplier's new
 * bank details (confirm_supplier_payee), and draft bank payments to an
 * account nobody confirmed (approve_payment_orders_new_payee), so a partner's
 * app no longer has to send its customer into Accounted for those steps.
 *
 * Every read and write here is the service role's: no browser session reaches
 * the table.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { credentialUnread } from '@/lib/auth/credential-unread'
import { getBaseUrlForCompany } from '@/lib/email/brand-sender'
import { bankIdLinkExpiry, bankIdLinkToken, bankIdLinkUrl, readBankIdLinkToken } from './token'

/**
 * The proposal types a person may decide through a BankID link, each with
 * the tool that stages it: a key is handed the links of the proposals it may
 * stage (the MCP list of pending proposals checks the tool's scope).
 */
const BANKID_LINK_OPERATION_TYPES: ReadonlyMap<string, string> = new Map([
  ['confirm_supplier_payee', 'gnubok_confirm_supplier_payee'],
  ['approve_payment_orders_new_payee', 'gnubok_request_payment_approval'],
])

export function servesBankIdLink(operationType: string | null | undefined): boolean {
  return typeof operationType === 'string' && BANKID_LINK_OPERATION_TYPES.has(operationType)
}

/** The tool that stages a proposal type a BankID link serves; null for every other type. */
export function bankIdLinkStagingTool(operationType: string | null | undefined): string | null {
  return typeof operationType === 'string' ? (BANKID_LINK_OPERATION_TYPES.get(operationType) ?? null) : null
}

export type BankIdLinkDecision = 'approve' | 'reject'

export interface BankIdLinkRow {
  id: string
  company_id: string
  pending_operation_id: string
  expires_at: string
  created_at: string
  bankid_session_id: string | null
  bankid_session_started_at: string | null
  bankid_decision: BankIdLinkDecision | null
  last_error_code: string | null
  decided_at: string | null
  decision: BankIdLinkDecision | null
  decided_by: string | null
  outcome: 'committed' | 'rejected' | 'refused' | null
  outcome_code: string | null
}

export const BANKID_LINK_COLUMNS =
  'id, company_id, pending_operation_id, expires_at, created_at, bankid_session_id, bankid_session_started_at, bankid_decision, last_error_code, decided_at, decision, decided_by, outcome, outcome_code'

export function bankIdLinkExpired(link: Pick<BankIdLinkRow, 'expires_at'>, now: number = Date.now()): boolean {
  return new Date(link.expires_at).getTime() <= now
}

/** The link the agent hands the person: where it is and until when it works. */
export interface BankIdApprovalLink {
  url: string
  expires_at: string
}

/** The link to this proposal handed out today (./token.ts bankIdLinkExpiry). Writes nothing. */
function mintedLink(baseUrl: string, operationId: string, now: number): BankIdApprovalLink {
  const expiresAt = bankIdLinkExpiry(now)
  return { url: bankIdLinkUrl(baseUrl, bankIdLinkToken({ pending_operation_id: operationId, expires_at: expiresAt })), expires_at: expiresAt }
}

/**
 * The staging answer's link, for a caller who may hold it
 * (../readable-proposal.ts mayHoldItsLink). Null for a type no link serves or
 * a proposal that is no longer pending. Reads only.
 */
export async function ensureBankIdLink(
  service: SupabaseClient,
  input: { companyId: string; operationId: string; operationType: string; now?: number },
): Promise<BankIdApprovalLink | null> {
  if (!servesBankIdLink(input.operationType)) return null
  const { data: operation, error } = await service
    .from('pending_operations')
    .select('status')
    .eq('id', input.operationId)
    .eq('company_id', input.companyId)
    .maybeSingle()
  if (error) throw error
  if ((operation as { status?: string } | null)?.status !== 'pending') return null
  return mintedLink(await getBaseUrlForCompany(input.companyId), input.operationId, input.now ?? Date.now())
}

/**
 * The links of the proposals an agent lists, by proposal id: one for each
 * still pending of a type a link serves, so a partner's app can show it
 * whenever it reads the proposal. Writes nothing. A link decides nothing
 * without the BankID of someone who may approve. Its page shows what that
 * person confirms, each account in full, to whoever opens it: the caller asks
 * for no link to a payment to an employee for a key that may not read who is
 * paid (../readable-proposal.ts mayHoldItsLink). The payment signing link
 * (/betala) goes by the same rule.
 */
export async function bankIdApprovalLinks(
  operations: ReadonlyArray<{ id?: unknown; company_id?: unknown; operation_type?: unknown; status?: unknown }>,
  now: number = Date.now(),
): Promise<Map<string, BankIdApprovalLink>> {
  const links = new Map<string, BankIdApprovalLink>()
  const baseUrls = new Map<string, string>()
  for (const op of operations) {
    if (typeof op.id !== 'string' || typeof op.company_id !== 'string') continue
    if (op.status !== 'pending' || !servesBankIdLink(op.operation_type as string)) continue
    let baseUrl = baseUrls.get(op.company_id)
    if (baseUrl === undefined) {
      baseUrl = await getBaseUrlForCompany(op.company_id)
      baseUrls.set(op.company_id, baseUrl)
    }
    links.set(op.id, mintedLink(baseUrl, op.id, now))
  }
  return links
}

export type ResolveBankIdLinkResult =
  | { ok: true; link: BankIdLinkRow }
  | { ok: false; reason: 'invalid_format' | 'not_found' | 'mismatch' | 'expired' | 'company_archived' }

/** Postgres: a unique or a check constraint refused the row. */
const UNIQUE_VIOLATION = '23505'
const CHECK_VIOLATION = '23514'

/**
 * The link a clear token names: its shape, the HMAC (constant time), the
 * expiry, a proposal of a type a link serves and a live company; then the
 * link's row, made the first time the token is opened (one per token: the
 * proposal and the expiry are unique together). Every failure reads alike to
 * the caller (a uniform 404); the reason is for the log. Never log the token.
 */
export async function resolveBankIdLink(service: SupabaseClient, token: string, now: number = Date.now()): Promise<ResolveBankIdLinkResult> {
  const read = readBankIdLinkToken(token)
  if (!read.ok) return { ok: false, reason: read.reason }
  if (new Date(read.expiresAt).getTime() <= now) return { ok: false, reason: 'expired' }
  const { data: operation, error: operationError } = await service
    .from('pending_operations')
    .select('company_id, operation_type')
    .eq('id', read.operationId)
    .maybeSingle()
  if (operationError) throw credentialUnread('The BankID approval link', operationError)
  const op = operation as { company_id: string; operation_type: string } | null
  if (!op || !servesBankIdLink(op.operation_type)) return { ok: false, reason: 'not_found' }
  const { data: company, error: companyError } = await service.from('companies').select('archived_at').eq('id', op.company_id).maybeSingle()
  if (companyError) throw credentialUnread('The BankID approval link', companyError)
  if (!company || (company as { archived_at: string | null }).archived_at) return { ok: false, reason: 'company_archived' }

  const existing = await linkRowOf(service, read.operationId, read.expiresAt)
  if (existing) return { ok: true, link: existing }
  const { data: created, error: insertError } = await service
    .from('pending_operation_bankid_links')
    .insert({ company_id: op.company_id, pending_operation_id: read.operationId, expires_at: read.expiresAt })
    .select(BANKID_LINK_COLUMNS)
    .single()
  if (!insertError) return { ok: true, link: created as BankIdLinkRow }
  // Opened twice at once: the other request made the row.
  if (insertError.code === UNIQUE_VIOLATION) {
    const raced = await linkRowOf(service, read.operationId, read.expiresAt)
    if (raced) return { ok: true, link: raced }
  }
  // The expiry passed between the check above and the database's clock.
  if (insertError.code === CHECK_VIOLATION) return { ok: false, reason: 'expired' }
  throw insertError
}

async function linkRowOf(service: SupabaseClient, operationId: string, expiresAt: string): Promise<BankIdLinkRow | null> {
  const { data, error } = await service
    .from('pending_operation_bankid_links')
    .select(BANKID_LINK_COLUMNS)
    .eq('pending_operation_id', operationId)
    .eq('expires_at', expiresAt)
    .maybeSingle()
  if (error) throw credentialUnread('The BankID approval link', error)
  return (data as BankIdLinkRow | null) ?? null
}
