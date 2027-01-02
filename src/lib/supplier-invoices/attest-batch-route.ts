/**
 * The door of the batched attest link's routes under /api/attest/lista/[token]
 * (crm#1569): the link in the batched attest mail (attest-batches.ts) is the
 * authentication, so every route resolves the token first and then runs the
 * SAME attest service as the dashboard (attest-service.ts), invoice by
 * invoice, as the attester the link was minted for, for the company it
 * names. Limits, four eyes and two attesters from an amount hold exactly as
 * in the app: the service and the database's attest_supplier_invoice decide.
 *
 * The posture of the single invoice's door (attest-link-route.ts): no
 * session, no supabase.auth; the service-role client reads the row; a
 * per-token budget bounds a leaked link; the clear token is never logged.
 * Every way a token fails (malformed, unknown, expired, used) answers the
 * same 404, and so does a link whose attester's attest can no longer count or
 * whose company is archived (attesterCanStillDecide, the single link's rule).
 *
 * What the link may still decide is per invoice: one listed in it, still
 * waiting on this attester, and not rejected by anyone since the mail went
 * out (a rejection ends the round, as it spends every single-invoice link).
 * Once nothing listed is left to decide, the link is consumed.
 *
 * The attest page of the app (attest-queue.ts) shows and records the same
 * way, for the signed-in person: describeAttestInvoices and
 * decideAttestInvoices are both doors'.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { createTokenRateLimiter } from '@/lib/api/token-rate-limit'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger, type Logger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'
import { consumeAttestBatch, resolveAttestBatch, type AttestBatchKind, type AttestBatchRow } from './attest-batches'
import { createAttestDecisionBatch } from './attest-decision-notify'
import { attesterCanStillDecide } from './attest-link-route'
import { isValidAttestTokenFormat } from './attest-links'
import { ATTEST_COMMENT_MAX, attestProgress, currentRound, latestRejection, type AttestSource, type AttestStage } from './attest-policy'
import { loadAttestLimits, loadAttestPolicyWithProjects, loadAttestTrails, withProjects } from './attest-policy-read'
import { approveSupplierInvoice, attestViewerOf, loadAttestMembers, loadAttestPeople, rejectSupplierInvoice } from './attest-service'
import { readAttestFactsViews, type AttestFactsView } from './decision-facts'
import { isOverduePayable } from './lifecycle'
import type { SupplierPaymentProofRules } from './payment-facts'

const log = createLogger('attest-batch')

// 120 requests per token per 10 minutes: the page, a document per invoice,
// the answer and a few reloads. Process-local, like the single link's limiter.
const limiter = createTokenRateLimiter({ max: 120, windowMs: 10 * 60_000 })

export interface AttestBatchRouteContext {
  batch: AttestBatchRow
  service: SupabaseClient
  /** The operation context the attest service takes: the company of the link, acting as its attester. */
  op: OperationContext
  log: Logger
  requestId: string
}

type Params<P> = { params: Promise<P> }

export type AttestBatchRouteHandler<P> = (request: Request, ctx: AttestBatchRouteContext, params: P) => Promise<Response>

