/**
 * The bank payment queue (payment_orders): each payment counts once, at the
 * order's date, and what it pays drops out of its own source:
 *
 *   - supplier_invoice: the invoice counts only for what no order covers
 *     (./invoices.ts payableFlows);
 *   - salary: the run's net pay counts only for what no order covers
 *     (./salary.ts);
 *   - skattekonto: the payment fills the skattekonto, so it covers the tax
 *     charges (./tax.ts), the way Hem's Betala row counts it
 *     (skattekontoPaymentsCovering: a draft nobody approved pays nothing, nor
 *     does a payment a stopped signing kept at the bank unsigned, and a
 *     signing nobody finished only for as long as it can still finish).
 *
 * An order still on its way counts on its requested date, or today when that
 * date has passed. An executed order has left the bank: it is in the opening
 * balance when the bank reported that balance after the execution, and
 * otherwise counts today. Either way it covers what it paid until the
 * settlement records the payment.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { addDaysIso } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { markMaybeSigned } from '@/lib/payments/orders/maybe-signed'
import {
  isSkattekontoPaymentUnderway,
  skattekontoPaymentsCovering,
  type SkattekontoCredit,
  type SkattekontoPaymentSigning,
} from '@/lib/payments/orders/skattekonto-underway'
import type { CashFlow, ForecastCaveat, ForecastWindow } from '../types'

/** From draft to accepted at the bank: the payment has not left yet. */
const LIVE_STATUSES = ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'] as const

export interface PaymentOrderRow {
  id: string
  purpose: 'supplier_invoice' | 'skattekonto' | 'salary' | string
  status: string
  amount: number | string
  currency: string
  requested_execution_date: string
  supplier_invoice_id: string | null
  salary_run_id: string | null
  cash_account_id: string | null
  payee_name: string | null
  reference: string | null
  executed_at: string | null
  matched_at: string | null
  /** With the signing's status, whether a stopped signing kept a skattekonto payment at the bank unsigned (isSkattekontoPaymentUnderway). */
  provider_payment_id: string | null
  /** When the bank last answered about it, and when it last did not find it (isNotFoundAtBank). */
  provider_status_at: string | null
  provider_not_found_at: string | null
  outcome_unknown_at: string | null
  batch_id: string | null
  /** The order's signing, for a skattekonto payment waiting for its BankID or kept by a signing that stopped (isSkattekontoPaymentUnderway). */
  signing: SkattekontoPaymentSigning | null
  /** It may be signed whatever the bank last said of it (markMaybeSigned). */
  maybe_signed?: boolean
}

export interface PaymentOrderCoverage {
  /** supplier_invoice_id -> what orders pay of it. */
  supplierInvoices: Map<string, number>
  /** salary_run_id -> what orders pay of its net. */
  salaryRuns: Map<string, number>
}

export interface PaymentOrdersResult {
  flows: CashFlow[]
  coverage: PaymentOrderCoverage
  /** The skattekonto payments to count against its charges, for ./tax.ts. */
  skattekontoOrders: PaymentOrderRow[]
  caveats: ForecastCaveat[]
}

function add(map: Map<string, number>, key: string | null, amount: number) {
  if (!key) return
  map.set(key, roundOre((map.get(key) ?? 0) + amount))
}

