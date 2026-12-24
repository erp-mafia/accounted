import { validateBody } from '@/lib/api/validate'
import { saveInvoicingSettings } from '@/lib/byra/time/invoicing/agreements'
import { TimeInvoicingSettingsSchema } from '@/lib/byra/time/invoicing/schemas'
import { byraTimeRoute, timeWriteResponse } from '@/lib/byra/time/route'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * PUT /api/byra/time/invoicing/settings: the company the byrå invoices its
 * hours from, and its hourly price. Body `{ company_id, default_hourly_rate }`.
 * For the team's owners and admins, who must be able to write in the company;
 * 409 once hours are invoiced from another one.
 */
export const PUT = byraTimeRoute('byra.time.invoicing.settings', async (request, ctx) => {
  const validation = await validateBody(request, TimeInvoicingSettingsSchema)
  if (!validation.success) return validation.response
  return timeWriteResponse(await saveInvoicingSettings(createServiceClient(), ctx.scope, validation.data), ctx)
})
