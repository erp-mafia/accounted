/**
 * Payments abroad: a supplier invoice in another currency, paid from the
 * company's SEK account under the payment provider's currency exchange quote
 * (the cross-border product).
 *
 * The order carries the invoice's currency and amount (what the supplier
 * receives) and the supplier's IBAN and BIC, approved by a person like any
 * other account. The quote is asked for right before the payment is created
 * at the bank, in the same request as the BankID that signs it: the provider
 * voids a quote whose payment is not signed within an hour. The quote stays
 * on the order (fx_*): the debit match settles the order against its total,
 * and the booking puts its fee on the bank fee account.
 *
 * The supplier's bank name and postal address, which the product requires
 * besides the account, are read from the supplier card when the payment is
 * sent; the account itself must still be the one a person approved.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { OperationOutcome } from '@/lib/operations/types'
import { PaymentProviderError, type FxQuote, type PaymentInitiationProvider, type PaymentPartyContext } from '@/lib/payments/initiation/provider'
import { resolveForeignPayee, type ForeignPayee } from '@/lib/payments/supplier-payee'
import type { PaymentOrderRow } from './types'

/** A payment abroad: an order in another currency than the account it is paid from. */
export function isAbroadOrder(order: Pick<PaymentOrderRow, 'currency' | 'debtor_snapshot'>): boolean {
  return order.currency.toUpperCase() !== (order.debtor_snapshot?.currency ?? 'SEK').toUpperCase()
}

/**
 * How long after its quote a payment abroad may still be signed here. The
 * provider voids the quote after an hour; five minutes are left for the
 * BankID itself.
 */
export const ABROAD_QUOTE_SIGN_WITHIN_MINUTES = 55

/** Whether a payment abroad can no longer be signed under its quote (none, or asked too long ago). */
export function abroadQuoteLapsed(order: Pick<PaymentOrderRow, 'currency' | 'debtor_snapshot' | 'fx_quoted_at'>, now: number): boolean {
  if (!isAbroadOrder(order)) return false
  const at = order.fx_quoted_at ? Date.parse(order.fx_quoted_at) : Number.NaN
  return !Number.isFinite(at) || now - at >= ABROAD_QUOTE_SIGN_WITHIN_MINUTES * 60_000
}

/**
 * The payee abroad of each order, from its supplier card as it stands now.
 * Refused when the card lacks what the product needs
 * (PAYMENT_ABROAD_PAYEE_INCOMPLETE) or no longer holds the account the
 * order was approved for (PAYMENT_ABROAD_PAYEE_CHANGED): the money goes to
 * the account a person approved, or nowhere.
 */
export async function loadAbroadPayees(
  supabase: SupabaseClient,
  companyId: string,
  orders: readonly PaymentOrderRow[],
): Promise<{ ok: true; payees: Map<string, ForeignPayee> } | { ok: false; outcome: OperationOutcome<never> }> {
  const abroad = orders.filter(isAbroadOrder)
  const payees = new Map<string, ForeignPayee>()
  if (abroad.length === 0) return { ok: true, payees }
  const invoiceIds = [...new Set(abroad.map((o) => o.supplier_invoice_id).filter((id): id is string => Boolean(id)))]
  const { data: invoiceData, error: invoiceError } = await supabase
    .from('supplier_invoices')
    .select('id, supplier_id')
    .eq('company_id', companyId)
    .in('id', invoiceIds)
  if (invoiceError) throw invoiceError
  const supplierOf = new Map(((invoiceData ?? []) as Array<{ id: string; supplier_id: string }>).map((i) => [i.id, i.supplier_id]))
  const supplierIds = [...new Set(supplierOf.values())]
  const { data: supplierData, error: supplierError } = supplierIds.length
    ? await supabase
        .from('suppliers')
        .select('id, iban, bic, bank_name, address_line1, address_line2, postal_code, city, country')
        .eq('company_id', companyId)
        .in('id', supplierIds)
    : { data: [], error: null }
  if (supplierError) throw supplierError
  const cards = new Map(((supplierData ?? []) as Array<{ id: string } & Parameters<typeof resolveForeignPayee>[0]>).map((s) => [s.id, s]))

  for (const order of abroad) {
    const card = order.supplier_invoice_id ? cards.get(supplierOf.get(order.supplier_invoice_id) ?? '') : undefined
    const resolved = card ? resolveForeignPayee(card) : null
    if (!resolved || !resolved.ok) {
      return {
        ok: false,
        outcome: { ok: false, code: 'PAYMENT_ABROAD_PAYEE_INCOMPLETE', details: { payment_order_id: order.id, missing: resolved && !resolved.ok ? resolved.missing : [] } },
      }
    }
    if (resolved.payee.iban !== (order.payee_iban ?? '').replace(/\s+/g, '').toUpperCase() || resolved.payee.bic !== (order.payee_bic ?? '').toUpperCase()) {
      return { ok: false, outcome: { ok: false, code: 'PAYMENT_ABROAD_PAYEE_CHANGED', details: { payment_order_id: order.id } } }
    }
    payees.set(order.id, resolved.payee)
  }
  return { ok: true, payees }
}

