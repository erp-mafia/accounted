/**
 * The customer every självfaktura the company has registered so far came from.
 *
 * Many companies that get självfakturor get them from one party only: the
 * platform or the agency they sell through. The register then says who issued
 * the next one when the document does not (the self-billing form opened from
 * the Inkorg proposes it, components/invoices/editor/self-billed-reading.ts).
 */
import type { SupabaseDataClient } from '@/lib/supabase/data-client'

/**
 * That customer's id, or null when the company has registered no självfaktura
 * yet or has had them from more than one. Every registered one counts, also
 * one that was credited later, and one whose customer is deleted counts as
 * from somebody else. Null as well when the invoices could not be read: it is
 * only a proposal, and without it the person picks the customer.
 */
export async function onlySelfBillingCustomerId(supabase: SupabaseDataClient, companyId: string): Promise<string | null> {
  // The first and the last of them in order of customer: the same customer at
  // both ends is the only one there is. A deleted customer sorts last.
  const end = (first: boolean) =>
    supabase
      .from('invoices')
      .select('customer_id')
      .eq('company_id', companyId)
      .eq('is_self_billed', true)
      .order('customer_id', { ascending: first, nullsFirst: !first })
      .limit(1)
      .maybeSingle()
  const [first, last] = await Promise.all([end(true), end(false)])
  if (first.error || last.error) return null
  const customerId = (first.data as { customer_id: string | null } | null)?.customer_id ?? null
  return customerId === ((last.data as { customer_id: string | null } | null)?.customer_id ?? null) ? customerId : null
}
