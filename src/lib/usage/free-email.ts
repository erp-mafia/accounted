/**
 * Email on every plan. Every company sends its invoices, credit notes, copies,
 * reminders, payment confirmations and payslips by email. A company with the
 * email_send capability (a paid plan, the trial, a byrå, a comp grant, every
 * self-host) sends without a limit, and so does a company that pays
 * (readCompanyPays) whatever its grants say: a paying company never meets a
 * limit on email (Emil, 2026-12-16). Any other company sends
 * FREE_EMAILS_PER_MONTH a month, Stockholm time, all kinds together.
 *
 * Two steps, at two places:
 *
 *   - freeEmailLimitRefusal: a read, where each send path asked for
 *     email_send before, ahead of anything the send writes, so a send past
 *     the limit numbers, books and records nothing.
 *   - claimFreeEmails: the claim, just before the provider is called (the
 *     invoice delivery, the payment confirmation, the reminder dispatch, each
 *     payslip). One conditional UPDATE in company_free_email_months
 *     (claim_free_emails), so sends at the same moment can never pass the
 *     limit together. A send the provider refused gives its place back
 *     (releaseFreeEmails).
 *
 * The count is the claims, in a table only the service role writes: one
 * delivery counts once, whatever copies it carries. Read and written with
 * the service role and an explicit company filter, and the plan is read the
 * way the dashboard layout reads it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { createLogger } from '@/lib/logger'
import type { OperationOutcome } from '@/lib/operations/types'
import { currentUsagePeriod } from '@/lib/payments/usage'
import { createServiceClient } from '@/lib/supabase/server'
import { FREE_EMAILS_PER_MONTH } from './kinds'
import { readCompanyPays } from './paying'

export { FREE_EMAILS_PER_MONTH }

const log = createLogger('usage/free-email')

type Refusal = Extract<OperationOutcome<never>, { ok: false }>

/** A month's emails for one company: null `included` means without a limit. */
export interface FreeEmailAllowance {
  /** YYYY-MM in Stockholm time. */
  period: string
  /** Null for a company that emails without a limit (emailsWithoutLimit): nothing is counted. */
  included: number | null
  used: number
  /** What is left this month; null without a limit. */
  left: number | null
}

/** Said for a send whose claim could not be made (the database did not answer): nothing went out. */
const FREE_EMAIL_CLAIM_FAILED_SV = 'Mejlet kunde inte skickas just nu. Försök igen om en stund.'

/** What one claim holds, to give back when the send fails: count 0 claimed nothing (no limit). */
export interface FreeEmailClaim {
  companyId: string
  period: string
  count: number
}

/**
 * Whether the company emails without a limit: it has email_send, or it pays
 * (a subscription, a byrå or an agreement), so a paying company whose grants
 * lag behind its subscription is never stopped. Throws on a failed read.
 */
export async function emailsWithoutLimit(service: SupabaseClient, companyId: string): Promise<boolean> {
  if (await hasCapability(service, companyId, CAPABILITY.email_send)) return true
  return readCompanyPays(service, companyId)
}

/** One company's emails claimed in `period`. Throws on a failed read. */
export async function countFreeEmails(service: SupabaseClient, companyId: string, period: string = currentUsagePeriod()): Promise<number> {
  const { data, error } = await service
    .from('company_free_email_months')
    .select('sent')
    .eq('company_id', companyId)
    .eq('period', period)
    .maybeSingle()
  if (error) throw new Error(`free email count failed: ${error.message}`)
  return (data as { sent: number } | null)?.sent ?? 0
}

/** The company's emails this month: without a limit (emailsWithoutLimit), or what the free month includes, used and left. */
export async function readFreeEmailAllowance(
  service: SupabaseClient,
  companyId: string,
  options: { period?: string } = {},
): Promise<FreeEmailAllowance> {
  const period = options.period ?? currentUsagePeriod()
  if (await emailsWithoutLimit(service, companyId)) return { period, included: null, used: 0, left: null }
  const used = await countFreeEmails(service, companyId, period)
  return { period, included: FREE_EMAILS_PER_MONTH, used, left: Math.max(0, FREE_EMAILS_PER_MONTH - used) }
}

/**
 * "Månadens 25 mejl som ingår utan abonnemang är skickade. ...", or with
 * room for fewer than asked "Det här skickar 8 mejl, och 3 av månadens 25
 * som ingår utan abonnemang är kvar. ...".
 */
