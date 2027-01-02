import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { PendingOperationsBulkSchema } from '@/lib/api/schemas'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { pinnedApprovalClient } from '@/lib/pending-operations/approval-client'
import { approvalStanding } from '@/lib/pending-operations/approval-standing'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { oldestStagedFirst } from '@/lib/pending-operations/commit-order'
import { skipsDuplicateCheck } from '@/lib/pending-operations/duplicate-skip'
import { recordAppApproval } from '@/lib/pending-operations/record-app-approval'
import { sharedAcknowledgmentGroup } from '@/lib/pending-operations/shared-acknowledgment'
import { createAttestDecisionBatch } from '@/lib/supplier-invoices/attest-decision-notify'
import { personRefusalText, refusalForPerson } from '@/lib/pending-operations/approval-refusal'
import { commitRefusalAnswer } from '@/lib/pending-operations/refusal-answer'
import { unconfirmedPayslipsOf } from '@/lib/salary/payslips/delivery-status'
import { unfinishedWarningsOf } from '@/lib/pending-operations/unfinished-warnings'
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
    const pinned = await pinnedApprovalClient(companyId)
    // The door checked the person's standing as the run began, and a run
    // lasts minutes: each proposal asks again before it starts, so one whose
    // membership, role or seat was taken away meanwhile starts nothing more.
    let standingLost = false
    const notAllowed = getErrorEntry('FORBIDDEN')?.message_sv ?? 'Du har inte behörighet att göra det här i företaget.'
    try {
      for (const id of commitOrder) {
        if (standingLost) {
          results.push({ id, status: 'not_started', error: notAllowed })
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
            error: 'Behöver godkännas var för sig, eller med bekräftelsen av urvalet',
          })
          continue
        }
        if (skipsDuplicateCheck(op)) {
          results.push({
            id,
            status: 'skipped',
            error: 'Hoppar över kontrollen mot dubbel bokföring. Öppna förslaget och godkänn det för sig.',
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

        let standing: Awaited<ReturnType<typeof approvalStanding>> | 'unknown'
        try {
          standing = await approvalStanding(pinned, companyId, user.id)
        } catch (err) {
          // Not checked is not allowed: nothing more starts.
          log.error('bulk approval: the approver\'s standing could not be read', err as Error)
          standing = 'unknown'
        }
        if (standing !== 'may_approve') {
          log.warn('bulk approval stopped: the approver may no longer approve in this company', { operationId: id, standing })
          standingLost = true
          results.push({ id, status: 'not_started', error: notAllowed })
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
          // Approved, and yet something to check: the page says so once, for the run.
          const unconfirmedPayslips = unconfirmedPayslipsOf(op.operation_type, result.data)
          const warnings = unfinishedWarningsOf(result.data)
          results.push({
            id,
            status: 'committed',
            ...(unconfirmedPayslips > 0 ? { unconfirmed_payslips: unconfirmedPayslips } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
          })
        } else {
          // The executor's error strings mix Swedish user messages with raw
          // Supabase/Zod English and wording for an agent (tool names,
          // arguments, codes): the per-item results answer as the single
          // approval does (issue #337). Raw stays in logs.
          log.warn('bulk commit item failed', {
            operationId: id,
            rawError: result.error,
            status: result.http_status,
          })
          // A sentence written in both languages is said whole, also when what
          // it quotes (a code with an underscore) reads like an agent's wording.
          const mapped =
            personRefusalText(result.error) ??
            commitRefusalAnswer(result).messageSv ??
            refusalForPerson(result.error, result.http_status ?? 500, result.operation_status)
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
