/**
 * The payment signing link ("Be någon annan signera"): the person who
 * prepared and approved bank payments, a byrå member, an admin or an agent
 * whose request a person approved, sends the company's firmatecknare a
 * signed, expiring link. The firmatecknare opens /betala/<token> without an
 * Accounted login, sees the basket and signs it with BankID.
 *
 * The posture of the signatory link for a bank consent
 * (lib/bank-feed/invites.ts, /koppla/<token>), reused rather than invented
 * again: the token IS the authentication on the public surface, so it is a
 * credential (32 random bytes, sha256-hashed at rest, the clear token only in
 * the URL and the mail), valid PAYMENT_SIGNING_LINK_TTL_HOURS, consumed when
 * the signing finalises. The token routes read the row with the service role
 * and run the SAME signing functions as the session routes
 * (lib/payments/orders/signing.ts), acting as the person who sent the link
 * for the company of the link; the personnummer the firmatecknare types goes
 * to the bank, is never stored, and the sender's own number on file never
 * names the signer's BankID (lookupOnFile false).
 *
 * A link covers exactly the orders it names, all approved, from one account
 * and in one currency when it was made. If any of them leaves 'approved' by
 * another way (cancelled, signed elsewhere, un-approved) the page says so and
 * nothing is signed: the claim under lock in claim_payment_orders_for_signing
 * is the last word, linkState() the page's first.
 *
 * A link may instead ask for the second signature: the orders of one signing
 * the bank holds for another signatory, at a bank that takes that signature
 * through the API (second-signature.ts). The link names that signing from the
 * start, and the page signs it with startSecondSignature (signing.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { readsPayroll } from '@/lib/auth/scope-catalog'
import { describeInvite, generateInviteToken, hashInviteToken, isValidInviteTokenFormat } from '@/lib/bank-feed/invites'
import { credentialUnread } from '@/lib/auth/credential-unread'
import { getCompanyRole } from '@/lib/auth/require-write'
import { getBaseUrlForCompany } from '@/lib/email/brand-sender'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { sendPaymentSigningRequestMail } from '@/lib/email/send-payment-signing-request'
import { createLogger } from '@/lib/logger'
import { sumOre } from '@/lib/money'
import { COMPANY_ADMIN_ROLES } from '@/lib/operations/access'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { maskPayeeAccount } from '@/lib/payments/account-mask'
import { ordersTooFarAhead } from '@/lib/payments/bank-days'
import { needsPlusgiroAccount } from '@/lib/payments/nordea-giro'
import { formatPayeeLabel } from '@/lib/payments/supplier-payee'
import { maskIdentifiersInText } from '@/lib/security/identifiers-in-text'
import { createServiceClient } from '@/lib/supabase/server'
import { passedBankIdLimit } from './bankid-limit'
import type { DebtorSnapshot } from './debtor'
import { paymentsLookingPaid, type PaidSign, type ShownPaidSign } from './looks-paid'
import { plusgiroAccountRequired } from './payment-accounts'
import { masksPayeeAccount } from './person-approval'
import type { SkattekontoPaymentWarning } from './prepare-skattekonto'
import { OPEN_SKATTEKONTO_ORDER_STATUSES, skattekontoOrdersDuplicates } from './skattekonto-day'
import { FINAL_PAYMENT_ORDER_STATUSES, isBankConfirming, type PaymentOrderStatus } from './status'
import { openPaymentsDoor } from './switched-on'
import { secondSignatureHere, secondSignatureOpen, secondSignatureViaApi } from './second-signature'
import type { PaymentOrderBatchRow, PaymentOrderRow } from './types'

export const PAYMENT_SIGNING_LINK_TTL_HOURS = 72

/**
 * Finalising the signing consumes the link, but the same sitting still reads
 * the basket and the last poll: those keep answering for this long after.
 */
export const CONSUMED_SIGNING_LINK_GRACE_MS = 60 * 60 * 1000

export const SIGNING_LINK_NOTE_MAX = 500

/** The page of a link: `/betala/<token>`; also where a signing on the bank's own page comes back. */
export function signingLinkPath(token: string): string {
  return `/betala/${encodeURIComponent(token)}`
}

