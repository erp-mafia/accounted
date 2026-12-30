/**
 * What is left in the bank after the payments the company already knows it
 * must make, through the end of next month: Hem's facts line and the
 * breakdown behind it.
 *
 * Read through the forecast's own flow assembly (collectForecastFlows with
 * knownOutflowsOnly), so the bank balance is the forecast's opening and every
 * payment counts exactly as the Likviditetsprognos counts it, each krona once.
 * Of those flows only the known payments are kept: money leaving the bank
 * that a document or register states, at an amount that is not an estimate
 * (kind 'known', estimate false). Those are open supplier invoices, the
 * payment queue, calculated salary runs, F-skatt, the VAT of every period
 * that has ended (filed or not), a filed AGI and Skatteverket's own debits.
 * The VAT of the period still running, a salary month without a run, a draft
 * run and every incoming payment are not counted. A supplier invoice past its
 * due date is counted: the forecast lists it apart because nothing says which
 * day it is paid, but it is owed.
 *
 * Absent (null) when there is no balance to start from, when a source could
 * not be read, or when the deadline list shows moms due for a räkenskapsår
 * the books do not hold: a figure with a part missing is not shown.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { collectForecastFlows } from './build'
import { addMonths, dayInMonth, monthOf } from './calendar'
import { openingState } from './report-view'
import type { CashFlow, CashFlowSource, ForecastOpening, ForecastWindow, OverduePayable } from './types'

/** The last day counted: the last day of the month after today's. */
export function knownPaymentsThrough(today: string): string {
  return dayInMonth(addMonths(monthOf(today), 1), 31)
}

/**
 * A payment the company already knows it must make: money out, stated by a
 * document or register, at an amount that is not estimated. The forecast tags
 * the VAT of an ended period known (filed or not) and the running period's an
 * estimate (adapters/tax.ts taxCharges), so this reads the tags and nothing else.
 */
export function isKnownPayment(flow: Pick<CashFlow, 'direction' | 'kind' | 'estimate'>): boolean {
  return flow.direction === 'out' && flow.kind === 'known' && !flow.estimate
}

/** The breakdown's rows, in the order they are listed. */
export const KNOWN_PAYMENT_GROUPS = ['vat', 'supplier_invoices', 'salary', 'tax', 'payment_orders'] as const
export type KnownPaymentGroup = (typeof KNOWN_PAYMENT_GROUPS)[number]

/** The row each source's known payments go to; null for a source that never has one (money in, estimates, forecast rows). */
const GROUP_OF_SOURCE: Record<CashFlowSource, KnownPaymentGroup | null> = {
  customer_invoice: null,
  supplier_invoice: 'supplier_invoices',
  payment_order: 'payment_orders',
  salary_run: 'salary',
  salary_estimate: null,
  skattekonto: 'tax',
  vat: 'vat',
  agi: 'tax',
  f_skatt: 'tax',
  recurring_invoice: null,
  forecast_row: null,
}

/** Rows that sum their invoices or payments whatever the day; every other group gets a row per day. */
const COUNTED_GROUPS: ReadonlySet<KnownPaymentGroup> = new Set(['supplier_invoices', 'payment_orders'])

export interface KnownPaymentRow {
  group: KnownPaymentGroup
  /** The day the money leaves, for a dated row (VAT, salary, taxes); null for a counted one. */
  date: string | null
  /** The VAT period a VAT row pays (2026-Q4, 2026-10, as the deadline names it); null for every other row. */
  period: string | null
  /** How many invoices or payments a counted row sums; null for a dated one. */
  count: number | null
  /** SEK, > 0. */
  amount: number
}

/** What one group's payments take from the bank on one day. */
export interface KnownPaymentStep {
  date: string
  group: KnownPaymentGroup
  /** SEK, > 0. */
  amount: number
}

export interface LeftAfterKnownPayments {
  /** The last day counted, inclusive. */
  through: string
  /** The forecast's opening: what the banks reported, or the booked balance when no bank reports one. */
  bank: {
    amount: number
    source: 'bank' | 'booked'
    /** The day (Stockholm) the bank reported it, the oldest when several did; null for a booked balance. */
    reported_on: string | null
    /** The bank's balance is older than the forecast calls fresh (openingState). */
    stale: boolean
    /** The accounts the banks reported on (cash_accounts ids); none for a booked balance. */
    account_ids: string[]
  }
  payments: KnownPaymentRow[]
  /**
   * The same payments by the day the money leaves, one per group and day, for
   * the course of the balance; they sum to what `payments` sums to. A supplier
   * invoice past its due date is owed now, so it leaves today.
   */
  steps: KnownPaymentStep[]
  /** The bank balance less every known payment; negative when they are more than the bank holds. */
  left: number
}

