import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import {
  kontantmetodCutoffRefusalForPerson,
  prepareKontantmetodCutoffStaging,
} from '@/lib/pending-operations/kontantmetod-cutoff-staging'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { insertStagedOperation } from '@/lib/pending-operations/stage'
import { createServiceClient } from '@/lib/supabase/server'

const StageCutoffSchema = z
  .object({
    /** tax_period labels of filed VAT periods the person agreed to correct. */
    acknowledge_filed_vat_periods: z.array(z.string().trim().min(1).max(32)).max(40).optional(),
  })
  .strict()

/**
 * POST /api/bookkeeping/fiscal-periods/:id/kontantmetod-cutoff
 *
 * The year-end Kontroll step's button for the kontantmetoden cut-off
 * (BFL 5 kap 2 §): stages post_kontantmetod_cutoff, the same proposal the MCP
 * tool gnubok_post_kontantmetod_cutoff stages (kontantmetod-cutoff-staging.ts),
 * and answers its id. Nothing is posted here: the person approves it under
 * Att göra > Att godkänna, where the approval checks it again.
 *
 * A refusal answers why, in the person's language; a failure that is no
 * refusal (a read that failed) answers as the error it is. A filed VAT period the cut-off changes
 * answers KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED with the tax periods in
 * details.filed_vat_periods; sent back as acknowledge_filed_vat_periods, the
 * proposal is staged and tells the approver that a corrected momsdeklaration
 * is due. The accountant's ROT/RUT carries and the legacy acknowledgement
 * stay with the MCP tool.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'period.kontantmetod_cutoff_stage',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const opLog = log.child({ periodId: id })
    const validation = await validateBody(request, StageCutoffSchema, { log: opLog, operation: 'period.kontantmetod_cutoff_stage' })
    if (!validation.success) return validation.response

    try {
      const prepared = await prepareKontantmetodCutoffStaging(supabase, companyId, {
        fiscalPeriodId: id,
        acknowledgedFiledVatPeriods: validation.data.acknowledge_filed_vat_periods ?? [],
        acknowledgedLegacyInvoiceIds: [],
      })
      if (!prepared) return errorResponseFromCode('PERIOD_NOT_FOUND', opLog, { requestId })

      // A session may only insert agent_chat operations: the staged row is
      // written with the service client, as the person (actor user).
      const { row } = await insertStagedOperation(
        createServiceClient(),
        {
          companyId,
          userId: user.id,
          operationType: 'post_kontantmetod_cutoff',
          title: prepared.title,
          params: prepared.params,
          previewData: prepared.preview,
          actor: { type: 'user', label: user.email ?? null },
          dateForPeriodCheck: prepared.periodEnd,
          ...(prepared.complianceNote ? { complianceNote: prepared.complianceNote } : {}),
        },
        opLog,
      )
      return NextResponse.json({ data: { operation_id: row.id } })
    } catch (err) {
      // A refusal says why in the person's language; anything else (a read
      // that failed) is answered as the error it is, a 5xx and not a refusal.
      const forPerson = kontantmetodCutoffRefusalForPerson(err)
      if (!forPerson) return errorResponse(err, opLog, { requestId })
      const code = (err as { code?: unknown }).code
      return errorResponseFromCode(typeof code === 'string' ? code : 'KONTANTMETOD_CUTOFF_REFUSED', opLog, {
        requestId,
        messageSv: forPerson.messageSv,
        messageEn: forPerson.messageEn,
        details: { filed_vat_periods: forPerson.filedVatPeriods },
      })
    }
  },
  { requireWrite: true, uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)