/** Wrap a batched link's route; `operation` names it in the logs ('attest_batch.decide'). */
export function withAttestBatchToken<P extends { token: string }>(operation: string, handler: AttestBatchRouteHandler<P>) {
  return async (request: Request, { params }: Params<P>): Promise<Response> => {
    const requestId = randomUUID()
    const log = createLogger('attest-batch', { requestId, operation })
    const resolvedParams = await params
    const token = resolvedParams.token
    if (!isValidAttestTokenFormat(token)) return errorResponseFromCode('NOT_FOUND', log, { requestId, reason: 'malformed attest batch token' })
    if (!limiter.allow(token)) return errorResponseFromCode('RATE_LIMITED', log, { requestId, reason: 'attest batch token over its budget' })

    const service = createServiceClientNoCookies()
    try {
      const resolved = await resolveAttestBatch(service, token)
      if (!resolved.ok) return errorResponseFromCode('NOT_FOUND', log, { requestId, reason: `attest batch ${resolved.reason}` })
      const { batch } = resolved
      const batchLog = log.child({ companyId: batch.company_id, attestBatchId: batch.id })
      if (!(await attesterCanStillDecide(service, batch))) {
        return errorResponseFromCode('NOT_FOUND', batchLog, { requestId, reason: 'attest batch of someone whose attest no longer counts in a live company' })
      }
      return await handler(
        request,
        {
          batch,
          service,
          op: { supabase: service, companyId: batch.company_id, userId: batch.attester_user_id, log: batchLog },
          log: batchLog,
          requestId,
        },
        resolvedParams,
      )
    } catch (error) {
      return errorResponse(error, log, { requestId })
    }
  }
}

/**
 * Where an invoice stands for this attester: open (they may decide now),
 * approved (they approved it in this round; it may wait on someone else),
 * attested (the attest is complete), rejected (they rejected it through the
 * mail's round), closed (not theirs to decide: someone rejected it after the
 * mail went out, it left attest, or the rules do not let them).
 */
export type AttestBatchInvoiceState = 'open' | 'approved' | 'attested' | 'rejected' | 'closed'

export interface AttestBatchInvoiceView {
  id: string
  supplier_name: string | null
  supplier_invoice_number: string | null
  arrival_number: number
  invoice_date: string
  due_date: string
  total: number
  currency: string
  has_document: boolean
  /** The account, why, the verifikat and a payment that seems made (decision-facts.ts); null when unread. */
  facts: AttestFactsView | null
  /** Past its due date and still owed. */
  overdue: boolean
  registered_by: string | null
  state: AttestBatchInvoiceState
  may_approve: boolean
  may_reject: boolean
  /** Why the attester may not decide, when they may not (attest-service reasons). */
  reason: string | null
  /** With förattest (#192): the step the invoice is at, 'pre' or 'final'; null without förattest or once attested. */
  stage: AttestStage | null
  /** The attester this one would approve for, as their substitute (#192); null in their own name. */
  acts_for_name: string | null
  /**
   * The latest rejection of an open invoice, sent for attest again since.
   * Only where nothing was mailed (the app's own page): a mail's link closes
   * an invoice rejected since, and says nothing of an older one.
   */
  rejection?: AttestEarlierRejection | null
}

export interface AttestEarlierRejection {
  /** Who rejected it; null when they are not to be named (no longer a member). */
  by: string | null
  /** They are the attester who looks at it now. */
  own: boolean
  at: string
  comment: string | null
}

export interface AttestBatchPageData {
  company_name: string
  attester_name: string | null
  kind: AttestBatchKind
  expires_at: string
  /** In the mail's order: soonest due first. */
  invoices: AttestBatchInvoiceView[]
}

type BatchInvoiceRow = {
  id: string
  user_id: string
  supplier_id: string
  status: string
  approved_at: string | null
  is_credit_note: boolean | null
  currency: string
  total: number
  total_sek: number | null
  exchange_rate: number | null
  supplier_invoice_number: string | null
  arrival_number: number
  invoice_date: string
  due_date: string
  remaining_amount: number
  document_id: string | null
  supplier: { name: string | null } | null
}

/**
 * When the mail went out: a link tried again keeps its created_at, so the
 * time it was handed to the provider (mail_sent_at) is what "rejected since
 * the mail" is measured from.
 */
function mailedAt(batch: AttestBatchRow): string {
  return batch.mail_sent_at ?? batch.created_at
}

/** What the page under /attest/lista/<token> shows: every listed invoice and what this attester may do with it. */
export async function describeAttestBatch(
  service: SupabaseClient,
  batch: AttestBatchRow,
  options: AttestInvoicesOptions = {},
): Promise<AttestBatchPageData> {
  const listed = await describeAttestInvoices(service, {
    companyId: batch.company_id,
    attesterId: batch.attester_user_id,
    ids: batch.invoice_ids,
    mailedAt: mailedAt(batch),
    ...options,
  })
  return { ...listed, kind: batch.kind, expires_at: batch.expires_at }
}

