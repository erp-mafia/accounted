/**
 * PATCH /api/vat/registrations/[id]: change or archive a VAT registration in
 * another country. The rules live in lib/vat/vat-registrations.ts, shared with
 * the v1 operation vat-registrations.update and gnubok_update_vat_registration.
 */
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { UpdateVatRegistrationSchema } from '@/lib/api/schemas'
import { sessionFailureResponse } from '@/lib/operations/session'
import { updateVatRegistration } from '@/lib/vat/vat-registrations'

export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'vat.registrations.update',
  async (request, ctx, { params }) => {
    const { id } = await params
    const { supabase, companyId, user, log, requestId } = ctx
    const validation = await validateBody(request, UpdateVatRegistrationSchema)
    if (!validation.success) return validation.response

    const outcome = await updateVatRegistration({ supabase, companyId, userId: user.id, log }, id, validation.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'VAT_REGISTRATION_NOT_FOUND' } },
)