/**
 * The provider's codes for a quote it will never give: a currency it does not
 * pay to the payee's country (FX_PAIR_UNSUPPORTED, Connect's name for the
 * provider's "is not supported"), or a country it does not pay to at all.
 * Asking again does not help: the person pays in the online bank.
 */
const QUOTE_NEVER_GIVEN: ReadonlySet<string> = new Set(['FX_PAIR_UNSUPPORTED', 'DESTINATION_COUNTRY_NOT_SUPPORTED'])

/** Why a quote failed, as the person is told: never possible, or not now. */
export function quoteFailureCode(error: unknown): 'PAYMENT_ABROAD_CURRENCY_UNSUPPORTED' | 'PAYMENT_ABROAD_QUOTE_FAILED' {
  return error instanceof PaymentProviderError && QUOTE_NEVER_GIVEN.has(error.code) ? 'PAYMENT_ABROAD_CURRENCY_UNSUPPORTED' : 'PAYMENT_ABROAD_QUOTE_FAILED'
}

/**
 * Asks the provider for the quote of one payment abroad and keeps it on the
 * order (fx_*), before the payment is created under it. The order is
 * written only while it is still this signing's and being sent; a quote that
 * cannot be kept is not used.
 */
export async function quoteAbroadOrder(
  writer: SupabaseClient,
  args: { companyId: string; batchId: string; log: Logger },
  provider: PaymentInitiationProvider,
  party: PaymentPartyContext,
  order: PaymentOrderRow,
  payee: ForeignPayee,
): Promise<{ ok: true; quote: FxQuote } | { ok: false; code: string; error?: unknown }> {
  let quote: FxQuote
  try {
    quote = await provider.createFxQuote(party, {
      sourceCurrency: (order.debtor_snapshot.currency ?? 'SEK').toUpperCase(),
      targetCurrency: order.currency.toUpperCase(),
      // Where the money goes: the payee account's country.
      countryCode: payee.iban.slice(0, 2),
      amount: Number(order.amount),
      requestedExecutionDate: order.requested_execution_date,
    })
  } catch (error) {
    const code = quoteFailureCode(error)
    args.log.warn('currency exchange quote for a payment abroad failed', { orderId: order.id, code })
    return { ok: false, code, error }
  }
  const quotedAt = new Date().toISOString()
  const { data, error } = await writer
    .from('payment_orders')
    .update({
      fx_quote_id: quote.fxQuoteId,
      fx_rate: quote.fxRate,
      fx_fee: quote.fee,
      fx_total_amount: quote.totalAmount,
      fx_quoted_at: quotedAt,
    })
    .eq('id', order.id)
    .eq('company_id', args.companyId)
    .eq('batch_id', args.batchId)
    .eq('status', 'submitted')
    .is('provider_payment_id', null)
    .select('id')
  if (error || (data ?? []).length !== 1) {
    args.log.warn('currency exchange quote could not be kept on its order', { orderId: order.id })
    return { ok: false, code: 'PAYMENT_ABROAD_QUOTE_FAILED' }
  }
  order.fx_quote_id = quote.fxQuoteId
  order.fx_rate = quote.fxRate
  order.fx_fee = quote.fee
  order.fx_total_amount = quote.totalAmount
  order.fx_quoted_at = quotedAt
  return { ok: true, quote }
}
