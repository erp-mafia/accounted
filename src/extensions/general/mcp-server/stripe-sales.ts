import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { dbError } from '@/lib/errors/db-error'
import { STRIPE_IMPORT_SOURCE } from '@/extensions/general/stripe/lib/transaction-sync'
import type { Transaction } from '@/types'

/**
 * A Stripe sale in gnubok_suggest_categories.
 *
 * The Stripe feed brings each card payment onto the Stripe balance as a row
 * of its own with the gross amount, the payer's name and the buyer's two
 * countries when Stripe states them (billing_country, card_country, kept
 * apart), and no moms (stripe/lib/transaction-sync.ts). No rule,
 * history or learned counterpart matches such a row, so it was listed as
 * having no signal at all, and an agent filled the gap with 25 % Swedish
 * moms, which is wrong for a sale to another EU country or outside the EU.
 *
 * The row now carries what the product does know: it is a Stripe sale,
 * Stripe sales are booked as one samlingsverifikat per day through
 * gnubok_bulk_book_transactions (the bookkeep skill), the verifikat that
 * booked the company's latest Stripe sale, and where the moms comes from.
 * It names no account and no rate, and it books nothing.
 */

/** The proposal id a Stripe sale carries. */
export const STRIPE_DAILY_SALES_PROPOSAL_ID = 'stripe_daily_sales'

/** The hint on that proposal: where the moms of a Stripe sale comes from (MCP, Swedish like `why`). */
export const STRIPE_SALE_VAT_HINT =
  'Raden har ingen moms. Köparens länder står på raden när Stripe angav dem, var för sig: billing_country (fakturaadressens land) och card_country (kortets land); säger de olika, säg det till användaren innan momsen väljs. Momsen beror på vad som sålts och på köparen (land, företag eller privatperson): ta den ur Stripes rapport för dagen och avgör den med horizontal/swedish-vat. Anta aldrig 25 % svensk moms; saknas rapporten, be användaren om den.'

/** The proposal id every row of a Managed Payments sale carries. */
export const STRIPE_MANAGED_PAYMENTS_PROPOSAL_ID = 'stripe_managed_payments'

/**
 * The hint on that proposal (MCP, Swedish like `why`). Stripe Managed
 * Payments makes Stripe ("Sold through Link") the seller to the end
 * customer: Stripe collects the end customer's moms and pays it on itself
 * (Stripe's docs), and the company's sale is not the end customer's
 * purchase. The buyer's countries on the row are the end customer's, so a
 * moms chosen from them would be counted a second time beside Stripe's. How
 * the company books such a sale, the tax row and Stripe's fee (which here
 * holds Stripe's Managed Payments fee) is not decided in Accounted: the hint
 * says so and names who decides, never an account or a rate.
 */
export const STRIPE_MANAGED_PAYMENTS_HINT =
  'Raden hör till en försäljning via Stripe Managed Payments: Stripe (Link) är säljaren mot slutkunden och tar ut och redovisar slutkundens moms i de länder Stripe täcker. billing_country och card_country är slutkundens länder, inte bolagets köpare: välj aldrig moms utifrån dem. Momsen Stripe tog ut står på en egen rad (Moms som Stripe redovisar), och avgiftsraden innehåller Stripes Managed Payments-avgift. Hur försäljningen, momsraden och avgiften bokförs är inte bestämt i Accounted: fråga användaren, eller deras redovisningskonsult, innan något bokförs.'

/** The one proposal a Managed Payments row carries: ask the user, never a booking. */
export function stripeManagedPaymentsProposal(): Record<string, unknown> {
  return {
    id: STRIPE_MANAGED_PAYMENTS_PROPOSAL_ID,
    source: 'stripe_feed',
    label: 'Stripe Managed Payments: fråga användaren hur raden bokförs',
    why: 'En rad från en försäljning via Stripe Managed Payments, där Stripe är säljaren mot slutkunden och sköter slutkundens moms.',
    hint: STRIPE_MANAGED_PAYMENTS_HINT,
    books_without_review: false,
  }
}

/** A sale on the Stripe balance: a card payment from the Stripe feed, money in. */
export function isStripeSaleRow(tx: Pick<Transaction, 'import_source' | 'transaction_method' | 'amount'>): boolean {
  return tx.import_source === STRIPE_IMPORT_SOURCE && tx.transaction_method === 'card' && Number(tx.amount) > 0
}

export interface StripeSalesVoucher {
  journal_entry_id: string
  /** "A12" when the verifikat has a number, else null. */
  voucher: string | null
  entry_date: string
}

/**
 * The posted verifikat that booked the company's latest booked Stripe sale,
 * or null when no Stripe sale is booked yet. One read.
 */
export async function latestStripeSalesVoucher(
  supabase: SupabaseClient,
  companyId: string,
): Promise<StripeSalesVoucher | null> {
  const { data, error } = await supabase
    .from('transactions')
    .select('journal_entry:journal_entries!journal_entry_id(id, voucher_series, voucher_number, entry_date, status)')
    .eq('company_id', companyId)
    .eq('import_source', STRIPE_IMPORT_SOURCE)
    .eq('transaction_method', 'card')
    .gt('amount', 0)
    .not('journal_entry_id', 'is', null)
    .order('date', { ascending: false })
    .limit(1)
  if (error) throw dbError(error)
  const entry = ((data ?? []) as unknown as Array<{
    journal_entry: { id: string; voucher_series: string | null; voucher_number: number | null; entry_date: string; status: string } | null
  }>)[0]?.journal_entry
  if (!entry || entry.status !== 'posted') return null
  return {
    journal_entry_id: entry.id,
    voucher: entry.voucher_number ? formatVoucher(entry) : null,
    entry_date: entry.entry_date,
  }
}

/** The proposal a Stripe sale leads with: how such rows are booked, never a booking of its own. */
export function stripeDailySalesProposal(example: StripeSalesVoucher | null): Record<string, unknown> {
  const latest = example
    ? ` Senast bokförda Stripe-försäljning: ${example.voucher ? `verifikat ${example.voucher}` : 'verifikatet'} (${example.entry_date}).`
    : ''
  return {
    id: STRIPE_DAILY_SALES_PROPOSAL_ID,
    source: 'stripe_feed',
    label: 'Stripe-försäljning: en samlingsverifikat per dag',
    why: `En försäljning via Stripe på Stripe-saldot. Stripe-försäljning bokförs som en samlingsverifikat per dag: dagens alla försäljningsrader i ett anrop till gnubok_bulk_book_transactions.${latest}`,
    hint: STRIPE_SALE_VAT_HINT,
    books_without_review: false,
    ...(example ? { example_voucher: example } : {}),
  }
}
