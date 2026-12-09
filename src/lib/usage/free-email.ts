/**
 * Email on every plan. Every company sends its invoices, credit notes, copies,
 * reminders, payment confirmations and payslips by email. A company with the
 * email_send capability (a paid plan, the trial, a byrå, a comp grant, every
 * self-host) sends without a limit; one without it sends
 * FREE_EMAILS_PER_MONTH a month, Stockholm time, all kinds together.
 *
 * Counted from the log each send already keeps, never from a second ledger;
 * one delivery counts once, whatever copies it carries:
 *
 *   invoice_deliveries                   channel email, sent, by sent_at
 *   invoice_reminders                    sent, by sent_at
 *   salary_payslip_deliveries            provider resend, sent, by created_at
 *   invoice_payment_confirmation_sends   by sent_at
 *
 * Read before the send and outside it, like the usage gate (gate.ts): two
 * sends at the same moment can each see room and pass the limit by one.
 * Read with the service role and an explicit company filter, so the count
 * does not depend on what the sender's role may read (payslips are salary
 * data), and the plan is read the way the dashboard layout reads it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { hasCapability } from '@/lib/entitlements/has-capability'
import type { OperationOutcome } from '@/lib/operations/types'
import { currentUsagePeriod } from '@/lib/payments/usage'
import { createServiceClient } from '@/lib/supabase/server'
import { countSourceRows, type UsageSource } from './counters'
import { FREE_EMAILS_PER_MONTH } from './kinds'

export { FREE_EMAILS_PER_MONTH }

type Refusal = Extract<OperationOutcome<never>, { ok: false }>

export const FREE_EMAIL_SOURCES: readonly Omit<UsageSource, 'keep'>[] = [
  { table: 'invoice_deliveries', at: 'sent_at', eq: { channel: 'email', status: 'sent' } },
  { table: 'invoice_reminders', at: 'sent_at', eq: { status: 'sent' } },
  { table: 'salary_payslip_deliveries', at: 'created_at', eq: { provider: 'resend', status: 'sent' } },
  { table: 'invoice_payment_confirmation_sends', at: 'sent_at' },
]

/** A month's emails for one company: null `included` means without a limit. */
export interface FreeEmailAllowance {
  /** YYYY-MM in Stockholm time. */
  period: string
  /** Null for a company with email_send: it sends without a limit, and nothing is counted. */
  included: number | null
  used: number
  /** What is left this month; null without a limit. */
  left: number | null
}

/** One company's emails sent in `period`, every source together. Throws on a failed read. */
export async function countFreeEmails(service: SupabaseClient, companyId: string, period: string = currentUsagePeriod()): Promise<number> {
  const counts = await Promise.all(FREE_EMAIL_SOURCES.map((source) => countSourceRows(service, companyId, source, period)))
  return counts.reduce((sum, n) => sum + n, 0)
}

/** The company's emails this month: without a limit (email_send), or what the free month includes, used and left. */
export async function readFreeEmailAllowance(
  service: SupabaseClient,
  companyId: string,
  options: { period?: string } = {},
): Promise<FreeEmailAllowance> {
  const period = options.period ?? currentUsagePeriod()
  if (await hasCapability(service, companyId, CAPABILITY.email_send)) return { period, included: null, used: 0, left: null }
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

/**
 * The refusal for `requested` more emails, or null when they may go: always
 * null for a company with email_send. Asked where each send path asked for
 * email_send before, ahead of anything the send writes, so a refused send
 * numbers, books and records nothing. Reads with `service`, else a fresh
 * service-role client (stateless, no cookies: right for a route, a cron and
 * an API key alike).
 */
export async function freeEmailLimitRefusal(
  companyId: string,
  options: { requested?: number; period?: string; service?: SupabaseClient } = {},
): Promise<Refusal | null> {
  const requested = options.requested ?? 1
  if (requested <= 0) return null
  const allowance = await readFreeEmailAllowance(options.service ?? createServiceClient(), companyId, { period: options.period })
  if (allowance.included === null || allowance.left === null || requested <= allowance.left) return null
  const details = { period: allowance.period, included: allowance.included, used: allowance.used, left: allowance.left, requested }
  return { ok: false, code: 'EMAIL_FREE_LIMIT_REACHED', details, messageSv: freeEmailLimitMessage(details) }
}