/**
 * The balance to start from as it is shown, or null when there is none. A
 * booked balance of exactly nothing is none: no bank reports one and the books
 * hold nothing on a bank account.
 */
export function openingBank(opening: ForecastOpening): LeftAfterKnownPayments['bank'] | null {
  const state = openingState(opening)
  if (state === 'unknown' || (state === 'booked' && opening.amount === 0)) return null
  return {
    amount: opening.amount,
    source: state === 'booked' ? 'booked' : 'bank',
    reported_on: state !== 'booked' && opening.as_of ? todayIsoStockholm(new Date(opening.as_of)) : null,
    stale: state === 'bank_stale',
    account_ids: opening.accounts.flatMap((account) => account.cash_account_id ?? []),
  }
}

export function leftAfterKnownPayments(input: {
  window: ForecastWindow
  opening: ForecastOpening
  flows: readonly CashFlow[]
  overduePayables: readonly Pick<OverduePayable, 'amount'>[]
  complete: boolean
}): LeftAfterKnownPayments | null {
  const { window, opening } = input
  if (!input.complete) return null
  const bank = openingBank(opening)
  if (!bank) return null

  const rows = new Map<string, KnownPaymentRow>()
  const steps = new Map<string, KnownPaymentStep>()
  const add = (group: KnownPaymentGroup, date: string, amount: number, period: string | null = null) => {
    const step = steps.get(`${date}:${group}`) ?? { date, group, amount: 0 }
    step.amount = roundOre(step.amount + amount)
    steps.set(`${date}:${group}`, step)
    const counted = COUNTED_GROUPS.has(group)
    const key = counted ? group : `${group}:${date}:${period ?? ''}`
    const row = rows.get(key) ?? { group, date: counted ? null : date, period, count: counted ? 0 : null, amount: 0 }
    row.amount = roundOre(row.amount + amount)
    if (row.count !== null) row.count += 1
    rows.set(key, row)
  }
  for (const flow of input.flows) {
    if (!isKnownPayment(flow) || !(flow.amount > 0) || flow.date < window.today || flow.date > window.end) continue
    const group = GROUP_OF_SOURCE[flow.source]
    if (group) add(group, flow.date, flow.amount, group === 'vat' ? flow.reference : null)
  }
  for (const invoice of input.overduePayables) {
    if (invoice.amount > 0) add('supplier_invoices', window.today, invoice.amount)
  }

  const byGroup = (a: { group: KnownPaymentGroup }, b: { group: KnownPaymentGroup }) =>
    KNOWN_PAYMENT_GROUPS.indexOf(a.group) - KNOWN_PAYMENT_GROUPS.indexOf(b.group)
  const payments = [...rows.values()].sort((a, b) => byGroup(a, b) || (a.date ?? '').localeCompare(b.date ?? ''))
  return {
    through: window.end,
    bank,
    payments,
    steps: [...steps.values()].sort((a, b) => a.date.localeCompare(b.date) || byGroup(a, b)),
    left: roundOre(opening.amount - payments.reduce((sum, p) => sum + p.amount, 0)),
  }
}

/** Reads the known payments through the end of next month and answers what is left; null when the line has nothing true to say. */
export async function loadLeftAfterKnownPayments(
  supabase: SupabaseClient,
  companyId: string,
  today: string,
): Promise<LeftAfterKnownPayments | null> {
  const window: ForecastWindow = { today, end: knownPaymentsThrough(today) }
  const collected = await collectForecastFlows(supabase, companyId, window, { knownOutflowsOnly: true })
  return leftAfterKnownPayments({
    window,
    opening: collected.opening,
    flows: collected.flows,
    overduePayables: collected.overduePayables,
    complete: collected.complete && !collected.caveats.some((c) => c.code === 'VAT_YEAR_NOT_IN_BOOKS'),
  })
}
