import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { PendingOperationsBulkSchema } from '@/lib/api/schemas'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { oldestStagedFirst } from '@/lib/pending-operations/commit-order'
import { recordAppApproval } from '@/lib/pending-operations/record-app-approval'
import { sharedAcknowledgmentGroup } from '@/lib/pending-operations/shared-acknowledgment'
import { createAttestDecisionBatch } from '@/lib/supplier-invoices/attest-decision-notify'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { runBudget } from '@/lib/api/run-budget'
import type { BulkCommitItemResult } from '@/lib/pending-operations/bulk-commit-run'
import type { PendingOperation } from '@/types'

// Commits run one after another, and an approved match_batch_allocate of
// MAX_BANK_ROW_SPLIT invoices alone comes close to the platform's 60 s
// default (lib/reconciliation/limits.ts).
export const maxDuration = 300

/**
 * How long the request keeps starting commits. A chunk of approvals that each
 * take seconds (a samlingsverifikat) used to run into maxDuration: the
 * platform killed the request mid-commit, the page got no answer and showed
 * every row as failed, and the operation in flight was left committing. Past
 * the budget nothing new starts; the rest is answered as deferred and the page
 * sends it again. The margin covers the slowest single commit (about 60 s)
 * started at the last moment, and the attest mails after the loop.
 */
const COMMIT_BUDGET_MS = 200_000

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
    const budget = runBudget(Date.now(), COMMIT_BUDGET_MS)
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
    // Staged attests approved together reach their registrant as one mail, after the loop.
    const attestDecisions = createAttestDecisionBatch()

    // The answers already stored are told even when an approval throws: the
    // flush is in a finally, one mail per company and attester.
    try {
      // The first commit always starts, so every request moves the run on.
      let startedOne = false
      // Oldest staged first, not the order the list happened to show (crm#1815).
      for (const id of oldestStagedFirst(ids, opsById)) {
        if (startedOne && !budget.allows()) {
          results.push({ id, status: 'deferred' })
          continue
        }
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
            error: 'Hög risk: kräver individuellt godkännande',
          })
          continue
        }

        startedOne = true
        const result = await commitPendingOperation(supabase, user.id, companyId, op, {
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
          if (result.status === 'rejected' && result.auto_rejected) {
            results.push({ id, status: 'rejected', error: mapped })
          } else {
            results.push({ id, status: 'failed', error: mapped })
          }
        }
      }
    } finally {
      await attestDecisions.flush()
    }

    const summary = {
      total: results.length,
      committed: results.filter((r) => r.status === 'committed').length,
      failed: results.filter((r) => r.status === 'failed').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      rejected: results.filter((r) => r.status === 'rejected').length,
    }

    return NextResponse.json({ data: { results, summary } })
  },
  { requireWrite: true },
)
