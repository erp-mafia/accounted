import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import {
  StepApprovalSchema,
  StepApprovalWithdrawSchema,
  approveStep,
  listStepApprovals,
  withdrawStepApproval,
} from '@/lib/bokslut/arsredovisning/step-approvals'

/**
 * The approved steps of the nine-step årsredovisning (step-approvals.ts):
 * GET lists them, PUT approves a step as it reads now, DELETE withdraws an
 * approval. A person's own working note, so there is no v1 or MCP door.
 */

async function ownsPeriod(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()
  // A read that failed says nothing about the period: thrown, it answers 500, not 404.
  if (error) throw error
  return Boolean(data)
}

export const GET = withRouteContext(
  'period.arsredovisning_step_approvals_list',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx
    try {
      if (!(await ownsPeriod(supabase, companyId, id))) {
        return errorResponseFromCode('PERIOD_NOT_FOUND', log, { requestId })
      }
      const data = await listStepApprovals(supabase, companyId, id)
      return NextResponse.json({ data })
    } catch (err) {
      return errorResponse(err, log, { requestId })
    }
  },
  { uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)

export const PUT = withRouteContext(
  'period.arsredovisning_step_approvals_approve',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const validation = await validateBody(request, StepApprovalSchema)
    if (!validation.success) return validation.response
    try {
      if (!(await ownsPeriod(supabase, companyId, id))) {
        return errorResponseFromCode('PERIOD_NOT_FOUND', log, { requestId })
      }
      const outcome = await approveStep(supabase, {
        companyId,
        fiscalPeriodId: id,
        userId: user.id,
        stepKey: validation.data.step_key,
        fingerprint: validation.data.fingerprint,
      })
      if (!outcome.ok) return errorResponseFromCode(outcome.code, log, { requestId })
      return NextResponse.json({ data: outcome.approval })
    } catch (err) {
      return errorResponse(err, log, { requestId })
    }
  },
  { requireWrite: true, uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)

export const DELETE = withRouteContext(
  'period.arsredovisning_step_approvals_withdraw',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx
    const validation = validateQuery(request, StepApprovalWithdrawSchema)
    if (!validation.success) return validation.response
    try {
      if (!(await ownsPeriod(supabase, companyId, id))) {
        return errorResponseFromCode('PERIOD_NOT_FOUND', log, { requestId })
      }
      const outcome = await withdrawStepApproval(supabase, {
        companyId,
        fiscalPeriodId: id,
        stepKey: validation.data.step_key,
      })
      if (!outcome.ok) return errorResponseFromCode(outcome.code, log, { requestId })
      return new NextResponse(null, { status: 204 })
    } catch (err) {
      return errorResponse(err, log, { requestId })
    }
  },
  { requireWrite: true, uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)
