import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { OwnerDebtSettingsSchema, saveOwnerDebtSettings } from '@/lib/owner-debt/settings'

/** PUT /api/owner-debt/settings: where the computation starts, the owner accounts, the margin and the ledger adjustments. */
export const PUT = withRouteContext(
  'owner_debt.settings_put',
  async (request, ctx) => {
    const validation = await validateBody(request, OwnerDebtSettingsSchema)
    if (!validation.success) return validation.response
    await saveOwnerDebtSettings(ctx.supabase, ctx.companyId, ctx.user.id, validation.data)
    return NextResponse.json({ data: validation.data })
  },
  { requireWrite: true },
)