export function freeEmailLimitMessage(details: { included: number; left: number; requested: number }): string {
  const plan = 'eller utan gräns med ett abonnemang under Inställningar, Abonnemang.'
  if (details.left > 0) {
    return `Det här skickar ${details.requested} mejl, och ${details.left} av månadens ${details.included} som ingår utan abonnemang är kvar. Skicka färre, ${plan}`
  }
  return `Månadens ${details.included} mejl som ingår utan abonnemang är skickade. Fler går att skicka nästa månad, ${plan}`
}

function limitRefusal(allowance: { period: string; included: number; used: number }, requested: number): Refusal {
  const left = Math.max(0, allowance.included - allowance.used)
  const details = { period: allowance.period, included: allowance.included, used: allowance.used, left, requested }
  return { ok: false, code: 'EMAIL_FREE_LIMIT_REACHED', details, messageSv: freeEmailLimitMessage(details) }
}

/**
 * The refusal for `requested` more emails, or null when they may go: always
 * null for a company that emails without a limit (emailsWithoutLimit). A read, asked where each send path
 * asked for email_send before, ahead of anything the send writes. Reads with
 * `service`, else a fresh service-role client (stateless, no cookies: right
 * for a route, a cron and an API key alike). Throws on a failed read.
 */
export async function freeEmailLimitRefusal(
  companyId: string,
  options: { requested?: number; period?: string; service?: SupabaseClient } = {},
): Promise<Refusal | null> {
  const requested = options.requested ?? 1
  if (requested <= 0) return null
  const allowance = await readFreeEmailAllowance(options.service ?? createServiceClient(), companyId, { period: options.period })
  if (allowance.included === null || allowance.left === null || requested <= allowance.left) return null
  return limitRefusal({ period: allowance.period, included: allowance.included, used: allowance.used }, requested)
}

/**
 * Claim `count` emails just before the provider is called: the claim to give
 * back if the send fails, or the refusal when the month cannot hold them
 * (EMAIL_FREE_LIMIT_REACHED) or the claim cannot be made
 * (EMAIL_FREE_CLAIM_FAILED, logged). A company that emails without a limit
 * (emailsWithoutLimit) claims nothing. Never throws: a refusal is a send that does not go out.
 */
export async function claimFreeEmails(
  companyId: string,
  count = 1,
  options: { period?: string; service?: SupabaseClient } = {},
): Promise<{ ok: true; claim: FreeEmailClaim } | Refusal> {
  const period = options.period ?? currentUsagePeriod()
  const nothing = { ok: true as const, claim: { companyId, period, count: 0 } }
  if (count <= 0) return nothing
  try {
    const service = options.service ?? createServiceClient()
    if (await emailsWithoutLimit(service, companyId)) return nothing
    const { data, error } = await service.rpc('claim_free_emails', {
      p_company_id: companyId,
      p_period: period,
      p_count: count,
      p_included: FREE_EMAILS_PER_MONTH,
    })
    if (error) throw new Error(error.message)
    if (typeof data === 'number') return { ok: true, claim: { companyId, period, count } }
    return limitRefusal({ period, included: FREE_EMAILS_PER_MONTH, used: await countFreeEmails(service, companyId, period) }, count)
  } catch (err) {
    log.error('free email claim failed; the email is not sent', err instanceof Error ? err : new Error(String(err)), { companyId, period, count })
    return { ok: false, code: 'EMAIL_FREE_CLAIM_FAILED', messageSv: FREE_EMAIL_CLAIM_FAILED_SV }
  }
}

/** Give back a claim whose send the provider refused. Never throws: a failed give-back is logged and the place stays used. */
export async function releaseFreeEmails(claim: FreeEmailClaim, options: { service?: SupabaseClient } = {}): Promise<void> {
  if (claim.count <= 0) return
  try {
    const { error } = await (options.service ?? createServiceClient()).rpc('release_free_emails', {
      p_company_id: claim.companyId,
      p_period: claim.period,
      p_count: claim.count,
    })
    if (error) log.warn('free email release failed', { companyId: claim.companyId, period: claim.period, reason: error.message })
  } catch (err) {
    log.warn('free email release failed', { companyId: claim.companyId, period: claim.period, reason: err instanceof Error ? err.message : String(err) })
  }
}