export interface AttestInvoicesOptions {
  today?: string
  /** The bank matcher's rules, for a payment that seems made (SUPPLIER_PAYMENT_PROOF_RULES). */
  rules?: SupplierPaymentProofRules | null
  /** false: only where each invoice stands, without its facts. */
  facts?: boolean
}

export interface AttestInvoicesQuery extends AttestInvoicesOptions {
  companyId: string
  attesterId: string
  /** The invoices, in the order they are shown. */
  ids: readonly string[]
  /** When the mail that asked went out: a rejection since then closes the invoice for its link. Null without a mail: an earlier rejection is then shown. */
  mailedAt: string | null
}

/** The listed invoices as they stand for one attester, read as the service role: the caller has settled who that is and that the invoices are theirs to see. */
export async function describeAttestInvoices(
  service: SupabaseClient,
  query: AttestInvoicesQuery,
): Promise<Pick<AttestBatchPageData, 'company_name' | 'attester_name' | 'invoices'>> {
  const { companyId, attesterId, mailedAt: since } = query
  const ids = [...query.ids]
  // read-error-ignored: the company's name on the page only; unread, a neutral name stands in
  const [{ policy, projects }, limits, members, { data: settingsRow, error: settingsError }, { data: companyRow }, { data: invoiceRows, error: invoiceError }, attestations, factsRead] =
    await Promise.all([
      loadAttestPolicyWithProjects(service, companyId, ids),
      loadAttestLimits(service, companyId),
      loadAttestMembers(service, companyId),
      service.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle(),
      service.from('companies').select('name').eq('id', companyId).maybeSingle(),
      service
        .from('supplier_invoices')
        .select(
          'id, user_id, supplier_id, status, approved_at, is_credit_note, currency, total, total_sek, exchange_rate, supplier_invoice_number, arrival_number, invoice_date, due_date, remaining_amount, document_id, supplier:suppliers(name)',
        )
        .eq('company_id', companyId)
        .in('id', ids),
      loadAttestTrails(service, companyId, ids),
      query.facts === false ? null : readAttestFactsViews(service, companyId, ids, query.rules ?? null, log),
    ])
  if (settingsError) throw settingsError
  if (invoiceError) throw invoiceError
  const accountingMethod = (settingsRow as { accounting_method?: string | null } | null)?.accounting_method ?? null
  const rows = ((invoiceRows ?? []) as unknown as BatchInvoiceRow[]).map((row) =>
    withProjects({ ...row, total: Number(row.total), remaining_amount: Number(row.remaining_amount) }, projects),
  )
  const invoices = new Map(rows.map((row) => [row.id, row]))
  const actsFor = new Map<string, string>()
  const people = await loadAttestPeople(service, companyId, [
    attesterId,
    ...rows.map((i) => i.user_id),
    ...(since === null ? ids.flatMap((id) => latestRejection(attestations.get(id) ?? [])?.user_id ?? []) : []),
    ...(policy.substitutes ?? []).filter((s) => s.substitute_user_id === attesterId).map((s) => s.user_id),
  ])
  const nameOf = (id: string) => {
    const person = people.get(id)
    return person?.name ?? person?.email ?? null
  }
  const today = query.today ?? todayIsoStockholm()

  const views: AttestBatchInvoiceView[] = []
  for (const id of ids) {
    const invoice = invoices.get(id)
    if (!invoice) continue
    const trail = attestations.get(id) ?? []
    const viewer = attestViewerOf(policy, accountingMethod, invoice, trail, attesterId, members, { limits })
    if (viewer.acts_for) actsFor.set(id, viewer.acts_for)
    const progress = attestProgress(policy, accountingMethod, invoice, trail, policy.enabled ? members.attesters : undefined, limits)
    const rejection = latestRejection(trail)
    const rejectedSince = since !== null && rejection && rejection.decided_at > since ? rejection : null
    const approvedThisRound = currentRound(trail).some((row) => row.decision === 'approved' && row.user_id === attesterId)
    const state: AttestBatchInvoiceState = invoice.approved_at
      ? 'attested'
      : rejectedSince
        ? rejectedSince.user_id === attesterId
          ? 'rejected'
          : 'closed'
        : approvedThisRound
          ? 'approved'
          : viewer.may_approve || viewer.may_reject
            ? 'open'
            : 'closed'
    views.push({
      id,
      supplier_name: invoice.supplier?.name ?? null,
      supplier_invoice_number: invoice.supplier_invoice_number,
      arrival_number: invoice.arrival_number,
      invoice_date: invoice.invoice_date,
      due_date: invoice.due_date,
      total: invoice.total,
      currency: invoice.currency,
      has_document: factsRead?.get(id)?.has_document ?? !!invoice.document_id,
      facts: factsRead?.get(id)?.facts ?? null,
      overdue: isOverduePayable(invoice, today),
      registered_by: nameOf(invoice.user_id),
      state,
      may_approve: state === 'open' && viewer.may_approve,
      may_reject: state === 'open' && viewer.may_reject,
      reason: state === 'open' || state === 'closed' ? viewer.reason : null,
      stage: invoice.approved_at ? null : (progress.stage ?? null),
      acts_for_name: state === 'open' && actsFor.has(id) ? nameOf(actsFor.get(id)!) : null,
      ...(since === null
        ? {
            rejection:
              state === 'open' && rejection
                ? {
                    by: nameOf(rejection.user_id),
                    own: rejection.user_id === attesterId,
                    at: rejection.decided_at,
                    comment: rejection.comment ?? null,
                  }
                : null,
          }
        : {}),
    })
  }
  return {
    company_name: (companyRow as { name: string | null } | null)?.name?.trim() || 'Företaget',
    attester_name: nameOf(attesterId),
    invoices: views,
  }
}

