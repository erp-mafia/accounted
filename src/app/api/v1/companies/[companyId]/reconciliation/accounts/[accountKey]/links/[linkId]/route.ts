/**
 * DELETE /api/v1/companies/{companyId}/reconciliation/accounts/{accountKey}/links/{linkId}
 *
 * Remove one link. linkId is the outside row's id (transaction id on a bank
 * account, skattekonto_transaction id on the skattekonto): one row holds at
 * most one link, so the row id is the link id. On a bank account it may also
 * be the settlement_id of verifikat settled against each other. The verifikat
 * are untouched.
 */
import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { AccountKeySchema } from '@/lib/reconciliation/schemas'
import { reconciliationRefusalCode, unmatchedTogether, unmatchLink } from '@/lib/reconciliation/actions'
import { SkattekontoLinkError } from '@/lib/skatteverket/skattekonto-link'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const UnlinkResponse = z.object({
  external_id: z.string(),
  previous_journal_entry_id: z.string().nullable(),
  /** Present when linkId was a ledger-only settlement: the verifikat that are back in unmatched_ledger. */
  settlement_id: z.string().optional(),
  journal_entry_ids: z.array(z.string()).optional(),
  /** Bank: every row that was unlinked, external_id included, when the row was linked together with others. */
  released_external_ids: z.array(z.string()).optional(),
})

registerEndpoint({
  operation: 'reconciliation.accounts.links.delete',
  method: 'DELETE',
  path: '/api/v1/companies/:companyId/reconciliation/accounts/:accountKey/links/:linkId',
  summary: 'Remove a link between an outside row and a verifikat.',
  description:
    'Clears the link on one outside row (bank transaction or skattekonto row). The verifikat is never edited or deleted (BFL); only the row\'s pointer is cleared, so the pair returns to the open buckets and proposals are recomputed on the next sync. A skattekonto row whose link was removed is never linked by the sync again, only proposed. Allowed in locked periods. Bank rows linked together to a verifikat that books their net are unlinked together: removing one removes them all, and released_external_ids lists them. ?dry_run=true reports what would be unlinked.',
  useWhen:
    'A link was wrong (a bulk proposal apply that paired the wrong verifikat, a manual mistake).',
  doNotUseFor:
    'Undoing a booking: a residual or categorization booking is reversed through the journal-entry reverse endpoint, not by unlinking.',
  pitfalls: [
    'linkId is the outside row id, not a separate link entity. The one exception: verifikat settled against each other (on a bank account a pair without external_ids; on the skattekonto the rest of a 1:N link) are undone with their settlement_id, which the items endpoint reports as settlement.settlement_id; the response then carries settlement_id and journal_entry_ids, and previous_journal_entry_id is null. Unlinking a skattekonto row that a 1:N link spread over several verifikat undoes its settlement too.',
    'Unlinking a row whose verifikat was stornoed is the expected fix for a link_problem = entry_reversed item; the row then shows under unmatched_external again. A skattekonto row lets go of a reversed verifikat by itself at a later sync: the sync\'s own link at once, one a person or a client made three days after the reversal, one split over several verifikat never.',
    'A bank row booked from itself (categorize, match-invoice, a direct booking) has no link to remove: its verifikat is its booking. Such a row lists no unmatch action, and DELETE answers 409 RECONCILIATION_UNLINK_IS_BOOKING; reverse the verifikat (POST /journal-entries/{id}/reverse) instead. A row with no link answers 409 RECONCILIATION_NOT_LINKED, an unknown id 404 NOT_FOUND.',
  ],
  example: {
    response: {
      data: { external_id: '33333333-3333-4333-8333-333333333333', previous_journal_entry_id: '44444444-4444-4444-8444-444444444444' },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'reconciliation:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  response: { success: dataEnvelope(UnlinkResponse) },
})

export const DELETE = withApiV1<{ params: Promise<{ companyId: string; accountKey: string; linkId: string }> }>(
  'reconciliation.accounts.links.delete',
  async (_request, ctx, params) => {
    const { accountKey, linkId } = await params.params
    if (!AccountKeySchema.safeParse(accountKey).success || !z.string().uuid().safeParse(linkId).success) {
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'linkId', message: 'Okänd koppling.' },
      })
    }
    try {
      if (ctx.dryRun) {
        const together = await unmatchedTogether(ctx.supabase, ctx.companyId!, accountKey, linkId)
        return dryRunPreview(
          {
            external_id: linkId,
            would_unlink: true,
            ...(together.length > 1 ? { released_external_ids: together } : {}),
          },
          { requestId: ctx.requestId, log: ctx.log },
        )
      }
      const result = await unmatchLink(ctx.supabase, ctx.companyId!, ctx.userId, accountKey, linkId)
      if (!result) {
        return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
          requestId: ctx.requestId,
          details: { field: 'accountKey', message: 'Okänt konto för det här företaget.' },
        })
      }
      return ok(result, { requestId: ctx.requestId })
    } catch (err) {
      // A refusal of the reconciliation surface is a typed 4xx, never 500 (PH 194).
      if (err instanceof SkattekontoLinkError) {
        const refusal = reconciliationRefusalCode(err)
        if (refusal) {
          return v1ErrorResponseFromCode(refusal, ctx.log, {
            requestId: ctx.requestId,
            messageSv: getErrorMessage(err),
            details: { reason: err.code },
          })
        }
      }
      return v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
    }
  },
  { requireIdempotencyKey: true },
)
