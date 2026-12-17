import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { sessionFailureResponse } from '@/lib/operations/session'
import { deleteGroupLink, updateGroupLink } from '@/lib/commitments/group-links'
import { UpdateGroupLinkSchema } from '@/lib/commitments/schemas'

/** PATCH /api/commitments/group-links/:id: change a group link, or end it with valid_to. */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'commitments.group-links.update',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, UpdateGroupLinkSchema)
    if (!validation.success) return validation.response
    const outcome = await updateGroupLink({ supabase, companyId, userId: user.id }, id, validation.data, { dryRun: false })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'GROUP_LINK_NOT_FOUND' } },
)

/** DELETE /api/commitments/group-links/:id: remove a link entered by mistake. */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'commitments.group-links.delete',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await deleteGroupLink({ supabase, companyId, userId: user.id }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.dryRun ? outcome.preview : outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'GROUP_LINK_NOT_FOUND' } },
)