export interface AttestBatchDecision {
  invoice_id: string
  decision: 'approve' | 'reject'
  comment?: string | null
}

export interface AttestBatchDecisionResult {
  invoice_id: string
  ok: boolean
  decision?: 'approved' | 'rejected'
  /** The approval completed the attest: the invoice can be paid. */
  attested?: boolean
  /** Why not, when not ok: the attest service's code. */
  code?: string
}

/** True when someone rejected the invoice after `since`: the round the attester was shown has ended. */
async function rejectedSince(service: SupabaseClient, companyId: string, invoiceId: string, since: string): Promise<boolean> {
  const { data, error } = await service
    .from('supplier_invoice_attestations')
    .select('id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', invoiceId)
    .eq('decision', 'rejected')
    .gt('decided_at', since)
    .limit(1)
  if (error) throw error
  return ((data ?? []) as unknown[]).length > 0
}

/**
 * Record the attester's answers from the mail ('email_link'), then say how
 * every listed invoice stands. When nothing listed is left to decide, the
 * link is consumed.
 */
export async function decideAttestBatch(
  ctx: AttestBatchRouteContext,
  decisions: readonly AttestBatchDecision[],
  rules: SupplierPaymentProofRules | null = null,
): Promise<{ results: AttestBatchDecisionResult[]; page: AttestBatchPageData }> {
  const { batch, service } = ctx
  const before = await describeAttestBatch(service, batch, { facts: false })
  const results = await decideAttestInvoices(ctx, decisions, {
    source: 'email_link',
    listed: new Set(batch.invoice_ids),
    open: openInvoiceIds(before.invoices),
    shownAt: () => mailedAt(batch),
  })
  const page = await describeAttestBatch(service, batch, { rules })
  if (!page.invoices.some((i) => i.state === 'open')) await consumeAttestBatch(service, batch.id)
  return { results, page }
}

