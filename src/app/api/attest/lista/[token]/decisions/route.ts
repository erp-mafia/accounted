import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { SUPPLIER_PAYMENT_PROOF_RULES } from '@/lib/operations/supplier-invoice-payment-check'
import { decideAttestBatch, withAttestBatchToken } from '@/lib/supplier-invoices/attest-batch-route'
import { AttestDecisionBody, attestDecisionsBody } from '@/lib/supplier-invoices/attest-decisions-body'
import { attestLinkJson } from '@/lib/supplier-invoices/attest-link-route'

// Up to 100 invoices, each decided on its own through the attest service.
export const maxDuration = 300

const DecisionsBody = attestDecisionsBody(AttestDecisionBody)

/**
 * POST /api/attest/lista/:token/decisions: the attester's answer from the
 * batched mail's page, without a login: Attestera or Avvisa (with a comment) per
 * invoice the mail listed. Each runs the same attest service as the
 * dashboard, as the attester the link names (source 'email_link'); one that
 * is refused or fails leaves the others recorded, and the answer says how
 * each went. The registrant gets one mail for the whole answer.
 */
export const POST = withAttestBatchToken<{ token: string }>('attest_batch.decide', async (request, ctx) => {
  const { log, requestId } = ctx
  let body: unknown
  try {
    body = await request.json()
  } catch (error) {
    log.warn('attest batch answer is not JSON', { message: error instanceof Error ? error.message : String(error) })
    return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { reason: 'invalid_json' } })
  }
  const parsed = DecisionsBody.safeParse(body)
  if (!parsed.success) {
    return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { issues: parsed.error.issues.map((i) => i.path.join('.')) } })
  }
  return attestLinkJson(await decideAttestBatch(ctx, parsed.data.decisions, SUPPLIER_PAYMENT_PROOF_RULES))
})
