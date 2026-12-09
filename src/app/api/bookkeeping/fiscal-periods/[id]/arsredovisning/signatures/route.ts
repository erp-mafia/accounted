import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { SignatoryCreateSchema } from '@/lib/bokslut/arsredovisning/workflow-schemas'
import {
  addArsredovisningSignatory,
  listArsredovisningSignatories,
} from '@/lib/bokslut/arsredovisning/workflow-service'
import { sessionFailureResponse } from '@/lib/operations/session'

/** The roster, read as operation arsredovisning.list-signatories reads it: 404 for a period that is not the company's. */
export const GET = withRouteContext(
  'period.arsredovisning_signatures_list',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx
    const outcome = await listArsredovisningSignatories({ supabase, companyId, userId: ctx.user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return sessionFailureResponse({ ok: false, code: 'INTERNAL_ERROR' }, log, requestId)
    return NextResponse.json({ data: outcome.data })
  },
  { uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)

/** Rules in workflow-service.ts, shared with operation arsredovisning.add-signatory. */
export const POST = withRouteContext(
  'period.arsredovisning_signatures_create',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const validation = await validateBody(request, SignatoryCreateSchema)
    if (!validation.success) return validation.response
    const outcome = await addArsredovisningSignatory(
      { supabase, companyId, userId: user.id, log },
      id,
      validation.data,
      { dryRun: false },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'PERIOD_NOT_FOUND' } },
)
