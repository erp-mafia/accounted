import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { disconnectBankFeedConnection, getBankFeedConnection, switchBankFeedAccount } from '@/lib/bank-feed/service'
import { requireCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { sessionFailureResponse } from '@/lib/operations/session'

/** GET /api/bank/open-payments/connections/:id: one connection as the dashboard shows it. */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bank_feed.connection',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await getBankFeedConnection({ supabase, companyId, userId: user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
)

const SwitchAccountSchema = z.object({
  account_uid: z.string().min(1),
  enabled: z.boolean(),
})

/**
 * PATCH /api/bank/open-payments/connections/:id: one of the connection's
 * accounts on or off, the others left as they are. Switching one off needs
 * no plan, as removing the connection does not.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bank_feed.switch_account',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, SwitchAccountSchema)
    if (!validation.success) return validation.response
    const { account_uid: uid, enabled } = validation.data
    if (enabled) {
      const blocked = await requireCapability(supabase, companyId, CAPABILITY.bank_sync)
      if (blocked) return blocked
    }
    const outcome = await switchBankFeedAccount({ supabase, companyId, userId: user.id, log }, { connectionId: id, uid, enabled })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data, warnings: outcome.warnings ?? [] })
  },
  { requireWrite: true },
)

/**
 * DELETE /api/bank/open-payments/connections/:id: remove the connection
 * (history stays, cash-account claims are released) and end its consent at
 * the bank under the openpayments revocation claim.
 */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bank_feed.disconnect',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await disconnectBankFeedConnection({ supabase, companyId, userId: user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
