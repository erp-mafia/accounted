/**
 * A day's payments that the bank debited as one row.
 *
 * Handelsbanken books every payment an account made on a day as one debit of
 * their sum ("INTERNET BET 1"). No single payment has that amount, so neither
 * ingest nor the status sync's sweep finds a debit for any of them, and the
 * paid invoices stay unpaid in the books.
 *
 * We know which payments the row holds: we sent them. They are stored as the
 * row's parts, each with the invoice it paid (applyTransactionSplit, as a
 * Bankgirot split is), and a person books them together from the row
 * (match_batch_allocate). Nothing is booked here.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { RunBudget } from '@/lib/api/run-budget'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { DEBIT_WINDOW_DAYS_AFTER, DEBIT_WINDOW_DAYS_BEFORE, debitInExecutionWindow } from '@/lib/dates/debit-window'
import { addDaysIso } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import type { Logger } from '@/lib/logger'
import { roundOre, sumOre } from '@/lib/money'
import { readRejectedSupplierInvoices } from '@/lib/reconciliation/rejected-pairs'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { matchTransactionBatch, type MatchBatchInput } from '@/lib/transactions/match-batch'
import { BANKGIRO_SPLIT_METHOD } from '@/lib/transactions/part-suggestions'
import { applyTransactionSplit } from '@/lib/transactions/parts-apply'
import type { Transaction } from '@/types'
import { OPEN_ORDER_LOOKBACK_DAYS, unbookedDebits } from './auto-settle'
import { carriesOwnEndToEndId, DEBIT_LINKABLE_ORDER_STATUSES, debitOfTransaction, orderDebitAmount } from './debit-match'
import { unpayableOrders } from './release'
import type { PaymentOrderRow } from './types'

/**
 * What one debit of these payments, all of one account and day, would move;
 * null when they are not two or more invoices in kronor. A day with a salary
 * or a tax payment in it is left to a person: the batch books invoices only.
 */
function dayDebitAmount(orders: readonly PaymentOrderRow[]): number | null {
  if (orders.length < 2) return null
  if (orders.some((order) => !order.supplier_invoice_id || !isLedgerCurrency(order.currency))) return null
  return sumOre(orders.map((order) => Number(order.amount)))
}

/**
 * Whether the debit can only be these payments: no other payment of the
 * account waits for its debit on their day (their sum is then not the day's),
 * and no other payment near it, nor another day's together, moves the same
 * amount. A payment settled already is no rival: it had its own debit, and
 * the bank may take some of a day's payments one by one and the rest as one
 * row.
 */
async function onlyTheseFit(writer: SupabaseClient, orders: readonly PaymentOrderRow[], debit: Transaction): Promise<boolean> {
  const { company_id: companyId, cash_account_id: accountId, requested_execution_date: day } = orders[0]
  const reach = DEBIT_WINDOW_DAYS_BEFORE + DEBIT_WINDOW_DAYS_AFTER
  const waiting = await fetchAllRows<PaymentOrderRow>(({ from, to }) =>
    writer
      .from('payment_orders')
      .select('*')
      .eq('company_id', companyId)
      .eq('cash_account_id', accountId)
      .in('status', [...DEBIT_LINKABLE_ORDER_STATUSES])
      .is('supplier_invoice_payment_id', null)
      .is('matched_transaction_id', null)
      .gte('requested_execution_date', addDaysIso(day, -reach))
      .lte('requested_execution_date', addDaysIso(day, reach))
      .order('id', { ascending: true })
      .range(from, to),
  )
  const own = new Set(orders.map((order) => order.id))
  const rivals = waiting.filter((order) => !own.has(order.id))
  if (rivals.some((order) => order.requested_execution_date === day)) return false
  const amounts = new Map<string, number[]>()
  for (const order of rivals) {
    if (!debitInExecutionWindow(debitOfTransaction(debit), order)) continue
    const date = order.requested_execution_date
    amounts.set(date, [...(amounts.get(date) ?? []), orderDebitAmount(order).amount])
  }
  const moved = roundOre(Math.abs(debit.amount))
  return ![...amounts.values()].some((ofDay) => ofDay.includes(moved) || sumOre(ofDay) === moved)
}

/**
 * Store the payments as the debit's parts. False, and nothing stored, when the
 * row carries a suggestion already (these parts from an earlier run, or a
 * verifikat), when the bank split it itself, when it may be other payments
 * (onlyTheseFit), when a person turned one of the invoices down for it, when
 * one is no longer owed, or when the batch a person would book them with
 * refuses them: one with no verifikat to clear under kontantmetoden, a row the
 * books explain already. Throws on a failed read or write.
 */
