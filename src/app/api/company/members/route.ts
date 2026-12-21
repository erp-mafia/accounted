import { createServiceClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getMultiUserState } from '@/lib/entitlements/multi-user'
import { readClientProfileChoice } from '@/lib/company/client-profile'
import { byraAccessHref, byraConnectionsReaching } from '@/lib/byra/access'
import { toError } from '@/lib/errors/to-error'

/**
 * GET /api/company/members
 * Returns members and pending invitations for the current company.
 * Service client on purpose: profiles/emails of other members aren't readable
 * through the caller's RLS context; every query still scopes by companyId.
 *
 * For a byrå's client, `byraReach` says who else reaches the company: how
 * many of the byrå's own connections (agents, API keys, service accounts)
 * reach it, by the derivation the byrå's Åtkomst lists them with
 * (lib/byra/access.ts). For everyone who may open Användare, since it is
 * about who reaches their own company; only the count and the byrå's name,
 * never names or keys, and the link to Åtkomst only for the byrå's owners
 * and admins. Null with no such connection.
 */
export const GET = withRouteContext('company_members.list', async (_request, ctx) => {
  const { companyId, user } = ctx
  const serviceClient = await createServiceClient()

  // Started now, so it runs beside the roster reads. Best-effort: a failed
  // read leaves the line out, never the roster.
  const byraReachRead = byraConnectionsReaching(serviceClient, companyId, user.id).catch((error: unknown) => {
    ctx.log.warn('byrå reach read failed: the line is left out', { error: error instanceof Error ? error.message : String(error) })
    return null
  })

  // Fetch members (source column may not exist if migration not yet applied)
  let members: { id: string; user_id: string; role: string; source?: string; joined_at: string }[] | null = null

  const { data: membersWithSource, error: membersError } = await serviceClient
    .from('company_members')
    .select('id, user_id, role, source, joined_at')
    .eq('company_id', companyId)
    .order('joined_at', { ascending: true })

  if (membersError) {
    // Fallback: query without source column
    const { data: membersFallback, error: fallbackError } = await serviceClient
      .from('company_members')
      .select('id, user_id, role, joined_at')
      .eq('company_id', companyId)
      .order('joined_at', { ascending: true })

    if (fallbackError) {
      ctx.log.error('members read failed', toError(fallbackError))
      return NextResponse.json({ error: 'Kunde inte hämta medlemmar.' }, { status: 500 })
    }
    members = (membersFallback || []).map((m) => ({ ...m, source: 'direct' as const }))
  } else {
    members = membersWithSource
  }

  // Emails and names from profiles: the name is what attribution lines read
  // ("Claude åt Jonas Ek", lib/attribution).
  const userIds = (members || []).map((m) => m.user_id)
  const { data: profiles } = userIds.length > 0
    ? await serviceClient
        .from('profiles')
        .select('id, email, full_name')
        .in('id', userIds)
    : { data: [] }

  const emailMap = new Map((profiles || []).map((p) => [p.id, p.email]))
  const nameMap = new Map((profiles || []).map((p) => [p.id, (p.full_name as string | null)?.trim() || null]))

  // Fetch pending company invitations
  const { data: invitations } = await serviceClient
    .from('company_invitations')
    .select('id, email, role, status, expires_at, created_at, invitee_asked_for_link_at')
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })

  // Get current user's role
  const currentMember = members?.find((m) => m.user_id === user.id)
  const canInvite = currentMember?.role === 'owner' || currentMember?.role === 'admin'

  // Multi-user seat gate: when the company is frozen (no multi_user grant
  // active or in grace), the invite POST answers 403, so the UI swaps the
  // invite form for the paid-plan upsell instead of a dead form.
  // The byrå's profile choice (Profiles and Suggestions): present only when
  // the company is a client on the caller's byrå team. The invite form then
  // requires a profile for the client; everyone else's form is unchanged.
  const [multiUserAccess, profileChoice] = canInvite
    ? await Promise.all([
        getMultiUserState(serviceClient, companyId),
        readClientProfileChoice(serviceClient, companyId, user.id),
      ])
    : [null, null]
  const byraReach = await byraReachRead

  return NextResponse.json({
    data: {
      members: (members || []).map((m) => ({
        id: m.id,
        user_id: m.user_id,
        email: emailMap.get(m.user_id) || '',
        full_name: nameMap.get(m.user_id) ?? null,
        role: m.role,
        source: m.source,
        joined_at: m.joined_at,
        is_current_user: m.user_id === user.id,
      })),
      invitations: invitations || [],
      canInvite,
      inviteRequiresUpgrade: multiUserAccess?.state === 'frozen',
      profileChoice,
      byraReach:
        byraReach && byraReach.connections > 0
          ? {
              byraName: byraReach.teamName,
              count: byraReach.connections,
              accessHref: byraReach.viewerManagesByra ? byraAccessHref(companyId) : null,
            }
          : null,
    },
  })
})
