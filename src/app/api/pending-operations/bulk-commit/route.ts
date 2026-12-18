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
import { createStartBudget } from '@/lib/pending-operations/bulk-commit-budget'
import { countBulkResults, outcomeAfterLostAnswer, type BulkCommitItemResult } from '@/lib/pending-operations/bulk-commit-run'
import { failedForCompanyContext } from '@/lib/company/company-context-refusal'
import { getErrorEntry } from '@/lib/errors/structured-errors'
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
    // Where the run stopped because the session no longer writes in this
    // company (its active company was switched in another tab).
    let stoppedAt: number | null = null
    // The answer the stopped proposal would have had on its own.
    let stoppedOwnResult: BulkCommitItemResult | null = null
    try {
      for (const [index, id] of commitOrder.entries()) {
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

        const result = await commitPendingOperation(supabase, user.id, companyId, op, {
          userEmail: user.email,
          commitMethod: 'bulk_accept',
          actor: { type: 'user', ...(user.email ? { label: user.email } : {}) },
          attestDecisions,
          // The session's own client runs it: a batch inside one operation
          // stops at a company switch too, not only the run between them.
          stopAtCompanySwitch: true,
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
          const own: BulkCommitItemResult =
            result.status === 'rejected' && result.auto_rejected
              ? { id, status: 'rejected', error: mapped }
              : { id, status: 'failed', error: mapped }
          if (await failedForCompanyContext(supabase, user.id, companyId, result)) {
            // Not about the proposal: every claim and write left is refused
            // the same way (the update policy hides the rows from the
            // session), so each was reported as already claimed by another
            // caller. The run stops here and the proposals are answered below.
            stoppedAt = index
            stoppedOwnResult = own
            break
          }
          results.push(own)
        }
      }
    } finally {
      await attestDecisions.flush()
    }

    if (stoppedAt !== null) {
      // The proposal the switch met is answered from its stored status: still
      // 'pending' when its claim was refused (not started, and the page's next
      // request gets the door's refusal); 'committing' when the switch came
      // while it ran, as its outcome cannot be written in this company now
      // and the recovery sweep settles it. Any other stored status is its own
      // outcome, written before the switch. The ones after it were not tried.
      const reason = getErrorEntry('ACTIVE_COMPANY_CHANGED')?.message_sv ?? 'Aktivt företag har bytts i en annan flik.'
      const [stopped, ...rest] = commitOrder.slice(stoppedAt)
      const { data: stored, error: storedError } = await supabase
        .from('pending_operations')
        .select('status')
        .eq('id', stopped)
        .eq('company_id', companyId)
        .maybeSingle()
      const storedStatus = stored?.status as PendingOperation['status'] | undefined
      // Unread, how it ended is not known: unconfirmed, never the claim's refusal.
      results.push(
        storedError || storedStatus === 'pending' || storedStatus === 'committing' || !stoppedOwnResult
          ? outcomeAfterLostAnswer(stopped, storedStatus, reason)
          : stoppedOwnResult,
      )
      for (const id of rest) results.push({ id, status: 'not_started', error: reason })
      log.warn('bulk approval stopped: the session may no longer write in this company', {
        stoppedAtOperation: stopped,
        storedStatus: stored?.status ?? null,
        left: rest.length,
        committed: results.filter((r) => r.status === 'committed').length,
      })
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

    // `stopped` tells the page why the rest waits, so it asks the tab guard
    // to check the active company even when no further request is sent.
    return NextResponse.json({
      data: { results, summary, ...(stoppedAt !== null ? { stopped: 'ACTIVE_COMPANY_CHANGED' } : {}) },
    })
  },
  { requireWrite: true },
)
