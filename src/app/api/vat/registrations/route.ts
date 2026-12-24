/**
 * /api/vat/registrations: the company's VAT registrations in other countries.
 *
 * GET  : list them with their accounts; ?include_archived=true for the
 *        archived ones too.
 * POST : add one, with new accounts for what the body names none for.
 *
 * The rules live in lib/vat/vat-registrations.ts, shared with the v1
 * operations vat-registrations.* and their MCP tools.
 */
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { CreateVatRegistrationSchema, ListVatRegistrationsQuerySchema } from '@/lib/api/schemas'
import { sessionFailureResponse } from '@/lib/operations/session'
import { createVatRegistration, listVatRegistrations } from '@/lib/vat/vat-registrations'

export const GET = withRouteContext('vat.registrations.list', async (request, ctx) => {
  const { supabase, companyId, user, log, requestId } = ctx
  const query = validateQuery(request, ListVatRegistrationsQuerySchema, { log, operation: 'vat.registrations.list' })
  if (!query.success) return query.response

  const outcome = await listVatRegistrations({ supabase, companyId, userId: user.id, log }, query.data)
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
  return NextResponse.json({ data: outcome.data })
})

export const POST = withRouteContext(
  'vat.registrations.create',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const validation = await validateBody(request, CreateVatRegistrationSchema)
    if (!validation.success) return validation.response

    const outcome = await createVatRegistration({ supabase, companyId, userId: user.id, log }, validation.data)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data }, { status: 201 })
  },
  { requireWrite: true },
)
