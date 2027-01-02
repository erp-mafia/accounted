/**
 * Reject pending operations: the one write behind every "no" to a staged
 * proposal (the dashboard's single and bulk reject, the MCP reject tool and
 * the v1 REST reject endpoint).
 *
 * Each door parses its own input (the app requires a category, MCP lets an
 * agent relay a bare no without inventing one) and maps the per-id outcome
 * to its own response; the write itself is here, so every door records the
 * same facts: status, category and reason when given, who rejected and
 * through what (result_data, since pending_operations has no resolved_by
 * column), one PendingOperationRejected audit row per rejected operation,
 * mirroring the approval path, and one pending_operation.rejected event.
 *
 * The UPDATE is a compare-and-set on status 'pending': commit claims rows
 * atomically (pending -> committing), so a reject that loses that race must
 * not stamp 'rejected' over an operation that has since posted a verifikat.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { createLogger } from '@/lib/logger'
import type { ApprovalDoor } from '@/lib/suggestion-log/approval-door'
import { emitProposalsResolved, type ProposalOutcome, type ProposalRow } from './events'
import type { PersonRejectionCategory } from './rejection-categories'

const log = createLogger('pending-operations/reject')

/** Who decided, as the door knows it. */
export interface RejectActor {
  /** The authenticated user the rejection is recorded under. */
  userId: string
  /** 'user' for a person in the app; the key's actor type otherwise (api_key, service_account, ...). */
  type: string
  /** The API key or OAuth client id, when the decision came through one. */
  id?: string
  label?: string
}

export interface RejectPendingOperationsInput {
  companyId: string
  ids: string[]
  /** A person's verdict, or 'superseded' when the assistant withdraws a proposal. */
  category?: PersonRejectionCategory | 'superseded'
  /** Trimmed free text; the door enforces its own length. */
  reason?: string
  actor: RejectActor
  /** The door: the dashboard, the MCP tool, the v1 REST endpoint, or a person's BankID through the proposal's link. */
  channel: 'app' | 'mcp' | 'api' | 'bankid_link'
  /**
   * A person's click on Avvisa in the approval view inside the AI client
   * (mcp_view), recorded in result_data and in the audit row as an approval
   * there records it. Left out for every other rejection.
   */
  door?: Extract<ApprovalDoor, 'mcp_view'>
  /**
   * The stager took its own proposal back (./withdraw.ts): recorded in
   * result_data and in the audit row, so a withdrawal is told apart from a
   * rejection somebody else made.
   */
  withdrawn?: boolean
}

export type RejectOutcome =
  | { id: string; outcome: 'rejected' }
  | { id: string; outcome: 'not_found' }
  | { id: string; outcome: 'not_pending'; status: string }
  | { id: string; outcome: 'lost_race' }

export type RejectPendingOperationsResult =
  | { ok: true; outcomes: RejectOutcome[] }
  | { ok: false; stage: 'fetch' | 'update'; error: { message: string; code?: string } }

interface OperationRow {
  id: string
  status: string
  operation_type: string
  risk_level: string
}

export async function rejectPendingOperations(
  supabase: SupabaseClient,
  input: RejectPendingOperationsInput,
): Promise<RejectPendingOperationsResult> {
  const { companyId, ids, category, actor, channel, door } = input
  const withdrawn = input.withdrawn === true
  const reason = input.reason?.trim() || undefined

  // A malformed id fails this read with 22P02 (code kept, so a door can
  // answer it as not found).
  const { data: rows, error: fetchError } = await supabase
    .from('pending_operations')
    .select('id, status, operation_type, risk_level')
    .in('id', ids)
    .eq('company_id', companyId)
  if (fetchError) {
    return { ok: false, stage: 'fetch', error: { message: fetchError.message, code: fetchError.code } }
  }

  const byId = new Map(((rows ?? []) as OperationRow[]).map((row) => [row.id, row]))
  const pendingIds = ids.filter((id) => byId.get(id)?.status === 'pending')

  const outcome: ProposalOutcome = {
    status: 'rejected',
    resolved_at: new Date().toISOString(),
    rejection_category: category ?? null,
    result_data: {
      rejected_by: actor.userId,
      rejected_via: actor.type,
      ...(actor.id ? { actor_id: actor.id } : {}),
      ...(door ? { door } : {}),
      ...(reason ? { reason } : {}),
      ...(withdrawn ? { withdrawn: true } : {}),
    },
  }
  let rejectedRows: ProposalRow[] = []
  if (pendingIds.length > 0) {
    const { data: updated, error: updateError } = await supabase
      .from('pending_operations')
      .update({
        status: 'rejected',
        resolved_at: outcome.resolved_at,
        ...(category ? { rejection_category: category } : {}),
        ...(reason ? { rejection_reason: reason } : {}),
        result_data: outcome.result_data,
      })
      .in('id', pendingIds)
      .eq('company_id', companyId)
      .eq('status', 'pending')
      .select('id, company_id, user_id, operation_type, risk_level, actor_type, actor_id')
    if (updateError) {
      return { ok: false, stage: 'update', error: { message: updateError.message, code: updateError.code } }
    }
    rejectedRows = (updated ?? []) as ProposalRow[]
  }
  const rejectedIds = new Set(rejectedRows.map((row) => row.id))

  // Best effort: the rejection stands even when the history write fails.
  await Promise.all(
    [...rejectedIds].map(async (id) => {
      const row = byId.get(id)!
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: id,
          aggregateType: 'System',
          aggregateId: id,
          eventType: 'PendingOperationRejected',
          payload: {
            operation_id: id,
            operation_type: row.operation_type,
            risk_level: row.risk_level,
            channel,
            ...(door ? { door } : {}),
            has_reason: reason !== undefined,
            ...(withdrawn ? { withdrawn: true } : {}),
          },
          actor: {
            // A key records its own kind: a service account's key as
            // service_account (labelled with the account's name), any other
            // key as api_key, the history's word for one; everything else is
            // a person.
            type:
              actor.type === 'service_account'
                ? 'service_account'
                : actor.type === 'api_key' || actor.type === 'mcp_oauth'
                  ? 'api_key'
                  : 'user',
            id: actor.id ?? actor.userId,
            ...(actor.label ? { label: actor.label } : {}),
          },
          occurredAt: new Date(),
        })
      } catch (err) {
        log.warn('Failed to append PendingOperationRejected audit event', {
          operationId: id,
          error: err instanceof Error ? err.message : 'unknown',
        })
      }
    }),
  )
  await emitProposalsResolved(rejectedRows, outcome, actor.userId)

  const outcomes: RejectOutcome[] = ids.map((id) => {
    const row = byId.get(id)
    if (!row) return { id, outcome: 'not_found' }
    if (rejectedIds.has(id)) return { id, outcome: 'rejected' }
    if (row.status !== 'pending') return { id, outcome: 'not_pending', status: row.status }
    // Read as pending, not updated: resolved by another session in between.
    return { id, outcome: 'lost_race' }
  })
  return { ok: true, outcomes }
}
