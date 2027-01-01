import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { UUID_RE } from '@/lib/invariants/uuid'
import { SUPPLIER_PAYMENT_PROOF_RULES } from '@/lib/operations/supplier-invoice-payment-check'
import { loadSupplierInvoiceDecisionFacts } from '@/lib/supplier-invoices/decision-facts'

/** More ids than this in one request is a register, not a screen. */
const MAX_IDS = 100

/**
 * GET /api/supplier-invoices/decision-facts?ids=a,b,c
 * What a person reads before attesting each invoice (lib/supplier-invoices/
 * decision-facts.ts): the account and how it compares with the supplier's
 * earlier invoices, the verifikat, the picture, a payment that seems made.
 * Keyed by invoice id; one that is not the company's is left out. Read only,
 * and open to a viewer: the attest policy may name one.
 */
export const GET = withRouteContext('supplier_invoice.decision_facts', async (request, { supabase, companyId, log, requestId }) => {
  const ids = (new URL(request.url).searchParams.get('ids') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
  if (ids.length === 0 || ids.length > MAX_IDS || ids.some((id) => !UUID_RE.test(id))) {
    return NextResponse.json({ error: 'Ogiltiga id' }, { status: 400 })
  }
  try {
    return NextResponse.json({ data: Object.fromEntries(await loadSupplierInvoiceDecisionFacts(supabase, companyId, ids, SUPPLIER_PAYMENT_PROOF_RULES)) })
  } catch (error) {
    return errorResponse(error, log, { requestId })
  }
})
