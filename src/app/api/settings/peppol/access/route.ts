import { NextResponse } from 'next/server'
import { z } from 'zod'
import { privateNoStore } from '@/lib/api/private-no-store'
import { validateBody } from '@/lib/api/validate'
import { withRouteContext } from '@/lib/api/with-route-context'
import { PeppolAccessRequestSchema, requestPeppolAccessForCompany } from '@/lib/invoices/peppol-settings-service'
import { sessionFailureResponse } from '@/lib/operations/session'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * The settings page's body: the access request, with the add-on's monthly
 * price as the page stated it beside the button (whole öre).
 */
const PageRequestSchema = PeppolAccessRequestSchema.extend({
  addon_monthly_ore: z.number().int().min(0).nullish(),
})

/**
 * POST /api/settings/peppol/access: the company asks for Peppol access.
 *
 * Writes the request row (service role; the browser cannot grant itself
 * anything) and applies the plan rule at once: a paying company whose Peppol
 * is part of its plan, or whose add-on is open, has Peppol when this
 * answers. The settings page states the add-on's price beside the button and
 * sends it (addon_monthly_ore), so the order of an owner or an admin of a
 * company with a payer opens the add-on here too, at that price, and Peppol
 * is on when this answers; so does a press on an order that still waits for
 * the add-on. A stated price that is not today's opens nothing and the
 * answer carries today's (addon_price_changed). Otherwise the answer says
 * what is still needed (plan_required, addon_required). The
 * rules live in lib/invoices/peppol-settings-service.ts, shared with the v1
 * operation peppol.request-access, which opens no add-on.
 */
export const POST = withRouteContext(
  'settings.peppol.access.request',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, PageRequestSchema)
    if (!validation.success) return validation.response
    const { addon_monthly_ore: addonMonthlyOre, ...input } = validation.data

    const outcome = await requestPeppolAccessForCompany(
      { supabase, companyId, userId: user.id, log },
      input,
      { service: createServiceClient(), addonPriceStatedOre: addonMonthlyOre ?? null },
    )
    if (!outcome.ok) return privateNoStore(sessionFailureResponse(outcome, log, requestId))
    if (outcome.dryRun) return privateNoStore(NextResponse.json({ data: outcome.preview }))
    return privateNoStore(NextResponse.json(
      {
        data: {
          access: outcome.data.access,
          plan_required: outcome.data.plan_required,
          addon_required: outcome.data.addon_required,
          ...(outcome.data.addon_price_changed ? { addon_price_changed: outcome.data.addon_price_changed } : {}),
        },
      },
      { status: outcome.data.created ? 201 : 200 },
    ))
  },
  { requireWrite: true },
)
