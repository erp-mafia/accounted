/**
 * What a company has used of its bank payments in a month: every payment
 * that reached the provider (an order with a provider payment id) and every
 * account one left from, in the month a signing sent it, never the month it
 * was drafted. A payment that ended unpaid before anybody signed it (the bank
 * refused it, or the BankID never completed) is not counted
 * (countsAsUsedBankPayment). The counter is read from the orders the ledger
 * already keeps: no second ledger of usage.
 *
 * Payments are capped: a company may send
 * BANK_PAYMENTS_INCLUDED_PER_MONTH a month, or the number an operator set for
 * it in company_bank_payment_allowances, plus BANK_PAYMENTS_PER_PACK for every
 * pack its owner bought on the subscription (issue #132), and a signing that
 * would pass it is refused (lib/payments/allowance.ts). Accounts are counted
 * for display only.
 *
 * Once bank payments are billed per unit (USAGE_BILLING_KINDS lists
 * bank_payment, lib/usage/kinds.ts), more than what is included is offered:
 * the signing still stops at the included amount until the charge is open
 * (lib/usage/consent.ts), which a company with a payer does itself under
 * Fler betalningar (allowance.ts, requestMoreBankPayments). After that,
 * payments above it cost the unit price, billed in arrears, and the hard stop
 * moves up to BANK_PAYMENTS_SAFETY_CEILING; packs are not sold.
 * Payment files (betalfil) never reach the provider and are not counted.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { consentCovers, readOpenConsents } from '@/lib/usage/consent'
import { billedUsageKinds, USAGE_PRICES } from '@/lib/usage/kinds'
import { readCompanyPayerState } from '@/lib/usage/paying'
import { countsAsUsedBankPayment } from './orders/status'

/** Payments per company and Stockholm calendar month, unless company_bank_payment_allowances says otherwise. A hard cap. */
export const BANK_PAYMENTS_INCLUDED_PER_MONTH = 10
/** Accounts per company and month the plan includes: display only, never enforced. */
export const BANK_ACCOUNTS_INCLUDED_PER_MONTH = 2

/**
 * The hard monthly stop while payments above the included amount are billed:
 * a guard against a runaway loop, not a price limit. Below USAGE_ROW_CAP, so
 * the counter always sees the whole month it guards.
 */
export const BANK_PAYMENTS_SAFETY_CEILING = 500

/** Whether payments above the included amount are offered at the unit price (USAGE_BILLING_KINDS). */
export function bankPaymentsBilled(env: Record<string, string | undefined> = process.env): boolean {
  return billedUsageKinds(env).has('bank_payment')
}

/** The hard monthly stop for a company that includes `included` payments: what is included, or the ceiling once extra payments are accepted. */
export function bankPaymentsCap(included: number, accepted: boolean): number {
  return accepted ? Math.max(included, BANK_PAYMENTS_SAFETY_CEILING) : included
}

/** Rows read per month; a company sending more bank payments than this in a month is not a case the counter (or the cap) is built for. */
const USAGE_ROW_CAP = 1000

export interface BankPaymentsUsage {
  /** YYYY-MM in Stockholm time. */
  period: string
  payments_sent: number
  accounts_used: number
  /** What the month includes: the company's allowance, or the default. Also the cap, unless extra payments are accepted. */
  included_payments: number
  included_accounts: number
  /** The hard stop: included_payments, or BANK_PAYMENTS_SAFETY_CEILING once extra payments are accepted. */
  cap_payments: number
  /** Whether payments above included_payments are offered at unit_price_ore: the company has a payer, so Fler betalningar opens the charge. */
  extra_offered: boolean
  /** Whether the charge is open: payments above included_payments are then billed instead of refused. */
  billed_above_included: boolean
  /** Whether more would be offered with a subscription: billed, but nobody pays for the company and it has none (lib/usage/paying.ts). */
  subscription_required: boolean
  /** Whether more will be offered once the company's subscription, started during the trial, has its first charge (subscriptionStarting). */
  subscription_starting: boolean
  /** The byrå that pays for the company, when one does: its people open the charge (lib/usage/openers.ts). */
  byra_name?: string
  /** Öre exkl. moms per payment above included_payments (lib/usage/kinds.ts). */
  unit_price_ore: number
  /** Payments the company may still send this month (0 when the cap is reached). */
  remaining_payments: number
  /**
   * Payments approved and waiting for a BankID signature (Betalningar, Att
   * signera), from any month: not sent, so not counted, but they take room
   * when they are signed. A screen that prepares new payments subtracts them
   * from remaining_payments; the signing of these very orders does not.
   */
  payments_waiting: number
  /** Beyond what is included: billed when billed_above_included, else two signings racing each other, or an allowance lowered mid-month. */
  extra_payments: number
  extra_accounts: number
}

