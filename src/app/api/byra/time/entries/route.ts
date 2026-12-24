import { validateBody } from '@/lib/api/validate'
import { byraTimeRoute, timeWriteResponse } from '@/lib/byra/time/route'
import { TimeEntryCreateSchema } from '@/lib/byra/time/schemas'
import { writeTimeEntries } from '@/lib/byra/time/write'

/**
 * POST /api/byra/time/entries: hours of one day, from Tid in the byrå
 * cockpit. Body `{ kind?, company_id? | client_name?, activity?, date, hours,
 * billable_hours?, note? }`: a client company or a named customer, the firm's
 * own work (internal) or absence. Answers 201 `{ data: { entries: [entry] } }`;
 * 404 for a client the caller does not reach, 409 for a locked week.
 */
export const POST = byraTimeRoute('byra.time.entries.create', async (request, ctx) => {
  const validation = await validateBody(request, TimeEntryCreateSchema)
  if (!validation.success) return validation.response
  return timeWriteResponse(await writeTimeEntries(ctx.supabase, ctx.scope, [validation.data]), ctx, 201)
})
