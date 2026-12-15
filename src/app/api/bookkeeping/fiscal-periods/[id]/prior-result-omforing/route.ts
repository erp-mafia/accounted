import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { supersedeIdenticalProposals } from '@/lib/pending-operations/identical-proposal'
import { operationNumberOf } from '@/lib/pending-operations/operation-number'
import { preparePriorResultOmforing } from '@/lib/pending-operations/prior-result-omforing'
import { insertStagedOperation } from '@/lib/pending-operations/stage'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * POST /api/bookkeeping/fiscal-periods/:id/prior-result-omforing
 *
 * The year-end Kontroll step's button for PRIOR_RESULT_NOT_DISPOSED: stages
 * the omföring of last year's result (AB 2099 to 2098, dated the year's first
 * day), the verifikat the year-end close books for itself, as a create_voucher
 * proposal and answers its id. Nothing is posted here: the person approves it
 * under Att göra > Att godkänna, where the approval checks it again.
 *
 * Refused while the year before still takes verifikat, while the company lock
 * date covers the year's first day, and when there is nothing left to move.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'period.prior_result_omforing_stage',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const opLog = log.child({ periodId: id })

    const prepared = await preparePriorResultOmforing(supabase, companyId, id)
    if (!prepared.ok) return errorResponseFromCode(prepared.code, opLog, { requestId })

    // A session may only insert agent_chat operations: the staged row is
    // written with the service client, as the person (actor user).
    const service = createServiceClient()
    const { row } = await insertStagedOperation(
      service,
      {
        companyId,
        userId: user.id,
        operationType: 'create_voucher',
        title: prepared.title,
        params: prepared.params,
        previewData: prepared.preview,
        actor: { type: 'user', label: user.email ?? null },
      },
      opLog,
    )
    // Pressed again with the books unchanged: the person's older identical
    // card leaves the queue, so one omföring waits for approval, not two.
    await supersedeIdenticalProposals(
      service,
      companyId,
      { id: row.id, operationType: 'create_voucher', params: prepared.params, batchId: null, operationNumber: operationNumberOf(row) },
      { stager: { userId: user.id, actorType: 'user', actorId: null }, actorLabel: user.email ?? null, channel: 'app' },
    )
    return NextResponse.json({ data: { operation_id: row.id } })
  },
  { requireWrite: true, uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)