/** The invoices of a list the attester may decide now. */
export function openInvoiceIds(invoices: readonly AttestBatchInvoiceView[]): ReadonlySet<string> {
  return new Set(invoices.filter((i) => i.state === 'open').map((i) => i.id))
}

export interface AttestDecisionScope<D extends AttestBatchDecision> {
  /** The door the answers came through, on the trail. */
  source: Extract<AttestSource, 'app' | 'email_link'>
  /** The invoices the attester was shown; any other answers NOT_FOUND. */
  listed: ReadonlySet<string>
  /** Those of them that were open when the answer came. */
  open: ReadonlySet<string>
  /** The time the attester's picture of the invoice is from: a rejection after it means they answered a round that has ended. */
  shownAt: (decision: D) => string
}

/**
 * Record the attester's answers, invoice by invoice, through the attest
 * service as their own decisions. One failing invoice never stops the
 * others: each gets its result. Right before each decision it is checked
 * again that nobody rejected the invoice since the attester was shown it
 * (another attester may do so while a long list is being approved), since
 * the database would take an approval after a rejection as the start of a
 * new round. The registrant gets ONE mail for the whole answer: every
 * decision goes into one collector the service fills the moment it stores
 * the decision, flushed in a finally so no stored answer goes untold.
 */
export async function decideAttestInvoices<D extends AttestBatchDecision>(
  ctx: Pick<AttestBatchRouteContext, 'service' | 'op' | 'log'>,
  decisions: readonly D[],
  scope: AttestDecisionScope<D>,
): Promise<AttestBatchDecisionResult[]> {
  const { service, op, log } = ctx
  const { source, listed, open } = scope
  const results: AttestBatchDecisionResult[] = []
  const answers = createAttestDecisionBatch()
  const seen = new Set<string>()

  try {
    for (const decision of decisions) {
      const invoiceId = decision.invoice_id
      if (seen.has(invoiceId)) continue
      seen.add(invoiceId)
      if (!listed.has(invoiceId)) {
        results.push({ invoice_id: invoiceId, ok: false, code: 'NOT_FOUND' })
        continue
      }
      if (!open.has(invoiceId)) {
        results.push({ invoice_id: invoiceId, ok: false, code: 'ATTEST_NOT_PENDING' })
        continue
      }
      try {
        if (await rejectedSince(service, op.companyId, invoiceId, scope.shownAt(decision))) {
          results.push({ invoice_id: invoiceId, ok: false, code: 'ATTEST_NOT_PENDING' })
          continue
        }
        if (decision.decision === 'approve') {
          const outcome = await approveSupplierInvoice(op, { invoiceId, source, writer: service, decisions: answers })
          if (!outcome.ok) {
            results.push({ invoice_id: invoiceId, ok: false, code: outcome.code })
            continue
          }
          if (outcome.dryRun) continue
          results.push({ invoice_id: invoiceId, ok: true, decision: 'approved', attested: outcome.data.approved || !!outcome.data.invoice.approved_at })
        } else {
          const comment = (decision.comment ?? '').trim().slice(0, ATTEST_COMMENT_MAX) || null
          const outcome = await rejectSupplierInvoice(op, { invoiceId, comment, source, writer: service, decisions: answers })
          if (!outcome.ok) {
            results.push({ invoice_id: invoiceId, ok: false, code: outcome.code })
            continue
          }
          if (outcome.dryRun) continue
          results.push({ invoice_id: invoiceId, ok: true, decision: 'rejected' })
        }
      } catch (error) {
        log.error('attest batch decision failed', error instanceof Error ? error : new Error(String(error)), { invoiceId })
        results.push({ invoice_id: invoiceId, ok: false, code: 'INTERNAL_ERROR' })
      }
    }
  } finally {
    // The decisions are stored: one mail per company and attester for all of them, even when one threw.
    await answers.flush(service)
  }
  return results
}