/** The month's orders that reached the provider, and the company's cap: what the counter and the cap are read from. */
export interface BankPaymentsMonth {
  period: string
  sent: Array<{ id: string; cash_account_id: string | null }>
  included_payments: number
  /** The hard stop (bankPaymentsCap). */
  cap_payments: number
  extra_offered: boolean
  billed_above_included: boolean
  subscription_required: boolean
  subscription_starting: boolean
  byra_name?: string
}

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/

export function isUsagePeriod(value: unknown): value is string {
  return typeof value === 'string' && PERIOD.test(value)
}

export function currentUsagePeriod(): string {
  return todayIsoStockholm().slice(0, 7)
}

function stockholmOffsetMinutes(at: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Stockholm',
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  )
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second))
  return Math.round((wall - at.getTime()) / 60_000)
}

function stockholmMidnightIso(year: number, month: number, day: number): string {
  const guess = Date.UTC(year, month - 1, day)
  return new Date(guess - stockholmOffsetMinutes(new Date(guess)) * 60_000).toISOString()
}

/** The month's bounds as instants: midnight Stockholm on the first, to midnight Stockholm on the next first. */
export function usagePeriodBounds(period: string): { start: string; end: string } {
  const [year, month] = period.split('-').map(Number)
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 }
  return { start: stockholmMidnightIso(year, month, 1), end: stockholmMidnightIso(next.year, next.month, 1) }
}

/**
 * The table not existing yet: hosted deploys a merge before main's pipeline
 * applies its migration, and a self-host may run the code a moment before
 * its migrations. Read as "no allowance set" so payments keep the default cap
 * in that window instead of every signing failing.
 */
const MISSING_TABLE_CODES = new Set(['42P01', 'PGRST205'])

/**
 * Bank payments a month one bought pack adds (issue #132). The one place the
 * pack size lives: the cap, the purchase dialog and the billing page all read
 * it from here. The pack's price is Stripe's (STRIPE_PRICE_PAYMENTS_PACK).
 */
export const BANK_PAYMENTS_PER_PACK = 100

/** What a company may send a month, and what it is made of. */
export interface BankPaymentsAllowance {
  /** The base: the number an operator set for the company, else the default. */
  base: number
  /** Packs on the company's Stripe subscription (the webhook keeps purchased_packs). */
  packs: number
  /** The cap: base + packs x BANK_PAYMENTS_PER_PACK. */
  included: number
}

/** The allowance a company_bank_payment_allowances row (or its absence) gives. */
export function allowanceOf(row: { monthly_payments?: number | null; purchased_packs?: number | null } | null): BankPaymentsAllowance {
  const base = typeof row?.monthly_payments === 'number' ? row.monthly_payments : BANK_PAYMENTS_INCLUDED_PER_MONTH
  const packs = typeof row?.purchased_packs === 'number' && row.purchased_packs > 0 ? row.purchased_packs : 0
  return { base, packs, included: base + packs * BANK_PAYMENTS_PER_PACK }
}

/**
 * The company's allowance row, read whole: `*` rather than named columns so
 * a deploy that runs a moment before its migration (purchased_packs not there
 * yet) reads the row it has instead of failing every signing.
 */
export async function readBankPaymentsAllowance(supabase: SupabaseClient, companyId: string): Promise<BankPaymentsAllowance> {
  const { data, error } = await supabase.from('company_bank_payment_allowances').select('*').eq('company_id', companyId).maybeSingle()
  if (error && MISSING_TABLE_CODES.has((error as { code?: string }).code ?? '')) return allowanceOf(null)
  if (error) throw error
  return allowanceOf(data as { monthly_payments?: number | null; purchased_packs?: number | null } | null)
}

