/**
 * Where a company's offert (quote) series stands, for the settings check of
 * a new next_quote_number.
 *
 * generate_quote_number hands out OF- and company_settings.next_quote_number
 * and steps the counter without looking at the quotes. A counter set onto or
 * under a number the series already has would give the next quote a number
 * that is taken (trg_invoices_number_value_unique refuses it, so the quote
 * cannot be created) or restart the series under it. The settings save
 * refuses such a counter with the number to use, the same check the invoice
 * series has (lib/company/invoice-number-series.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { QUOTE_NUMBER_PREFIX, formatQuoteNumber, quoteSeriesNumberOf } from '@/lib/company/quote-number-format'

/**
 * The highest value in the company's OF- series, or null when it has none.
 * Every number of the company counts, whatever its document type: the
 * uniqueness trigger compares them all. Throws the database error when the
 * read fails, so a check fails closed.
 */
export async function readHighestQuoteNumber(supabase: SupabaseClient, companyId: string): Promise<number | null> {
  const rows = await fetchAllRows<{ id: string; invoice_number: string | null }>(({ from, to }) =>
    supabase
      .from('invoices')
      .select('id, invoice_number')
      .eq('company_id', companyId)
      .like('invoice_number', `${QUOTE_NUMBER_PREFIX}%`)
      .order('id')
      .range(from, to),
  )
  let highest: number | null = null
  for (const row of rows) {
    const value = quoteSeriesNumberOf(row.invoice_number)
    if (value !== null && (highest === null || value > highest)) highest = value
  }
  return highest
}

/** The numbers a "quote series is behind" sentence names. */
export interface QuoteSeriesBehind {
  highest_number: number
  first_allowed: number
}

/** Why a next quote number cannot be chosen, and what to set instead, in both languages. */
export function quoteSeriesBehindMessages(series: QuoteSeriesBehind): { sv: string; en: string } {
  const highest = formatQuoteNumber(series.highest_number)
  return {
    sv:
      `Det finns redan offerter med nummer upp till ${highest}. ` +
      `Ställ in Nästa offertnummer på ${series.first_allowed} eller högre under Inställningar > Fakturor.`,
    en:
      `The quote series already has numbers up to ${highest}. ` +
      `Set next_quote_number to ${series.first_allowed} or higher.`,
  }
}
