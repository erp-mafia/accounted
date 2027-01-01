import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { MatchBatchSchema } from '@/lib/api/schemas'
import { sessionFailureResponse } from '@/lib/operations/session'
import { matchTransactionBatch } from '@/lib/transactions/match-batch'
import { batchRotRutPayoutDoor } from '@/lib/invoices/batch-rot-rut-payouts'

// A batch of MAX_BANK_ROW_SPLIT invoices (lib/reconciliation/limits.ts) emits
// its per-invoice events one by one after the RPC, about 70 ms each: too close
// to the platform's 60 s default to risk a committed batch half announced.
export const maxDuration = 300

/**
 * POST /api/transactions/[id]/match-batch
 *
 * Allocate one bank transaction across N customer OR N supplier invoices.
 * Builds a single combined verifikat (samlingsverifikation) and inserts N
 * payment rows via the match_batch_allocate PL/pgSQL RPC.
 *
 * The rules (invoice document type, already-explained guard, kontantmetoden,
 * the RPC, the per-allocation events and suggestion cleanup) live in
 * lib/transactions/match-batch.ts, shared with
 * POST /api/v1/companies/{companyId}/transactions/{id}/match-batch.
 *
 * ?dry_run=true answers the verifikat the request would post (expected_lines,
 * the bank leg on the row's own account) and writes nothing, as v1's dry run
 * does: the dialog's voucher preview for fee rows.
 */
export const POST = withRouteContext(
  'transaction.match_batch',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id: transactionId } = await params
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, MatchBatchSchema, {
      log,
      operation: 'transaction.match_batch',
    })
    if (!validation.success) return validation.response

    const dryRun = new URL(request.url).searchParams.get('dry_run') === 'true'
    const outcome = await matchTransactionBatch(
      { supabase, companyId: companyId!, userId: user.id, log },
      transactionId,
      validation.data,
      // A ROT/RUT payout row is planned by the invoicing block.
      { via: 'dashboard_force', dryRun, rotRutPayouts: batchRotRutPayoutDoor },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log.child({ transactionId }), requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })

    // What the registrations or sales this match booked first left undone.
    const warnings = (outcome.warnings ?? []).map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en }))
    return NextResponse.json({ data: outcome.data, ...(warnings.length > 0 ? { warnings } : {}) })
  },
  { requireWrite: true },
)
