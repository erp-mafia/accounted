import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { createServiceClient } from '@/lib/supabase/server'
import { SUPPLIER_PAYMENT_PROOF_RULES } from '@/lib/operations/supplier-invoice-payment-check'
import { AttestDecisionBody, attestDecisionsBody } from '@/lib/supplier-invoices/attest-decisions-body'
import { decideAttestQueue } from '@/lib/supplier-invoices/attest-queue'

// Up to 100 invoices, each decided on its own through the attest service.
export const maxDuration = 300

const DecisionsBody = attestDecisionsBody(
  // `rejection.at` of the row as it was shown, null when it had none.
  AttestDecisionBody.extend({ seen_rejection_at: z.string().datetime({ offset: true }).nullable() }),
)

/**
 * POST /api/supplier-invoices/attest-queue/decisions: the signed-in person's
 * answers from the attest page, Attestera or Avvisa (with a comment) per invoice.
 * One that is refused or fails leaves the others recorded, and `results` says
 * how each went; `page` is what waits after them.
 *
 * No requireWrite: a viewer or an attester the attest policy names answers
 * here, and only for the invoices that wait for them. Read and written as the
 * service role, by the signed-in person and their active company
 * (lib/supplier-invoices/attest-queue.ts).
 */
export const POST = withRouteContext('supplier_invoice.attest_queue.decide', async (request, ctx) => {
  const { user, companyId, log } = ctx
  const validation = await validateBody(request, DecisionsBody, { log, operation: 'supplier_invoice.attest_queue.decide' })
  if (!validation.success) return validation.response
  const service = createServiceClient()
  const answer = await decideAttestQueue(
    { service, op: { supabase: service, companyId, userId: user.id, log }, log },
    validation.data.decisions,
    SUPPLIER_PAYMENT_PROOF_RULES,
  )
  return NextResponse.json({ data: answer })
})
