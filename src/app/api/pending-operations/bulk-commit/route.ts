import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { PendingOperationsBulkSchema } from '@/lib/api/schemas'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { pinnedApprovalClient } from '@/lib/pending-operations/approval-client'
import { oldestStagedFirst } from '@/lib/pending-operations/commit-order'
import { recordAppApproval } from '@/lib/pending-operations/record-app-approval'
import { sharedAcknowledgmentGroup } from '@/lib/pending-operations/shared-acknowledgment'
import { createAttestDecisionBatch } from '@/lib/supplier-invoices/attest-decision-notify'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { createStartBudget } from '@/lib/pending-operations/bulk-commit-budget'
import { countBulkResults, type BulkCommitItemResult } from '@/lib/pending-operations/bulk-commit-run'
import type { PendingOperation } from '@/types'

// Commits run one after another, and an approved match_batch_allocate of
// MAX_BANK_ROW_SPLIT invoices alone comes close to the platform's 60 s
// default (lib/reconciliation/limits.ts). New proposals start only while the
// start budget lasts (lib/pending-operations/bulk-commit-budget.ts), so the
// platform never cuts a commit off at this ceiling.
export const maxDuration = 300

// Swedish display labels for already-handled operations; the raw enum values
// are English and must not reach the user-visible per-item error strings.
const STATUS_LABELS_SV: Record<string, string> = {
  committing: 'godkänns just nu',
  committed: 'godkänd',
  rejected: 'avvisad',
  failed_partial: 'delvis genomförd',
  unknown: 'utfall oklart',
}

export const POST = withRouteContext(
  'pending_operation.bulk_commit',
  async (request, { user, supabase, companyId, log }) => {
    const validated = await validateBody(request, PendingOperationsBulkSchema)
    if (!validated.success) return validated.response
    const { ids } = validated.data
    // Groups of routine high-risk operations the person approved under one
    // acknowledgment (crm#1489). The group is re-derived from each stored
    // operation below, so naming a group never reaches beyond it.
    const acknowledged = new Set(validated.data.acknowledged_groups ?? [])

    const { data: ops, error: fetchError } = await supabase
      .from('pending_operations')
      .select('*')
      .in('id', ids)
      .eq('company_id', companyId)

    if (fetchError) {
      log.error('failed to fetch pending operations for bulk commit', fetchError)
      return NextResponse.json(
        { error: 'Åtgärderna kunde inte hämtas. Försök igen.' },
        { status: 500 }
      )
    }

    const opsById = new Map((ops ?? []).map((op) => [op.id, op as PendingOperation]))
    const results: BulkCommitItemResult[] = []
    const budget = createStartBudget()
    // Staged attests approved together reach their registrant as one mail, after the loop.
    const attestDecisions = createAttestDecisionBatch()

    // The answers already stored are told even when an approval throws: the
    // flush is in a finally, one mail per company and attester.
    // Oldest staged first, not the order the list happened to show (crm#1815).
    const commitOrder = oldestStagedFirst(ids, opsById)
    // Every approval of the run is pinned to this company: a company switch
    // in another tab cannot move the ones still to come (approval-client.ts).
    const pinned = pinnedApprovalClient()
    try {
      for (const id of commitOrder) {
        const op = opsById.get(id)
        if (!op) {
          results.push({ id, status: 'failed', error: 'Åtgärden kunde inte hittas.' })
          continue
        }
        if (op.status !== 'pending') {
          results.push({
            id,
            status: 'skipped',
            error: `Redan hanterad (${STATUS_LABELS_SV[op.status] ?? op.status})`,
          })
          continue
        }
        const sharedGroup = sharedAcknowledgmentGroup(op)
        if (op.risk_level === 'high' && !(sharedGroup && acknowledged.has(sharedGroup))) {
          results.push({
            id,
            status: 'skipped',
            error: 'Behöver godkännas var för sig, eller med bekräftelsen av urvalet',
          })
          continue
        }

        // Past the budget nothing more is claimed: the page sends these
        // again in its next request, rather than the platform cutting a
        // commit off halfway and leaving it in 'committing'.
        if (!budget.tryStart()) {
          results.push({ id, status: 'not_started' })
          continue
        }

        const result = await commitPendingOperation(pinned, user.id, companyId, op, {
          userEmail: user.email,
          commitMethod: 'bulk_accept',
          actor: { type: 'user', ...(user.email ? { label: user.email } : {}) },
          attestDecisions,
        })
        await recordAppApproval({
          companyId,
          userId: user.id,
          operation: op,
          commitMethod: 'bulk_accept',
          outcome: result.status,
          ...(sharedGroup ? { sharedAcknowledgment: sharedGroup } : {}),
        })
        if (result.status === 'committed') {
          results.push({ id, status: 'committed' })
        } else {
          // The executor's error strings mix Swedish user messages with raw
          // Supabase/Zod English: map to Swedish before they land in the
          // user-visible per-item results (issue #337). Raw stays in logs.
          log.warn('bulk commit item failed', {
            operationId: id,
            rawError: result.error,
            status: result.http_status,
          })
          const mapped = getErrorMessage(result.error ?? null, {
            statusCode: result.http_status ?? 500,
          })
          results.push(
            result.status === 'rejected' && result.auto_rejected
              ? { id, status: 'rejected', error: mapped }
              : { id, status: 'failed', error: mapped },
          )
        }
      }
    } finally {
      await attestDecisions.flush()
    }

    const counts = countBulkResults(results)
    const summary = {
      total: results.length,
      committed: counts.committed,
      failed: counts.failed,
      skipped: counts.skipped,
      rejected: counts.rejected,
      not_started: counts.not_started,
    }

    return NextResponse.json({ data: { results, summary } })
  },
  { requireWrite: true },
)