async function suggestDayDebit(writer: SupabaseClient, log: Logger, orders: PaymentOrderRow[], debit: Transaction): Promise<boolean> {
  const { company_id: companyId, user_id: userId } = orders[0]
  if (debit.potential_match_method === BANKGIRO_SPLIT_METHOD || debit.potential_journal_entry_id) return false
  const { data: stored, error } = await writer
    .from('bank_transaction_parts')
    .select('provider_part_id')
    .eq('company_id', companyId)
    .eq('transaction_id', debit.id)
  if (error) throw dbError(error, null)
  // These very payments on an unmarked row: a run that ended between the two writes. Written again.
  const ownIds = new Set<string | null>(orders.map((order) => order.end_to_end_id))
  if (((stored ?? []) as Array<{ provider_part_id: string | null }>).some((part) => !ownIds.has(part.provider_part_id))) return false
  if (!(await onlyTheseFit(writer, orders, debit))) return false

  const turnedDown = (await readRejectedSupplierInvoices(writer, companyId, [debit.id])).get(debit.id)
  if (orders.some((order) => turnedDown?.has(order.supplier_invoice_id as string))) return false
  if ((await unpayableOrders(writer, orders)).size > 0) return false
  // The batch's dry run reads and writes nothing. It leaves an invoice's
  // status to the booking, so that is asked above.
  const batch = await matchTransactionBatch(
    { supabase: writer, companyId, userId, log },
    debit.id,
    {
      allocations: orders.map((order) => ({
        kind: 'supplier_invoice',
        supplier_invoice_id: order.supplier_invoice_id,
        amount: roundOre(Number(order.amount)),
      })),
    } as MatchBatchInput,
    { dryRun: true },
  )
  if (!batch.ok && batch.error) throw dbError(batch.error, null)
  if (!batch.ok) return false

  const { complete } = await applyTransactionSplit(writer, {
    companyId,
    userId,
    tx: debit,
    parts: orders.map((order) => ({
      amount: -roundOre(Number(order.amount)),
      currency: order.currency,
      counterparty_name: order.payee_name,
      counterparty_org_number: null,
      counterparty_account: order.payee_bankgiro ?? order.payee_plusgiro ?? order.payee_iban,
      reference: order.reference_type === 'ocr' ? order.reference : null,
      invoice_numbers: [],
      message: order.reference_type === 'message' ? order.reference : null,
      provider_part_id: order.end_to_end_id,
    })),
    pools: null,
    suggestions: orders.map((order, index) => ({
      seq: index + 1,
      suggested_invoice_id: null,
      suggested_supplier_invoice_id: order.supplier_invoice_id,
      suggestion_reason: null,
    })),
  })
  return complete
}

/**
 * Every executed payment no debit has settled, by account and day, against the
 * one unbooked debit of the day's sum. Reads as far back as ingest does
 * (OPEN_ORDER_LOOKBACK_DAYS): such a row waits for a person however long that
 * takes. `deferred` counts the payments of the days the budget left for the
 * next run.
 */
export async function suggestDayDebits(
  writer: SupabaseClient,
  log: Logger,
  budget: RunBudget,
): Promise<{ suggested: number; deferred: number; errors: number }> {
  const result = { suggested: 0, deferred: 0, errors: 0 }
  const days = new Map<string, PaymentOrderRow[]>()
  try {
    const since = new Date(Date.now() - OPEN_ORDER_LOOKBACK_DAYS * 86_400_000).toISOString()
    // Every page: a day read in part has another sum.
    const orders = await fetchAllRows<PaymentOrderRow>(({ from, to }) =>
      writer
        .from('payment_orders')
        .select('*')
        .eq('status', 'executed')
        .is('supplier_invoice_payment_id', null)
        .is('matched_transaction_id', null)
        .not('provider_payment_id', 'is', null)
        .gte('executed_at', since)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const order of orders) {
      const day = `${order.company_id}:${order.cash_account_id}:${order.requested_execution_date}`
      days.set(day, [...(days.get(day) ?? []), order])
    }
  } catch (err) {
    log.error('executed payment orders could not be read for the days debited as one row', err as Error)
    return { ...result, errors: 1 }
  }

  for (const orders of days.values()) {
    const amount = dayDebitAmount(orders)
    if (amount === null) continue
    if (!budget.allows()) {
      result.deferred += orders.length
      continue
    }
    try {
      const rows = await unbookedDebits(writer, orders[0], { amount, currency: orders[0].currency })
      const debits = rows.filter((row) => debitInExecutionWindow(debitOfTransaction(row), orders[0]) && !carriesOwnEndToEndId(debitOfTransaction(row)))
      if (debits.length !== 1 || !(await suggestDayDebit(writer, log, orders, debits[0]))) continue
      result.suggested += 1
      log.info('payments the bank debited as one row suggested as its parts', { transactionId: debits[0].id, payments: orders.length })
    } catch (err) {
      result.errors += 1
      log.warn('day debit sweep failed for one day', { orderId: orders[0].id, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return result
}
