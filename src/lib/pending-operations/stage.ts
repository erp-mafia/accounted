/**
 * Insert one staged pending operation for a door outside the MCP server: the
 * v1 stage mode (`?stage=true` on an operation write, lib/operations/v1.ts).
 *
 * The row is what the MCP staging path writes for the same operation, so
 * every approval door (the /pending review list, the MCP approve tool, the
 * v1 approve endpoint) treats it the same: the risk tier from the one table
 * (risk-tiers.ts), no plaintext personnummer (staging-pii-guard.ts), the
 * advisory compliance note folded into the preview the approver sees, and
 * the staging credential as the actor. Approval reaches
 * commitPendingOperation, which runs the operation for real.
 *
 * The stager's reason (./agent-reason.ts) is stored like the MCP door
 * stores it.
 *
 * Not here: the MCP-only parts of staging (the agent session's skill
 * provenance, the cross-company batch id, the per-tool idempotency_key
 * argument). The v1 door's Idempotency-Key is the wrapper's (withApiV1).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePeriodStatusForDate, type PeriodStatusForDate } from '@/lib/core/bookkeeping/period-status'
import type { Logger } from '@/lib/logger'
import type { PendingOperation, PendingOperationActorType } from '@/types'
import { traceIdColumn, writeWithTraceId } from '@/lib/observability/trace-column'
import { agentReasonColumn, writeWithAgentReason } from './agent-reason'
import { emitProposalsCreated } from './events'
import { stagedAdvisories } from './staged-advisories'
import { getRiskLevel } from './risk-tiers'
import { assertNoPlaintextPersonnummer } from './staging-pii-guard'
import type { StagedTitle } from './staged-title'
import { titleI18nColumn, writeWithTitleMessage } from './staged-title-column'

export interface StagedOperationInsert {
  companyId: string
  userId: string
  /** pending_operations.operation_type. */
  operationType: string
  /** The approver's title (./staged-title.ts): its Swedish text and its message. */
  title: StagedTitle
  params: Record<string, unknown>
  previewData: Record<string, unknown>
  actor: { type: PendingOperationActorType; id?: string | null; label?: string | null }
  /** The date whose period status the answer reports (an operation's extras.periodDate). */
  dateForPeriodCheck?: string
  /** Advisory warning the approver sees, echoed as preview_data.compliance_warning. */
  complianceNote?: string
  /** Why the stager proposes it (./agent-reason.ts), already normalized. */
  agentReason?: string | null
}

export interface StagedOperationInserted {
  row: PendingOperation
  periodStatus?: PeriodStatusForDate
}

/**
 * The risk tier the row is staged with. Params nested under `changes`
 * (update_recurring_schedule) are flattened for the check only, as the MCP
 * staging path does, so a param that escalates the tier (auto_send) is seen.
 */
export function stagedRiskLevel(operationType: string, params: Record<string, unknown>) {
  const changes = params.changes
  const riskParams =
    changes && typeof changes === 'object' && !Array.isArray(changes)
      ? { ...params, ...(changes as Record<string, unknown>) }
      : params
  return getRiskLevel(operationType, riskParams)
}

export async function insertStagedOperation(
  supabase: SupabaseClient,
  input: StagedOperationInsert,
  log: Logger,
): Promise<StagedOperationInserted> {
  assertNoPlaintextPersonnummer(input.params, 'params')
  assertNoPlaintextPersonnummer(input.previewData, 'preview_data')

  // An approval that would change a momsdeklaration already filed says so
  // on the proposal, as the MCP staging path does (./filed-vat-note.ts).
  const { preview: previewData } = await stagedAdvisories(
    { supabase, companyId: input.companyId, userId: input.userId, log },
    { operation_type: input.operationType, params: input.params, preview_data: input.previewData },
    input.complianceNote,
  )

  // A hint for the client, never a gate: the dry run the operation staged
  // with already ran the commit's checks, and the DB triggers stay the
  // authority. A failed lookup leaves the answer without it.
  let periodStatus: PeriodStatusForDate | undefined
  if (input.dateForPeriodCheck) {
    try {
      periodStatus = await resolvePeriodStatusForDate(supabase, input.companyId, input.dateForPeriodCheck)
    } catch (err) {
      log.warn('period status lookup failed while staging', {
        operationType: input.operationType,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const { data, error } = await writeWithTraceId((traceId) => writeWithAgentReason(input.agentReason, (agentReason) => writeWithTitleMessage(input.title.message, (titleMessage) =>
    supabase
      .from('pending_operations')
      .insert({
        company_id: input.companyId,
        user_id: input.userId,
        operation_type: input.operationType,
        title: input.title.text,
        // The title in the approver's language (./staged-title.ts).
        ...titleI18nColumn(titleMessage),
        params: input.params,
        preview_data: previewData,
        actor_type: input.actor.type,
        actor_id: input.actor.id ?? null,
        actor_label: input.actor.label ?? null,
        risk_level: stagedRiskLevel(input.operationType, input.params),
        // The request that staged it (lib/observability/trace-context.ts).
        ...traceIdColumn(traceId),
        ...agentReasonColumn(agentReason),
      })
      .select('*')
      .single(),
  )))

  if (error || !data) throw new Error(`Failed to stage operation: ${error?.message ?? 'no row returned'}`)
  const row = data as PendingOperation
  await emitProposalsCreated([row])
  return { row, ...(periodStatus ? { periodStatus } : {}) }
}
