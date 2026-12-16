import { createServiceClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { toError } from '@/lib/errors/to-error'

/** Why transfer_company_ownership refused the member (its DETAIL on 22023). */
const REFUSED_MEMBER: Record<string, string> = {
  self: 'Du är redan ägare av företaget.',
  not_admin: 'Bara en administratör kan bli ägare. Gör personen till administratör först.',
  team: 'Denna medlem läggs till via teamet och kan inte bli ägare.',
}

/**
 * POST /api/company/members/[id]/owner
 * The owner of the active company hands the owner role to member [id], one of
 * its admins: the member becomes the owner and the caller becomes an admin, in
 * one transaction. Every rule of the hand-over lives in the database function
 * transfer_company_ownership (migration 20261216113000); this route passes the
 * session's user as the one handing over and maps the answer:
 *
 *   - 403 the caller is not the company's owner
 *   - 404 the member is not in the company
 *   - 400 the member is the caller, is not an admin, or comes from a team
 *
 * The function runs under the service client (it is granted to the service
 * role only); the session and its MFA were checked by withRouteContext.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'company_members.transfer_owner',
  async (_request, ctx, { params }) => {
    const { companyId, user, log } = ctx
    const { id: memberId } = await params

    const serviceClient = createServiceClient()
    const { data: newOwnerUserId, error } = await serviceClient.rpc('transfer_company_ownership', {
      p_company_id: companyId,
      p_from_user_id: user.id,
      p_to_member_id: memberId,
    })

    if (error) {
      if (error.code === '42501') {
        return NextResponse.json({ error: 'Bara ägaren kan lämna över företaget.' }, { status: 403 })
      }
      if (error.code === 'P0002') {
        return NextResponse.json({ error: 'Medlem hittades inte.' }, { status: 404 })
      }
      const refused = error.code === '22023' ? REFUSED_MEMBER[error.details ?? ''] : undefined
      if (refused) {
        return NextResponse.json({ error: refused }, { status: 400 })
      }
      log.error('ownership transfer failed', toError(error))
      return NextResponse.json({ error: 'Kunde inte lämna över ägarskapet.' }, { status: 500 })
    }

    log.info('company ownership transferred', { memberId })
    return NextResponse.json({ data: { member_id: memberId, owner_user_id: newOwnerUserId } })
  },
  { requireWrite: true, uuidParams: { id: 'NOT_FOUND' } },
)
