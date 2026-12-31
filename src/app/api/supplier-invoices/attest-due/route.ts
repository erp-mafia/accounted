import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { listSupplierInvoiceAttestsDue } from '@/lib/worklist/categories'

/**
 * GET /api/supplier-invoices/attest-due
 * The supplier invoices that wait for the signed-in person's attest, soonest
 * due first: Hem's own rows (listSupplierInvoiceAttestsDue), for the Inkorg's
 * Attestera. Empty without an attest policy, and for someone it does not
 * name. Read only, and open to a viewer: the policy may name one.
 */
export const GET = withRouteContext('supplier_invoice.attest_due', async (_request, { supabase, companyId, user }) =>
  NextResponse.json({ data: await listSupplierInvoiceAttestsDue(supabase, companyId, user.id) }),
)
