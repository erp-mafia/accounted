/**
 * The body of an answer to a list of invoices to attest: Attestera or Avvisa
 * (with a comment) per invoice. One shape for both doors that take one, the
 * batched attest mail's page and the attest page of the app.
 */
import { z } from 'zod'
import { ATTEST_BATCH_MAX_INVOICES } from './attest-batches'
import { ATTEST_COMMENT_MAX } from './attest-policy'

export const AttestDecisionBody = z
  .object({
    invoice_id: z.string().uuid(),
    decision: z.enum(['approve', 'reject']),
    comment: z.string().max(ATTEST_COMMENT_MAX).nullish(),
  })
  .strict()

/** The whole body, for a door's own decision (AttestDecisionBody, or that extended). */
export const attestDecisionsBody = <T extends z.ZodType>(decision: T) =>
  z.object({ decisions: z.array(decision).min(1).max(ATTEST_BATCH_MAX_INVOICES) }).strict()