export function signingLinkUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${signingLinkPath(token)}`
}

export function signingLinkExpiresAt(now: number = Date.now()): string {
  return new Date(now + PAYMENT_SIGNING_LINK_TTL_HOURS * 60 * 60 * 1000).toISOString()
}

export interface PaymentSigningLinkRow {
  id: string
  company_id: string
  created_by: string
  recipient_email: string | null
  note: string | null
  order_ids: string[]
  total_amount: number
  currency: string
  expires_at: string
  mail_sent_at: string | null
  batch_id: string | null
  consumed_at: string | null
  cancelled_at: string | null
  created_at: string
}

/** Named columns, never token_hash (the browser session has no grant for it either). */
const LINK_COLUMNS = 'id, company_id, created_by, recipient_email, note, order_ids, total_amount, currency, expires_at, mail_sent_at, batch_id, consumed_at, cancelled_at, created_at'

type LinkOrderRow = Pick<
  PaymentOrderRow,
  | 'id'
  | 'user_id'
  | 'status'
  | 'batch_id'
  | 'amount'
  | 'currency'
  | 'fx_total_amount'
  | 'cash_account_id'
  | 'requested_execution_date'
  | 'payee_type'
  | 'payee_bankgiro'
  | 'payee_plusgiro'
  | 'payee_clearing'
  | 'payee_account'
  | 'payee_iban'
  | 'payee_name'
  | 'payee_source'
  | 'reference_type'
  | 'reference'
  | 'outcome_unknown_at'
  | 'created_at'
  | 'purpose'
  | 'supplier_invoice_id'
  | 'salary_run_id'
  | 'employee_id'
> & { debtor_snapshot: Partial<DebtorSnapshot> | null }

const ORDER_COLUMNS =
  'id, user_id, status, batch_id, amount, currency, fx_total_amount, cash_account_id, requested_execution_date, payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, payee_name, payee_source, reference_type, reference, outcome_unknown_at, created_at, purpose, supplier_invoice_id, salary_run_id, employee_id, debtor_snapshot'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

async function loadLinkOrders(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<LinkOrderRow[]> {
  const { data, error } = await supabase
    .from('payment_orders')
    .select(ORDER_COLUMNS)
    .eq('company_id', companyId)
    .in('id', [...ids])
    .order('created_at', { ascending: true })
  if (error) throw error
  return (data ?? []) as LinkOrderRow[]
}

/**
 * Who may send a link: an owner or an admin, or the person who prepared every
 * order in it. A viewer never; another member only for their own orders.
 */
async function senderRefusal(ctx: OperationContext, orders: readonly Pick<LinkOrderRow, 'user_id'>[]): Promise<Failure | null> {
  const role = await getCompanyRole(ctx.supabase, ctx.userId, { companyId: ctx.companyId })
  if (role.ok && (COMPANY_ADMIN_ROLES as readonly string[]).includes(role.role)) return null
  if (role.ok && role.role !== 'viewer' && orders.length > 0 && orders.every((o) => o.user_id === ctx.userId)) return null
  return {
    ok: false,
    code: 'FORBIDDEN',
    messageSv: 'Bara företagets ägare, en administratör eller den som förberedde betalningarna kan be någon annan signera dem.',
    details: { required_roles: [...COMPANY_ADMIN_ROLES], or: 'preparer_of_every_order' },
  }
}

/**
 * A link over a payment to an employee takes payroll:read: its page shows
 * whoever holds it the name, the account and the amount (readable-payee.ts),
 * and the caller chooses whom it is mailed to.
 */
function readerRefusal(ctx: OperationContext, orders: readonly Pick<LinkOrderRow, 'id' | 'payee_source'>[]): Failure | null {
  const toEmployees = orders.filter((o) => o.payee_source === 'employee').map((o) => o.id)
  if (toEmployees.length === 0 || readsPayroll(ctx.keyScopes)) return null
  return {
    ok: false,
    code: 'INSUFFICIENT_SCOPE',
    details: { required_scope: 'payroll:read', payment_order_ids: toEmployees },
    messageSv:
      'Länkens sida visar vilken anställd som får betalt, till vilket konto och hur mycket: nyckeln behöver payroll:read för de betalningarna (details.payment_order_ids). Gör länken utan dem, eller låt en person göra den i Accounted under Betalningar.',
    messageEn:
      'The page of the link shows which employee is paid, to which account and how much: the key needs payroll:read for those payments (details.payment_order_ids). Make the link without them, or let a person make it in Accounted, on Betalningar.',
  }
}

/** The open links of the company that cover any of these orders. */
async function openLinksCovering(supabase: SupabaseClient, companyId: string, ids: readonly string[], now: number): Promise<Array<{ id: string }>> {
  const { data, error } = await supabase
    .from('payment_signing_links')
    .select('id')
    .eq('company_id', companyId)
    .is('consumed_at', null)
    .is('cancelled_at', null)
    .gt('expires_at', new Date(now).toISOString())
    .overlaps('order_ids', [...ids])
  if (error) throw error
  return (data ?? []) as Array<{ id: string }>
}

export interface IssuePaymentSigningLinkInput {
  orderIds: string[]
  recipientEmail?: string | null
  note?: string | null
  now?: number
}

export interface IssuedPaymentSigningLink {
  signing_link_id: string
  url: string
  expires_at: string
  /** True when a recipient was given and the mail went out. */
  email_sent: boolean
  order_count: number
  total_amount: number
  currency: string
}

interface CheckedBasket {
  ids: string[]
  orders: LinkOrderRow[]
  total: number
  currency: string
  /** The signing whose second signature the link asks for; null for approved orders. */
  secondSignatureBatchId: string | null
}

/** The one signing the orders are in when it waits for another signatory, or null. The bank may not have answered about each of them yet. */
function secondSignatureBatchOf(orders: readonly LinkOrderRow[]): string | null {
  const batchId = orders[0]?.batch_id ?? null
  if (!batchId || !orders.some((o) => o.status === 'awaiting_second_signer')) return null
  return orders.every((o) => (o.status === 'awaiting_second_signer' || WAITING_AT_BANK.has(o.status)) && o.batch_id === batchId && !o.outcome_unknown_at) ? batchId : null
}

/**
 * Every rule a link is made under, shared by the mint and its dry run:
 * bank payments switched on, the orders the company's, the sender allowed,
 * every order approved (or all of one signing waiting for a second signatory
 * the bank takes through the API), payable from its account (nordea-giro.ts)
 * and from one account in one currency, no other open link over any of them.
 */
async function checkBasket(ctx: OperationContext, input: IssuePaymentSigningLinkInput): Promise<{ ok: true; basket: CheckedBasket } | Failure> {
  const ids = [...new Set(input.orderIds)]
  if (ids.length === 0) return { ok: false, code: 'PAYMENT_ORDERS_EMPTY_SELECTION' }
  if (ids.length > 100) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'payment_order_ids', max: 100 } }
  if ((input.note ?? '').trim().length > SIGNING_LINK_NOTE_MAX) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'note', max: SIGNING_LINK_NOTE_MAX } }
  const door = await openPaymentsDoor(ctx)
  if (!door.ok) return { ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: door.reason } }

  const orders = await loadLinkOrders(ctx.supabase, ctx.companyId, ids)
  if (orders.length !== ids.length) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }
  const refused = (await senderRefusal(ctx, orders)) ?? readerRefusal(ctx, orders)
  if (refused) return refused
  const secondSignatureBatchId = secondSignatureBatchOf(orders)
  if (secondSignatureBatchId) {
    const [inSigning, viaApi] = await Promise.all([
      ctx.supabase.from('payment_orders').select('id, status').eq('company_id', ctx.companyId).eq('batch_id', secondSignatureBatchId),
      secondSignatureViaApi(ctx.supabase, ctx.companyId, ids),
    ])
    if (inSigning.error) throw inSigning.error
    const signing = (inSigning.data ?? []) as Array<{ id: string; status: PaymentOrderStatus }>
    // A bank that takes the second signature in its online bank has nothing to sign on the page.
    const waiting = orders.filter((o) => o.status === 'awaiting_second_signer').map((o) => o.id)
    if (!secondSignatureHere(waiting, viaApi)) return { ok: false, code: 'PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK' }
    // The second signature signs the whole basket: the page shows every payment in it that waits.
    // One the bank has not answered about yet may wait too, so the link is made once it has.
    const unanswered = signing.filter((o) => WAITING_AT_BANK.has(o.status)).map((o) => o.id)
    if (unanswered.length > 0) {
      return {
        ok: false,
        code: 'PAYMENT_ORDERS_WRONG_STATUS',
        messageSv: 'Banken har inte svarat om alla betalningar i signeringen än. Den andra signaturen gäller alla, så försök igen om en stund, eller kontrasignera på Betalningar, där alla visas.',
        messageEn: 'The bank has not answered about every payment in the signing yet. The second signature covers them all, so try again in a while, or countersign on the Payments page, which shows them all.',
        details: { bank_confirming: unanswered },
      }
    }
    const missing = signing.filter((o) => o.status === 'awaiting_second_signer' && !ids.includes(o.id)).map((o) => o.id)
    if (missing.length > 0) return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { reason: 'second_signature_names_every_payment', missing } }
  } else {
    const notApproved = orders.filter((o) => o.status !== 'approved' || o.outcome_unknown_at)
    if (notApproved.length > 0) {
      return { ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { orders: notApproved.map((o) => ({ id: o.id, status: o.status })) } }
    }
    // The bank would refuse it when the person at the link signs.
    const wrongAccount = orders.filter((o) => needsPlusgiroAccount(o.payee_type, o.debtor_snapshot))
    if (wrongAccount.length > 0) return plusgiroAccountRequired(ctx.supabase, ctx.companyId, { payment_order_ids: wrongAccount.map((o) => o.id) }, true)
    const tooFarAhead = ordersTooFarAhead(orders, todayIsoStockholm(new Date(input.now ?? Date.now())))
    if (tooFarAhead) return tooFarAhead
  }
  if (new Set(orders.map((o) => o.cash_account_id)).size > 1) return { ok: false, code: 'PAYMENT_ORDERS_MIXED_ACCOUNTS' }
  if (new Set(orders.map((o) => o.currency)).size > 1) return { ok: false, code: 'PAYMENT_ORDERS_MIXED_CURRENCY' }
  const open = await openLinksCovering(ctx.supabase, ctx.companyId, ids, input.now ?? Date.now())
  if (open.length > 0) return { ok: false, code: 'PAYMENT_SIGNING_LINK_ALREADY_OPEN', details: { signing_link_ids: open.map((l) => l.id) } }
  return {
    ok: true,
    basket: { ids, orders, total: sumOre(orders.map((o) => Number(o.amount))), currency: orders[0]!.currency, secondSignatureBatchId },
  }
}

function normalizedEmail(value: string | null | undefined): string | null {
  return value?.trim().toLowerCase() || null
}

function normalizedNote(value: string | null | undefined): string | null {
  return value?.trim() || null
}

/**
 * Create a signing link for approved orders and, when a recipient is given,
 * mail it: the one path behind the session route, the v1 door and the
 * approval of an agent's request. The row is written by the service role
 * after the rules above; the URL base is the brand of the company.
 */
export async function issuePaymentSigningLink(ctx: OperationContext, input: IssuePaymentSigningLinkInput): Promise<OperationOutcome<IssuedPaymentSigningLink>> {
  const checked = await checkBasket(ctx, input)
  if (!checked.ok) return checked
  const { basket } = checked
  const service = createServiceClient()
  const { token, hash } = generateInviteToken()
  const expiresAt = signingLinkExpiresAt(input.now)
  const recipient = normalizedEmail(input.recipientEmail)
  const note = normalizedNote(input.note)
  const { data, error } = await service
    .from('payment_signing_links')
    .insert({
      company_id: ctx.companyId,
      created_by: ctx.userId,
      token_hash: hash,
      recipient_email: recipient,
      note,
      order_ids: basket.ids,
      total_amount: basket.total,
      currency: basket.currency,
      expires_at: expiresAt,
      // The signing whose second signature the link asks for; a link over approved orders records its own when it starts one.
      batch_id: basket.secondSignatureBatchId,
    })
    .select('id')
    .single()
  if (error || !data) return { ok: false, code: 'INTERNAL_ERROR', error: error ?? new Error('Signing link not stored') }
  const linkId = (data as { id: string }).id
  const url = signingLinkUrl(await getBaseUrlForCompany(ctx.companyId), token)

  let emailSent = false
  if (recipient) {
    const sender = await describeSender(service, { company_id: ctx.companyId, created_by: ctx.userId })
    const sent = await sendPaymentSigningRequestMail({
      companyId: ctx.companyId,
      companyName: sender.companyName,
      requester: sender.requester,
      orderCount: basket.orders.length,
      totalAmount: basket.total,
      currency: basket.currency,
      email: recipient,
      url,
      expiresAt,
      note,
      bankIdLimit: passedBankIdLimit(basket.orders),
      log: ctx.log,
    })
    emailSent = sent.emailSent
    if (emailSent) {
      await markSigningLinkMailed(service, linkId).catch((err) =>
        ctx.log.warn('payment signing link mail not logged on the row', { message: err instanceof Error ? err.message : String(err) }),
      )
    }
  }
  return {
    ok: true,
    created: true,
    data: { signing_link_id: linkId, url, expires_at: expiresAt, email_sent: emailSent, order_count: basket.orders.length, total_amount: basket.total, currency: basket.currency },
  }
}

/**
 * What issuePaymentSigningLink would do, with every rule it applies and
 * nothing minted: the staging preview an approver reads and the
 * ?dry_run=true answer. The URL is the credential, so it exists only after
 * the real call.
 */
export async function previewPaymentSigningLink(ctx: OperationContext, input: IssuePaymentSigningLinkInput): Promise<OperationOutcome<never>> {
  const checked = await checkBasket(ctx, input)
  if (!checked.ok) return checked
  const { basket } = checked
  const recipient = normalizedEmail(input.recipientEmail)
  return {
    ok: true,
    dryRun: true,
    preview: {
      payment_order_ids: basket.ids,
      order_count: basket.orders.length,
      total_amount: basket.total,
      currency: basket.currency,
      payees: basket.orders.map((o) => o.payee_name),
      // Whose accounts they go to: who may read the proposal goes by it (lib/pending-operations/readable-proposal.ts).
      payment_orders: basket.orders.map((o) => ({ payment_order_id: o.id, payee_source: o.payee_source })),
      second_signature: basket.secondSignatureBatchId !== null,
      recipient_email: recipient,
      email_will_be_sent: recipient !== null,
      note: normalizedNote(input.note),
      valid_hours: PAYMENT_SIGNING_LINK_TTL_HOURS,
      url: null,
    },
  }
}

export type ResolveSigningLinkResult =
  | { ok: true; link: PaymentSigningLinkRow }
  | { ok: false; reason: 'invalid_format' | 'not_found' | 'expired' | 'consumed' | 'cancelled' }

/**
 * Resolve a clear token from the public surface (service-role client; the
 * code is the only guard: strict hash equality, then cancellation,
 * consumption and expiry). `allowConsumedWithinMs` lets the follow-up calls
 * of the sitting that consumed the link keep answering. Never log the token.
 */
export async function resolvePaymentSigningLink(
  service: SupabaseClient,
  token: string,
  options: { allowConsumedWithinMs?: number; now?: number } = {},
): Promise<ResolveSigningLinkResult> {
  if (!isValidInviteTokenFormat(token)) return { ok: false, reason: 'invalid_format' }
  const { data, error } = await service.from('payment_signing_links').select(LINK_COLUMNS).eq('token_hash', hashInviteToken(token)).maybeSingle()
  // A failed read is not an unknown link: it throws, so no page or poll takes it for one that is gone.
  if (error) throw credentialUnread('The payment signing link', error)
  const link = (data as PaymentSigningLinkRow | null) ?? null
  if (!link) return { ok: false, reason: 'not_found' }
  const now = options.now ?? Date.now()
  if (link.cancelled_at) return { ok: false, reason: 'cancelled' }
  if (link.consumed_at) {
    const grace = options.allowConsumedWithinMs ?? 0
    if (grace > 0 && new Date(link.consumed_at).getTime() + grace > now) return { ok: true, link }
    return { ok: false, reason: 'consumed' }
  }
  if (new Date(link.expires_at).getTime() <= now) return { ok: false, reason: 'expired' }
  return { ok: true, link }
}

/** The signing the link started at the bank (a restart may move the payments to a new one). */
export async function recordSigningLinkBatch(service: SupabaseClient, linkId: string, batchId: string): Promise<void> {
  const { error } = await service.from('payment_signing_links').update({ batch_id: batchId }).eq('id', linkId).is('consumed_at', null).is('cancelled_at', null)
  if (error) throw error
}

/** The signing finalised: the link has done its work. */
export async function consumePaymentSigningLink(service: SupabaseClient, linkId: string, now: number = Date.now()): Promise<void> {
  const { error } = await service
    .from('payment_signing_links')
    .update({ consumed_at: new Date(now).toISOString() })
    .eq('id', linkId)
    .is('consumed_at', null)
    .is('cancelled_at', null)
  if (error) throw error
}

export async function markSigningLinkMailed(service: SupabaseClient, linkId: string, now: number = Date.now()): Promise<void> {
  const { error } = await service.from('payment_signing_links').update({ mail_sent_at: new Date(now).toISOString() }).eq('id', linkId)
  if (error) throw error
}

/**
 * Cancel an open link: owners, admins and the person who sent it. Cancelling
 * twice answers the same; a consumed link cannot be cancelled (the signing
 * happened). Only the link page's own poll consumes one, so a link that was
 * open can have been signed through by someone who never came back to the
 * page. A BankID signing already running from the link is not stopped
 * at the bank: the orders stay where the bank leaves them, as on Betalningar.
 * A dry run applies the same rules and answers what the link covers and its
 * state: in_signing means a new link for the payments is refused for now.
 */
export async function cancelPaymentSigningLink(
  ctx: OperationContext,
  input: { signingLinkId: string; now?: number; dryRun?: boolean },
): Promise<OperationOutcome<{ signing_link_id: string; cancelled: true }>> {
  const { data, error } = await ctx.supabase
    .from('payment_signing_links')
    .select(LINK_COLUMNS)
    .eq('company_id', ctx.companyId)
    .eq('id', input.signingLinkId)
    .maybeSingle()
  if (error) throw error
  const link = data as PaymentSigningLinkRow | null
  if (!link) return { ok: false, code: 'PAYMENT_SIGNING_LINK_NOT_FOUND' }
  if (link.created_by !== ctx.userId) {
    const role = await getCompanyRole(ctx.supabase, ctx.userId, { companyId: ctx.companyId })
    if (!role.ok || !(COMPANY_ADMIN_ROLES as readonly string[]).includes(role.role)) {
      return { ok: false, code: 'FORBIDDEN', messageSv: 'Bara den som skickade länken, företagets ägare eller en administratör kan avbryta den.' }
    }
  }
  if (link.consumed_at) return { ok: false, code: 'PAYMENT_SIGNING_LINK_NOT_OPEN' }
  if (input.dryRun) {
    const { state } = await loadSigningLinkBasket(ctx.supabase, link)
    return {
      ok: true,
      dryRun: true,
      preview: {
        signing_link_id: link.id,
        state,
        recipient_email: link.recipient_email,
        payment_order_ids: link.order_ids,
        order_count: link.order_ids.length,
        total_amount: Number(link.total_amount),
        currency: link.currency,
        expires_at: link.expires_at,
        already_cancelled: link.cancelled_at !== null,
      },
    }
  }
  if (link.cancelled_at) return { ok: true, data: { signing_link_id: link.id, cancelled: true } }
  const { data: updated, error: updateError } = await createServiceClient()
    .from('payment_signing_links')
    .update({ cancelled_at: new Date(input.now ?? Date.now()).toISOString() })
    .eq('id', link.id)
    .eq('company_id', ctx.companyId)
    .is('consumed_at', null)
    .is('cancelled_at', null)
    .select('id')
  if (updateError) throw updateError
  if ((updated ?? []).length !== 1) {
    // Closed since it was read: by another cancel, which this one answers like, or signed through.
    const { data: closed, error: closedError } = await ctx.supabase
      .from('payment_signing_links')
      .select('cancelled_at')
      .eq('company_id', ctx.companyId)
      .eq('id', link.id)
      .maybeSingle()
    if (closedError) throw closedError
    if (!(closed as Pick<PaymentSigningLinkRow, 'cancelled_at'> | null)?.cancelled_at) return { ok: false, code: 'PAYMENT_SIGNING_LINK_NOT_OPEN' }
  }
  return { ok: true, data: { signing_link_id: link.id, cancelled: true } }
}

export interface OpenSigningLink {
  signing_link_id: string
  recipient_email: string | null
  payment_order_ids: string[]
  expires_at: string
  created_by: string
  created_at: string
  email_sent: boolean
}

/** The company's links still open (not consumed, cancelled or expired): what the Betalningar rows show. */
export async function listOpenPaymentSigningLinks(ctx: Pick<OperationContext, 'supabase' | 'companyId'>, now: number = Date.now()): Promise<OpenSigningLink[]> {
  const { data, error } = await ctx.supabase
    .from('payment_signing_links')
    .select('id, recipient_email, order_ids, expires_at, created_by, created_at, mail_sent_at')
    .eq('company_id', ctx.companyId)
    .is('consumed_at', null)
    .is('cancelled_at', null)
    .gt('expires_at', new Date(now).toISOString())
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) throw error
  return ((data ?? []) as Array<Pick<PaymentSigningLinkRow, 'id' | 'recipient_email' | 'order_ids' | 'expires_at' | 'created_by' | 'created_at' | 'mail_sent_at'>>).map((row) => ({
    signing_link_id: row.id,
    recipient_email: row.recipient_email,
    payment_order_ids: row.order_ids,
    expires_at: row.expires_at,
    created_by: row.created_by,
    created_at: row.created_at,
    email_sent: row.mail_sent_at !== null,
  }))
}

// ---------------------------------------------------------------------------
// The public page
// ---------------------------------------------------------------------------

/**
 * Where the basket of a link stands, for the page and the start route:
 *   ready:            every order approved, nothing at the bank: sign.
 *   in_signing:       the link started a signing and every order is still in
 *                     it, unsigned: resume it (poll, or BankID again).
 *   second_signature: every order waits in the link's signing for another
 *                     signatory: sign as that signatory (startSecondSignature).
 *   done:             the link's signing finalised (or every order moved past it),
 *                     also while the bank still confirms its payments.
 *   changed:          an order left 'approved' another way (cancelled, signed
 *                     or un-approved elsewhere), or the bank refused one while
 *                     others wait for the second signature: nothing is signed here.
 */
export type SigningLinkState = 'ready' | 'in_signing' | 'second_signature' | 'done' | 'changed'

const WAITING_AT_BANK: ReadonlySet<PaymentOrderStatus> = new Set(['submitted', 'awaiting_signature'])
const PAST_SIGNING: ReadonlySet<PaymentOrderStatus> = new Set(['awaiting_second_signer', 'accepted', 'executed', 'rejected'])

/** What linkState reads of the link's signing. */
type LinkBatch = Pick<PaymentOrderBatchRow, 'id' | 'status' | 'created_at' | 'provider_authorisation_id' | 'signing_started_at' | 'signed_at'>

/**
 * A link for the second signature where the bank refused a payment and the
 * rest still wait unsigned: the page would show, and total, more than the
 * signature covers, so the sender asks anew for the ones that wait. Not:
 * the first signatory's own link (older than its signing), whose work is
 * done; a second BankID already started, which is followed; nor beside an
 * accepted payment, which says the signature was given.
 */
function refusedBesideWaiting(link: Pick<PaymentSigningLinkRow, 'created_at'>, orders: ReadonlyArray<Pick<LinkOrderRow, 'status'>>, batch: LinkBatch): boolean {
  return batch.status === 'awaiting_second_signer'
    && Date.parse(link.created_at) > Date.parse(batch.created_at)
    && !secondSignatureOpen(batch)
    && orders.some((o) => o.status === 'rejected')
    && orders.some((o) => o.status === 'awaiting_second_signer')
    && orders.every((o) => o.status === 'rejected' || o.status === 'awaiting_second_signer')
}

export function linkState(
  link: Pick<PaymentSigningLinkRow, 'order_ids' | 'batch_id' | 'consumed_at' | 'created_at'>,
  orders: ReadonlyArray<Pick<LinkOrderRow, 'id' | 'status' | 'batch_id' | 'outcome_unknown_at'>>,
  batch: LinkBatch | null,
): SigningLinkState {
  if (link.consumed_at) return 'done'
  if (orders.length !== new Set(link.order_ids).size) return 'changed'
  if (orders.every((o) => o.status === 'approved')) return 'ready'
  const inLinkBatch = link.batch_id !== null && orders.every((o) => o.batch_id === link.batch_id)
  if (inLinkBatch && batch && (batch.status === 'created' || batch.status === 'awaiting_signature') && orders.every((o) => WAITING_AT_BANK.has(o.status) && !o.outcome_unknown_at)) {
    return 'in_signing'
  }
  if (inLinkBatch && batch?.status === 'awaiting_second_signer' && orders.every((o) => o.status === 'awaiting_second_signer')) return 'second_signature'
  if (inLinkBatch && batch && refusedBesideWaiting(link, orders, batch)) return 'changed'
  if (inLinkBatch && orders.every((o) => PAST_SIGNING.has(o.status) || isBankConfirming(o, batch?.status))) return 'done'
  return 'changed'
}

export interface SigningLinkPageOrder {
  payment_order_id: string
  payee_name: string
  /** The account paid (payeeLabelOf): an employee's as Betalningar shows it, any other in full. */
  payee_label: string
  amount: number
  currency: string
  requested_execution_date: string
  reference_type: 'ocr' | 'message'
  reference: string
  status: PaymentOrderStatus
  /** Why the salary, the supplier invoice or the tax looks paid already, while the link can be signed and the bank has not accepted the payment (paymentsLookingPaid). Absent when nothing speaks for it. */
  looks_paid?: ShownPaidSign[]
}

export interface SigningLinkPageData {
  state: SigningLinkState
  company_name: string
  /** Who asked: the byrå's name when the sender acts through the company's team, else the sender's name, else the company's. */
  requester: string
  note: string | null
  expires_at: string
  bank_name: string | null
  /** The paying account: its name and a masked IBAN, from the orders' debtor snapshot. */
  account: { name: string | null; iban: string | null }
  order_count: number
  total_amount: number
  currency: string
  orders: SigningLinkPageOrder[]
  /** The signing the link started, when it did: where it stands. */
  signing: { batch_id: string; status: PaymentOrderBatchRow['status'] } | null
  /** The bank waits for another signatory and takes that signature through the API, not in its online bank (second-signature.ts). */
  second_signature_here: boolean
  /**
   * For a payment to the skattekonto in the basket the bank has not accepted
   * yet: the other payments of the same amount that may already pay what it
   * pays (skattekontoOrdersDuplicates), the basket's own among them.
   */
  possible_duplicates: SkattekontoPaymentWarning[]
}

/**
 * The account a payment goes to, as the page shows it. An employee's shows as
 * Betalningar shows it, the clearing number and the last four digits
 * (masksPayeeAccount): a personkonto number is the holder's personnummer, and
 * the link needs no login and may be forwarded. Display only: the bank gets
 * the account in full, from the order itself (signing.ts).
 */
function payeeLabelOf(order: LinkOrderRow): string {
  switch (order.payee_type) {
    case 'bankgiro':
      return order.payee_bankgiro ? formatPayeeLabel({ type: 'bankgiro', bankgiro: order.payee_bankgiro }) : ''
    case 'plusgiro':
      return order.payee_plusgiro ? formatPayeeLabel({ type: 'plusgiro', plusgiro: order.payee_plusgiro }) : ''
    case 'bank_account':
      if (masksPayeeAccount(order)) return maskPayeeAccount(order.payee_clearing, order.payee_account)
      return formatPayeeLabel({ type: 'bank_account', clearing: order.payee_clearing ?? '', account: order.payee_account ?? '' })
    case 'iban':
      return order.payee_iban ?? ''
  }
}

function maskedIban(iban: string | null | undefined): string | null {
  const compact = (iban ?? '').replace(/\s/g, '')
  if (!compact) return null
  return compact.length < 8 ? '****' : `${compact.slice(0, 4)} **** ${compact.slice(-4)}`
}

/** Who asked, for the page and the mail: the byrå, else the sender by name, else the company. */
export async function describeSender(
  service: SupabaseClient,
  link: Pick<PaymentSigningLinkRow, 'company_id' | 'created_by'>,
): Promise<{ companyName: string; requester: string }> {
  const described = await describeInvite(service, { company_id: link.company_id, created_by: link.created_by, replace_connection_id: null })
  if (described.requester !== described.companyName) return { companyName: described.companyName, requester: described.requester }
  // read-error-ignored: the sender's name on the page and in the mail only; unread, the company's name stands in
  const { data } = await service.from('profiles').select('full_name').eq('id', link.created_by).maybeSingle()
  const name = (data as { full_name?: string | null } | null)?.full_name?.trim()
  return { companyName: described.companyName, requester: name || described.companyName }
}

/** The orders of a link and the signing it started, read with the service role. */
export async function loadSigningLinkBasket(
  service: SupabaseClient,
  link: PaymentSigningLinkRow,
): Promise<{ orders: LinkOrderRow[]; batch: LinkBatch | null; state: SigningLinkState }> {
  const orders = await loadLinkOrders(service, link.company_id, link.order_ids)
  let batch: LinkBatch | null = null
  if (link.batch_id) {
    const { data, error } = await service.from('payment_order_batches').select('id, status, created_at, provider_authorisation_id, signing_started_at, signed_at').eq('id', link.batch_id).eq('company_id', link.company_id).maybeSingle()
    // Unread, the signing would read as gone and the link as changed.
    if (error) throw dbError(error)
    batch = (data as LinkBatch | null) ?? null
  }
  return { orders, batch, state: linkState(link, orders, batch) }
}

/** What the page shows: the basket, who asked, the account paying and where the signing stands. */
export async function describePaymentSigningLink(service: SupabaseClient, link: PaymentSigningLinkRow): Promise<SigningLinkPageData> {
  const [basket, sender] = await Promise.all([loadSigningLinkBasket(service, link), describeSender(service, link)])
  const { orders, batch, state } = basket
  const waitingForSecond = batch?.status === 'awaiting_second_signer' ? orders.filter((o) => o.status === 'awaiting_second_signer').map((o) => o.id) : []
  // Without the bank's recorded word the page names the online bank, as it did before.
  const secondHere = secondSignatureHere(waitingForSecond, await secondSignatureViaApi(service, link.company_id, waitingForSecond).catch(() => new Set<string>()))
  const debtor = orders[0]?.debtor_snapshot ?? null
  const [possibleDuplicates, looksPaid] = await Promise.all([
    basketDuplicates(service, link.company_id, orders),
    // Nothing is left to sign on a link in either state, and the page says no reason there.
    basketLooksPaid(service, link.company_id, state === 'changed' || state === 'done' ? [] : orders),
  ])
  return {
    state,
    company_name: sender.companyName,
    requester: sender.requester,
    note: link.note,
    expires_at: link.expires_at,
    bank_name: debtor?.bank_name ?? null,
    account: { name: debtor?.name ?? null, iban: maskedIban(debtor?.iban) },
    order_count: link.order_ids.length,
    total_amount: Number(link.total_amount),
    currency: link.currency,
    orders: orders.map((o) => ({
      payment_order_id: o.id,
      payee_name: o.payee_name,
      payee_label: payeeLabelOf(o),
      amount: Number(o.amount),
      currency: o.currency,
      requested_execution_date: o.requested_execution_date,
      reference_type: o.reference_type,
      reference: o.reference,
      status: o.status,
      ...(looksPaid.has(o.id) ? { looks_paid: looksPaid.get(o.id) } : {}),
    })),
    signing: batch ? { batch_id: batch.id, status: batch.status } : null,
    second_signature_here: secondHere,
    possible_duplicates: possibleDuplicates,
  }
}

/**
 * The payments of the same amount that may already pay what a skattekonto
 * payment in the basket pays, said on the page before the firmatecknare signs
 * (the check Betalningar names them by). Two of the basket's own of the same
 * amount name each other: signed together, they are the double payment. A
 * payment named for two of them is named once. Advisory: a read that fails
 * leaves the lines out, never the page.
 */
async function basketDuplicates(service: SupabaseClient, companyId: string, orders: readonly LinkOrderRow[]): Promise<SkattekontoPaymentWarning[]> {
  const toSign = orders.filter((o) => o.purpose === 'skattekonto' && (OPEN_SKATTEKONTO_ORDER_STATUSES as readonly string[]).includes(o.status) && o.status !== 'accepted')
  try {
    const named = [...(await skattekontoOrdersDuplicates(service, companyId, toSign)).values()].flat()
    return named.filter((w, i) => named.findIndex((other) => other.payment_order_id === w.payment_order_id) === i)
  } catch (err) {
    createLogger('betala').warn('signing link: skattekonto duplicates not read', { companyId, reason: (err as { message?: string })?.message })
    return []
  }
}

/**
 * Why a payment in the basket looks made already, said on the page before the
 * firmatecknare signs, as Betalningar says it. Advisory as well: a read that
 * fails leaves the reasons out, never the page. A bank row's own text is shown
 * without its identifiers and every other number of four digits or more: one may
 * be a person's, and the link needs no login and may be forwarded.
 */
async function basketLooksPaid(service: SupabaseClient, companyId: string, orders: readonly LinkOrderRow[]): Promise<Map<string, ShownPaidSign[]>> {
  const toSign = orders.filter((o) => o.status !== 'accepted' && !FINAL_PAYMENT_ORDER_STATUSES.has(o.status))
  const looksPaid = await paymentsLookingPaid(service, companyId, toSign)
  const withoutNumbers = (text: string) => maskIdentifiersInText(text).replace(/\d(?:[ ,-]?\d){3,}(?:-XXXX)?/g, '[nummer]')
  const shown = (sign: PaidSign): ShownPaidSign => (sign.code === 'unmatched_bank_row' ? { code: sign.code, date: sign.date, text: withoutNumbers(sign.text) } : sign)
  return new Map([...looksPaid].map(([id, signs]) => [id, signs.map(shown)]))
}

/**
 * Whether a signing (payment_order_batches.id) is this link's to poll or sign
 * again: the one the link recorded, or one whose payments are all the link's
 * (a restart moved them, and recording the new id failed). Anything else of
 * the company is not reachable through the link.
 */
export async function signingBelongsToLink(service: SupabaseClient, link: Pick<PaymentSigningLinkRow, 'company_id' | 'order_ids' | 'batch_id'>, batchId: string): Promise<boolean> {
  if (link.batch_id === batchId) return true
  const { data, error } = await service.from('payment_orders').select('id').eq('company_id', link.company_id).eq('batch_id', batchId)
  if (error) throw error
  const ids = ((data ?? []) as Array<{ id: string }>).map((row) => row.id)
  const own = new Set(link.order_ids)
  return ids.length > 0 && ids.every((id) => own.has(id))
}

/** The batch statuses after which the link has done its work: the BankID signing finalised. */
const SIGNING_LINK_FINAL_BATCH_STATUSES: ReadonlySet<PaymentOrderBatchRow['status']> = new Set(['signed', 'awaiting_second_signer', 'rejected'])

/**
 * Whether a poll's answer finished the link's work: its BankID finalised. A
 * second signature that failed answers awaiting_second_signer with the
 * bank's code, and the link stays open for another try.
 */
export function signingLinkDone(signing: { status: PaymentOrderBatchRow['status']; failure_code: string | null }): boolean {
  return SIGNING_LINK_FINAL_BATCH_STATUSES.has(signing.status) && !signing.failure_code
}
