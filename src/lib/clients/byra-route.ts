import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAuth } from '@/lib/auth/require-auth'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import type { Logger } from '@/lib/logger'
import { getByraMembership } from './fetch-client-overview'

export type ByraMember = {
  ok: true
  supabase: SupabaseClient
  userId: string
  membership: NonNullable<Awaited<ReturnType<typeof getByraMembership>>>
}

/**
 * The opening of a byrå route under /api/clients/:companyId: a session
 * (requireAuth, the sanctioned withRouteContext opt-out of the byrå routes, MFA
 * still enforced; the byrå cockpit has no active-company context) and a
 * membership in a byrå team, else 403 with the route's own sentence.
 */
export async function requireByraMember(
  log: Logger,
  requestId: string,
  refusal: { messageSv: string; messageEn: string },
): Promise<ByraMember | { ok: false; response: Response }> {
  const auth = await requireAuth()
  if (auth.error) return { ok: false, response: auth.error }
  const { user, supabase } = auth
  const membership = await getByraMembership(supabase, user.id)
  if (!membership) return { ok: false, response: errorResponseFromCode('FORBIDDEN', log, { requestId, ...refusal }) }
  return { ok: true, supabase, userId: user.id, membership }
}
