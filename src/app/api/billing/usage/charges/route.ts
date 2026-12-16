import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { getCompanyRole } from '@/lib/auth/require-write'
import { sessionFailureResponse } from '@/lib/operations/session'
import { createServiceClient } from '@/lib/supabase/server'
import { USAGE_KINDS } from '@/lib/usage/kinds'
import { closeUsageCharge } from '@/lib/usage/requests'

const QuerySchema = z.object({ kind: z.enum(USAGE_KINDS) })

/**
 * DELETE /api/billing/usage/charges?kind=signing: turns off the charge for a
 * priced service, bank payments included, so it stops at what is included
 * again. The same people who turn it on (lib/usage/openers.ts): 403 for
 * anyone else. A charge that is off already answers the same. What was used
 * while it was on is billed with the month. 400 for a kind that has no
 * charge to turn off. Cookie session only: no agent changes a charge.
 */
export const DELETE = withRouteContext(
  'billing.usage.charge_close',
  async (request, { supabase, companyId, user, role, log, requestId }) => {
    const query = validateQuery(request, QuerySchema, { log, operation: 'billing.usage.charge_close' })
    if (!query.success) return query.response
    const resolved = await getCompanyRole(supabase, user.id, { companyId, role })
    if (!resolved.ok) return resolved.response
    // The table has no browser-session write: the charge is the server's to close.
    const outcome = await closeUsageCharge(
      createServiceClient(),
      { companyId, userId: user.id, email: user.email ?? null, log, role: resolved.role },
      query.data.kind,
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
