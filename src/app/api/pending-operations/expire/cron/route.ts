import { createServiceClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { withCronContext } from '@/lib/api/with-cron-context'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { emitProposalsResolved } from '@/lib/pending-operations/events'
import { recoverStuckCommittingOperations } from '@/lib/pending-operations/recover-stuck-committing'
import { runScheduledSuggestions } from '@/lib/suggestions/sweep'

/**
 * GET /api/pending-operations/expire/cron, daily 02:30 UTC.
 *
 * Three sweeps per run:
 *
 * 1. Expiry: auto-rejects staged operations that have sat at status='pending'
 *    for more than 30 days.
 * 2. Recovery (#843): drives rows stuck in status='committing' beyond the
 *    safe threshold to a terminal status; see
 *    lib/pending-operations/recover-stuck-committing.ts for the semantics.
 * 3. Scheduled suggestions (lib/suggestions/sweep.ts): the detectors that run
 *    on a schedule instead of an event stage their proposals. Today only
 *    "Dölj <paket>?", which stays dark until SUGGESTIONS_HIDE_UNUSED is set:
 *    with it unset this step reads nothing.
 *
 * AI agents stage operations for human review; when the chat
 * session is abandoned the proposal would otherwise linger in the worklist
 * forever, asking the user to Godkänn/Avvisa something whose context they no
 * longer remember. A 30-day-old proposal has lost its context regardless of
 * risk level, so the sweep applies uniformly.
 *
 * Rows are flipped to 'rejected' (never deleted: the table is the audit
 * trail) with the same result_data shape the commit dispatcher uses for its
 * own auto-rejects (lib/pending-operations/commit.ts). The strict
 * reason: 'expired' marker is what the /pending UI keys its
 * "Utgick automatiskt" badge on. rejection_category is 'expired', a system
 * category: an expiry is no person's verdict on the proposal, and the
 * category says so without reading result_data.
 *
 * If you change EXPIRY_DAYS, update the user-facing copy that states the
 * window: pending.auto_expiry_note + pending.auto_expired_detail in
 * messages/{sv,en}.json and the static note in components/agent/ApprovalCard.tsx.
 */
const EXPIRY_DAYS = 30

/** The limit these runs already had as the platform default, now declared: a scheduled route states its own (scripts/generate-crontabs.ts). */
export const maxDuration = 300

export const GET = withCronContext('cron.pending_operations_expire', async (_request, ctx) => {
  const supabase = createServiceClient()

  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - EXPIRY_DAYS)

  // CAS on status='pending': rows a concurrent commit has claimed (status
  // 'committing') or already resolved are skipped; the status-immutability
  // trigger never fires because OLD.status is always 'pending' here.
  // result_data is NULL on pending rows, so plain assignment is the merge.
  const resolvedAt = new Date().toISOString()
  const { data, error } = await supabase
    .from('pending_operations')
    .update({
      status: 'rejected',
      resolved_at: resolvedAt,
      rejection_category: 'expired',
      result_data: { auto_rejected: true, reason: 'expired' },
    })
    .eq('status', 'pending')
    .lt('created_at', cutoff.toISOString())
    .select('id, company_id, user_id, operation_type, risk_level, actor_type, actor_id')

  if (error) {
    ctx.log.error('pending operations expiry failed', error)
    return errorResponse(error, ctx.log, { requestId: ctx.requestId })
  }

  // Before the sweeps: they run again tomorrow, these rows are closed now.
  await emitProposalsResolved(data, { status: 'rejected', resolved_at: resolvedAt, rejection_category: 'expired' })

  const expired = data?.length ?? 0
  ctx.log.info('pending operations expiry summary', {
    expired,
    cutoff: cutoff.toISOString(),
  })

  // Recovery sweep for rows stuck in 'committing' (#843). Isolated so a
  // recovery failure never masks a successful expiry pass: the expiry update
  // above has already been applied at this point.
  let recovery: Record<string, unknown>
  try {
    recovery = { ...(await recoverStuckCommittingOperations(supabase, { log: ctx.log })) }
  } catch (err) {
    // Detail goes to the structured log only; the response carries a static
    // marker so an operator sees the run partially failed.
    ctx.log.error('pending_op_recovery sweep failed', err as Error)
    recovery = { error: 'recovery_sweep_failed' }
  }

  // Scheduled suggestions, isolated like the recovery sweep: a failure here
  // never masks the two passes above.
  let suggestions: Record<string, unknown>
  try {
    suggestions = { ...(await runScheduledSuggestions(supabase, ctx.log)) }
  } catch (err) {
    ctx.log.error('scheduled suggestions sweep failed', err as Error)
    suggestions = { error: 'suggestions_sweep_failed' }
  }

  return NextResponse.json({ success: true, expired, cutoff: cutoff.toISOString(), recovery, suggestions })
})
