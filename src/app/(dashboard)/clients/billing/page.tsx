import { redirect } from 'next/navigation'
import { byraBillingHref } from '@/lib/byra-billing/page-open'

/**
 * The byrå's Betalning page lived here; it is a section of the byrå's
 * settings now. This address keeps answering, with its query (Stripe
 * Checkout's ?access=paid), because mails and open Stripe sessions point at
 * it.
 */
export default async function ClientsBillingRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams
  const query: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    const first = Array.isArray(value) ? value[0] : value
    if (first !== undefined) query[key] = first
  }
  redirect(byraBillingHref(query))
}