/** The payments a company may send a month: the base (an operator's override, else the default) plus the packs it bought. */
export async function includedBankPayments(supabase: SupabaseClient, companyId: string): Promise<number> {
  return (await readBankPaymentsAllowance(supabase, companyId)).included
}

/**
 * Counted by submitted_at: the signing's claim, written right before the same
 * request asks the provider to create the payment, and the moment the cap is
 * checked. A new claim, after the bank cancelled the earlier payment, sets it
 * again.
 */
export async function readBankPaymentsMonth(supabase: SupabaseClient, companyId: string, period?: string): Promise<BankPaymentsMonth> {
  const month = period && isUsagePeriod(period) ? period : currentUsagePeriod()
  const { start, end } = usagePeriodBounds(month)
  const { data, error } = await supabase
    .from('payment_orders')
    .select('id, cash_account_id, status, signed_at')
    .eq('company_id', companyId)
    .not('provider_payment_id', 'is', null)
    .gte('submitted_at', start)
    .lt('submitted_at', end)
    .limit(USAGE_ROW_CAP)
  if (error) throw error
  const sent = ((data ?? []) as Array<{ id: string; cash_account_id: string | null; status: string; signed_at: string | null }>)
    .filter(countsAsUsedBankPayment)
    .map(({ id, cash_account_id }) => ({ id, cash_account_id }))
  const included = await includedBankPayments(supabase, companyId)
  const billed = bankPaymentsBilled()
  const payer = billed ? await readCompanyPayerState(supabase, companyId) : null
  const offered = !!payer?.payer
  const starting = billed && !offered && payer?.subscriptionStarting === true
  const accepted = offered && consentCovers((await readOpenConsents(supabase, companyId)).get('bank_payment'), 'bank_payment', USAGE_PRICES.bank_payment.unitPriceOre)
  return {
    period: month,
    sent,
    included_payments: included,
    cap_payments: bankPaymentsCap(included, accepted),
    extra_offered: offered,
    billed_above_included: accepted,
    subscription_required: billed && !offered && !starting,
    subscription_starting: starting,
    ...(payer?.payer?.kind === 'byra' ? { byra_name: payer.payer.teamName } : {}),
  }
}

/** Orders approved and not yet sent to the bank: what waits under Betalningar, Att signera. */
async function countWaitingBankPayments(supabase: SupabaseClient, companyId: string): Promise<number> {
  const { count, error } = await supabase
    .from('payment_orders')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('status', 'approved')
    .is('provider_payment_id', null)
  if (error) throw error
  return count ?? 0
}

export async function getBankPaymentsUsage(supabase: SupabaseClient, companyId: string, period?: string): Promise<BankPaymentsUsage> {
  const [month, waiting] = await Promise.all([readBankPaymentsMonth(supabase, companyId, period), countWaitingBankPayments(supabase, companyId)])
  const paymentsSent = month.sent.length
  const accountsUsed = new Set(month.sent.map((r) => r.cash_account_id).filter((id): id is string => !!id)).size
  const included = month.included_payments
  return {
    period: month.period,
    payments_sent: paymentsSent,
    accounts_used: accountsUsed,
    included_payments: included,
    included_accounts: BANK_ACCOUNTS_INCLUDED_PER_MONTH,
    cap_payments: month.cap_payments,
    extra_offered: month.extra_offered,
    billed_above_included: month.billed_above_included,
    subscription_required: month.subscription_required,
    subscription_starting: month.subscription_starting,
    ...(month.byra_name ? { byra_name: month.byra_name } : {}),
    unit_price_ore: USAGE_PRICES.bank_payment.unitPriceOre ?? 0,
    remaining_payments: Math.max(0, month.cap_payments - paymentsSent),
    payments_waiting: waiting,
    extra_payments: Math.max(0, paymentsSent - included),
    extra_accounts: Math.max(0, accountsUsed - BANK_ACCOUNTS_INCLUDED_PER_MONTH),
  }
}
