import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { resolveBrandsForTeams } from '@/lib/branding/team-brands'
import { isCompanyOwner, readPendingTakeIn } from '@/lib/clients/take-in'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * GET /api/company/team-transfer: a byrå's open ask to take the active
 * company into its client list (lib/clients/take-in.ts), for the company's
 * owner, who alone answers it. Anyone else gets `request: null`. With the
 * ask comes the byrå's brand domain, where the company opens after a yes
 * (lib/company/home-domain.ts); null when the byrå has no brand.
 */
export const GET = withRouteContext('company_team_transfer.read', async (_request, ctx) => {
  const { companyId, user } = ctx
  const service = createServiceClient()
  if (!(await isCompanyOwner(service, companyId, user.id))) {
    return NextResponse.json({ data: { request: null } })
  }
  const pending = await readPendingTakeIn(service, companyId)
  if (!pending) return NextResponse.json({ data: { request: null } })
  const brand = (await resolveBrandsForTeams([pending.teamId])).get(pending.teamId)
  return NextResponse.json({
    data: {
      request: {
        id: pending.id,
        byra_name: pending.byraName,
        requested_by: pending.requestedBy,
        created_at: pending.createdAt,
        brand_domain: brand?.domain ?? null,
      },
    },
  })
})
