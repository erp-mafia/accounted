import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExplainableJournalEntry } from '@/lib/core/bookkeeping/journal-entry-references'
import { isMalformedEuVatNumber } from '@/lib/invariants/vat-number'
import {
  filedCountryCode,
  getEuSaleBuyersForEntries,
  normalizeVatNumber,
  survivingCustomers,
} from '@/lib/reports/periodisk-sammanstallning'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { isEuTradeVatPrefix, vatPrefixForCountry } from '@/lib/vat/country-codes'
import type { EuBuyer } from './classify'
import type { SaleInvoice } from './sales'
import type { BuyerNumberProblem } from './types'

/**
 * Who a sale from the country to another EU country is listed under. The
 * buyer is found as for the periodisk sammanställning: through the invoice
 * behind the verifikat, a storno and a rättelse included, else the customer a
 * person named on it. The number is checked against another rule: sent from
 * the Netherlands, a Swedish buyer is one in another EU country and a Dutch
 * one is not.
 */

interface CustomerCard {
  id: string
  name: string
  country: string | null
  vat_number: string | null
}

function numberProblem(number: string, code: string, registrationCountry: string): BuyerNumberProblem | null {
  if (!number) return 'missing'
  const otherEuCountry = code !== vatPrefixForCountry(registrationCountry) && (code === 'SE' || isEuTradeVatPrefix(code))
  if (!otherEuCountry) return 'not_other_eu_country'
  return isMalformedEuVatNumber(code + number) ? 'malformed' : null
}

/** The card's buyer as the country's list writes it: the number with its prefix, and what is wrong with it. */
export function euBuyerOf(card: CustomerCard, registrationCountry: string): EuBuyer {
  const raw = card.vat_number?.trim() ?? ''
  const code = filedCountryCode(raw, (card.country ?? '').trim().toUpperCase())
  const number = normalizeVatNumber(raw)
  return {
    customer_id: card.id,
    name: card.name,
    vat_number: number ? code + number : null,
    problem: numberProblem(number, code, registrationCountry),
  }
}

export async function euBuyersByEntry(
  supabase: SupabaseClient,
  companyId: string,
  registrationCountry: string,
  entries: readonly (ExplainableJournalEntry & { reverses_id: string | null; correction_of_id: string | null })[],
  invoicesOf: ReadonlyMap<string, readonly SaleInvoice[]>,
): Promise<Map<string, EuBuyer>> {
  if (entries.length === 0) return new Map()
  const named = await getEuSaleBuyersForEntries(supabase, companyId, entries.filter((entry) => !invoicesOf.has(entry.id)), entries)

  const cardOf = new Map<string, string>()
  for (const entry of entries) {
    // Invoices to different buyers on one verifikat: nothing says whose the amount is.
    const customers = new Set((invoicesOf.get(entry.id) ?? []).map((invoice) => invoice.customer_id))
    const [customer] = customers.size === 1 ? customers : [named.get(entry.id) ?? null]
    if (customer) cardOf.set(entry.id, customer)
  }

  const survivorOf = await survivingCustomers(supabase, companyId, new Set(cardOf.values()))
  const cards = new Map<string, CustomerCard>()
  for (const ids of chunk([...new Set([...survivorOf.values()].filter((id) => id !== null))], ID_READ_CHUNK)) {
    const customers = await fetchAllRows<CustomerCard>(({ from, to }) =>
      supabase.from('customers').select('id, name, country, vat_number')
        .eq('company_id', companyId).in('id', ids)
        .order('id', { ascending: true }).range(from, to),
    )
    for (const customer of customers) cards.set(customer.id, customer)
  }

  const buyers = new Map<string, EuBuyer>()
  for (const [entryId, customerId] of cardOf) {
    const card = cards.get(survivorOf.get(customerId) ?? '')
    if (card) buyers.set(entryId, euBuyerOf(card, registrationCountry))
  }
  return buyers
}
