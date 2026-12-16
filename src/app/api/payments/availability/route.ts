import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getPaymentsReadiness } from '@/lib/payments/orders/availability'
import { loadInvoiceTakingProviders, type InvoiceTakingProvider } from '@/lib/payments/provider-handoffs'

/**
 * GET /api/payments/availability: can this company pay through the bank,
 * from which accounts, where its verification stands, and what stands
 * between it and a signed payment (readiness, lib/payments/orders/readiness).
 * payment_providers: the connected payment providers supplier invoices can be
 * handed over to, to be paid there; a failed read of them shows none.
 */
export const GET = withRouteContext('payments.availability', async (_request, { supabase, companyId, user, log }) => {
  const [readiness, paymentProviders] = await Promise.all([
    getPaymentsReadiness({ supabase, companyId, userId: user.id, log }),
    loadInvoiceTakingProviders(supabase, companyId).catch((error: unknown): InvoiceTakingProvider[] => {
      log.warn('payment providers read failed', { reason: error instanceof Error ? error.message : String(error) })
      return []
    }),
  ])
  return NextResponse.json({ data: { ...readiness, payment_providers: paymentProviders } })
})