export function paymentOrderFlows(
  orders: readonly PaymentOrderRow[],
  window: ForecastWindow,
  /** cash_account_id -> when the bank reported the balance in the opening. */
  balanceTimes: ReadonlyMap<string, string>,
  nowMs: number = Date.now(),
): PaymentOrdersResult {
  const flows: CashFlow[] = []
  const coverage: PaymentOrderCoverage = { supplierInvoices: new Map(), salaryRuns: new Map() }
  const live = new Set<string>(LIVE_STATUSES)
  let foreign = 0

  for (const order of orders) {
    const executed = order.status === 'executed'
    if (!executed && !live.has(order.status)) continue
    // A settled supplier payment is recorded on the invoice: nothing left to
    // cover. A manual payment is booked when its debit is linked
    // (lib/payments/orders/manual-booking.ts), and an utlägg payment's claims
    // with it (lib/expenses/bank-payment-debit.ts), so the debit is in the books too.
    if (executed && (order.purpose === 'supplier_invoice' || order.purpose === 'manual' || order.purpose === 'expense_payout') && order.matched_at) continue
    if (!isLedgerCurrency(order.currency)) {
      foreign += 1
      continue
    }
    const amount = roundOre(Number(order.amount))
    if (!(amount > 0)) continue
    // A skattekonto draft nobody approved pays nothing, nor does a signing
    // nobody finished once it cannot, or a payment a stopped signing kept at
    // the bank unsigned (skattekonto-underway.ts).
    if (order.purpose === 'skattekonto' && !executed && !isSkattekontoPaymentUnderway(order, nowMs)) continue

    if (order.purpose === 'supplier_invoice') add(coverage.supplierInvoices, order.supplier_invoice_id, amount)
    if (order.purpose === 'salary') add(coverage.salaryRuns, order.salary_run_id, amount)

    let date: string | null
    if (executed) {
      const reported = order.cash_account_id ? balanceTimes.get(order.cash_account_id) : undefined
      if (reported) {
        date = order.executed_at && Date.parse(reported) >= Date.parse(order.executed_at) ? null : window.today
      } else {
        // No bank balance for the account: the opening is the booked one. A
        // salary payment's bank leg is in the run's voucher; a supplier or
        // skattekonto payment is booked only when its bank row is.
        date = order.purpose === 'salary' ? null : window.today
      }
    } else {
      date = order.requested_execution_date < window.today ? window.today : order.requested_execution_date
    }
    if (date === null || date > window.end) continue
    flows.push({
      date,
      direction: 'out',
      amount,
      kind: 'known',
      source: 'payment_order',
      estimate: false,
      counterparty: order.payee_name,
      reference: order.reference,
      ref: { type: 'payment_order', id: order.id },
      confidence: null,
    })
  }

  const caveats: ForecastCaveat[] = []
  if (foreign > 0) {
    caveats.push({
      code: 'FOREIGN_CURRENCY_PAYMENTS_LEFT_OUT',
      message_sv: `${foreign} betalning i annan valuta än SEK ingår inte i prognosen.`,
      message_en: `${foreign} payment(s) in a currency other than SEK are not in the forecast.`,
    })
  }
  return { flows, coverage, skattekontoOrders: orders.filter((o) => o.purpose === 'skattekonto'), caveats }
}

/**
 * What the skattekonto payments add to the saldo the charges are drawn from
 * (see skattekontoPaymentsCovering). Every payment on its way, whatever its
 * day: each is an outflow of its own here, so one that goes out after the
 * charge it pays late must still meet it, or the forecast counts it twice.
 */
export function skattekontoPaymentsInFlight(
  orders: readonly PaymentOrderRow[],
  snapshotFetchedAtMs: number | null,
  nowMs: number = Date.now(),
  credits: readonly SkattekontoCredit[] | null = null,
): number {
  return skattekontoPaymentsCovering(
    orders.filter((o) => isLedgerCurrency(o.currency)),
    null,
    snapshotFetchedAtMs,
    nowMs,
    credits,
  )
}

/** How far back an executed payment can still be missing from the opening balance or its settlement. */
const EXECUTED_LOOKBACK_DAYS = 14

export async function loadPaymentOrders(supabase: SupabaseClient, companyId: string, today: string): Promise<PaymentOrderRow[]> {
  const executedSince = `${addDaysIso(today, -EXECUTED_LOOKBACK_DAYS)}T00:00:00Z`
  const [liveRes, executedRes] = await Promise.all([
    supabase
      .from('payment_orders')
      .select(
        'id, purpose, status, amount, currency, requested_execution_date, supplier_invoice_id, salary_run_id, cash_account_id, payee_name, reference, executed_at, matched_at, provider_payment_id, provider_status_at, provider_not_found_at, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at, created_at)',
      )
      .eq('company_id', companyId)
      .in('status', [...LIVE_STATUSES])
      .order('requested_execution_date', { ascending: true })
      .limit(1000),
    // An executed payment older than this is in every balance and settled.
    supabase
      .from('payment_orders')
      .select(
        'id, purpose, status, amount, currency, requested_execution_date, supplier_invoice_id, salary_run_id, cash_account_id, payee_name, reference, executed_at, matched_at, provider_payment_id, outcome_unknown_at, batch_id',
      )
      .eq('company_id', companyId)
      .eq('status', 'executed')
      .gte('executed_at', executedSince)
      .order('requested_execution_date', { ascending: true })
      .limit(1000),
  ])
  for (const res of [liveRes, executedRes]) {
    if (res.error) throw Object.assign(new Error(`payment orders read failed: ${res.error.message}`), { code: res.error.code })
  }
  const live = await markMaybeSigned(supabase, companyId, liveRes.data ?? [])
  // An executed order's signing is over: only an order on its way reads it.
  return [...live, ...(executedRes.data ?? []).map((row) => ({ ...row, signing: null }))] as PaymentOrderRow[]
}
