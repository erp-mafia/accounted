import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { outsideScopeLineRefusal } from '@/lib/invoices/vat-rules'
import { normalizeCountryCode } from '@/lib/vat/country-codes'
import type { CustomerType } from '@/types'

const log = createLogger('invoices/small-business-exemption')

/**
 * Whether a company that is not VAT-registered applies the small-business
 * exemption of ML 18 kap. (company_settings.vat_small_business_exemption),
 * for the invoice paths that read vat_registered on its own and need this
 * beside it. It decides only the VAT notice the invoice carries
 * (deriveInvoiceVatHeader), never an amount or a booking.
 *
 * false when the column is not there yet: Vercel serves this code up to a few
 * hours before CI applies its migration, and an invoice written meanwhile
 * keeps the generic notice it had before. Any other failed read is logged
 * and reads false for the same reason.
 */
export async function readSmallBusinessExemption(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('vat_small_business_exemption')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    if (!isMissingColumnError(error)) log.warn('small-business exemption read failed', { companyId, error })
    return false
  }
  return (data as { vat_small_business_exemption?: boolean | null } | null)?.vat_small_business_exemption === true
}

/** The buyer facts the exemption reads: who it is and where. */
export type SmallBusinessBuyer = { customer_type: CustomerType; country?: string | null }

/**
 * Whether an invoice of a company that is not VAT-registered refers to the
 * small-business exemption (ML 18 kap. 4 §): the company applies it, the
 * buyer is in Sweden, and a line is a supply.
 *
 *  - The buyer in Sweden: 18 kap. 4 § exempts supplies within Sweden. A buyer
 *    abroad may be supplied there instead (a service to a business is supplied
 *    where the buyer is established, 6 kap. 33 §), and whether such a seller
 *    must register then is not settled here, so that invoice keeps the
 *    generic line. A buyer with no country stated is in Sweden when it is a
 *    private person or a Swedish business.
 *  - A supply: lines that all book interest income (a räntefaktura's
 *    dröjsmålsränta, outsideScopeLineRefusal) are no supply (ML 8 kap.
 *    2-3 §§), so 18 kap. 4 § does not exempt them.
 */
export function smallBusinessExemptionApplies(
  exemption: boolean,
  customer: SmallBusinessBuyer,
  items: ReadonlyArray<{ line_type?: string | null; revenue_account?: string | null }>,
): boolean {
  return exemption && buyerInSweden(customer) && outsideScopeLineRefusal(items) !== null
}

function buyerInSweden(customer: SmallBusinessBuyer): boolean {
  const country = normalizeCountryCode(customer.country)
  if (country) return country === 'SE'
  return customer.customer_type === 'individual' || customer.customer_type === 'swedish_business'
}
