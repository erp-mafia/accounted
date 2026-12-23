import { validateBody } from '@/lib/api/validate'
import { saveAgreement } from '@/lib/byra/time/invoicing/agreements'
import { invoicingScope } from '@/lib/byra/time/invoicing/load'
import { AgreementSchema } from '@/lib/byra/time/invoicing/schemas'
import { byraTimeRoute, timeWriteResponse } from '@/lib/byra/time/route'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * PUT /api/byra/time/invoicing/agreement: what one client pays, the whole
 * agreement (lib/byra/time/invoicing/schemas.ts). The next invoice follows
 * it. For the byrå team's owners and admins.
 */
export const PUT = byraTimeRoute('byra.time.invoicing.agreement', async (request, ctx) => {
  const validation = await validateBody(request, AgreementSchema)
  if (!validation.success) return validation.response
  const scope = await invoicingScope(createServiceClient(), ctx.scope)
  return timeWriteResponse(scope.ok ? await saveAgreement(scope.data, validation.data) : scope, ctx)
})
