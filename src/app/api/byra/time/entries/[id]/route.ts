import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'
import { byraTimeRoute, timeWriteResponse } from '@/lib/byra/time/route'
import { TimeEntryUpdateSchema } from '@/lib/byra/time/schemas'
import { deleteTimeEntry, updateTimeEntry } from '@/lib/byra/time/write'

type Params = { params: Promise<{ id: string }> }

/**
 * PATCH /api/byra/time/entries/:id: change hours. Body: any of `{ kind,
 * company_id | client_name, activity, date, hours, billable_hours, note }`.
 * Hours to bill follow the worked hours while the two are the same. Answers
 * `{ data: { entry } }`; 404 for an entry the caller may not change, 409 for
 * a locked week.
 */
export const PATCH = byraTimeRoute<Params>('byra.time.entries.update', async (request, ctx, { params }) => {
  const { id } = await params
  if (!isUuid(id)) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  const validation = await validateBody(request, TimeEntryUpdateSchema)
  if (!validation.success) return validation.response
  return timeWriteResponse(await updateTimeEntry(ctx.supabase, ctx.scope, id, validation.data), ctx)
})

/** DELETE /api/byra/time/entries/:id: remove hours. Answers `{ data: { id } }`; refusals as for a change. */
export const DELETE = byraTimeRoute<Params>('byra.time.entries.delete', async (_request, ctx, { params }) => {
  const { id } = await params
  if (!isUuid(id)) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  return timeWriteResponse(await deleteTimeEntry(ctx.supabase, ctx.scope, id), ctx)
})
