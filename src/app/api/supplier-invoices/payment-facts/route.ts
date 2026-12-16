import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { UUID_RE } from '@/lib/invariants/uuid'
import { SUPPLIER_PAYMENT_PROOF_RULES } from '@/lib/operations/supplier-invoice-payment-check'
import { loadSupplierInvoicePaymentFacts, loadSupplierInvoicePaymentFactsByVerifikat } from '@/lib/supplier-invoices/payment-facts'

/** More ids than this in one request is a register, not a screen. */
const MAX_IDS = 100

/**
 * GET /api/supplier-invoices/payment-facts?ids=a,b,c
 * GET /api/supplier-invoices/payment-facts?verifikat_ids=a,b,c
 * What each invoice's payment state is read off (lib/supplier-invoices/
 * payment-facts.ts), by invoice id or by the verifikat that booked it: for
 * the rows on screen, whose state supplierInvoicePaymentState then answers.
 * Keyed by the id asked with; one that names no invoice of the company is
 * left out. An unpaid invoice carries the open bank row proposed
 * as its payment, with the matcher's level (SUPPLIER_PAYMENT_PROOF_RULES).
 */
export const GET = withRouteContext('supplier_invoice.payment_facts', async (request, { supabase, companyId, log, requestId }) => {
  const params = new URL(request.url).searchParams
  const byVerifikat = params.has('verifikat_ids')
  const ids = (params.get(byVerifikat ? 'verifikat_ids' : 'ids') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
  if (ids.length === 0 || ids.length > MAX_IDS || ids.some((id) => !UUID_RE.test(id))) {
    return NextResponse.json({ error: 'Ogiltiga id' }, { status: 400 })
  }
  try {
    const load = byVerifikat ? loadSupplierInvoicePaymentFactsByVerifikat : loadSupplierInvoicePaymentFacts
    return NextResponse.json({ data: Object.fromEntries(await load(supabase, companyId, ids, undefined, SUPPLIER_PAYMENT_PROOF_RULES)) })
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
})
