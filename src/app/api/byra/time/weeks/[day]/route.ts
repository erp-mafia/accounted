import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { byraTimeRoute, timeWriteResponse } from '@/lib/byra/time/route'
import { TimeWeekLockSchema } from '@/lib/byra/time/schemas'
import { setTimeWeekLock } from '@/lib/byra/time/write'

type Params = { params: Promise<{ day: string }> }

/**
 * PUT /api/byra/time/weeks/:day: lock a person's week (any day of it), or
 * open it again. Body `{ locked, user_id? }`; another person's week only for
 * an owner or admin. Answers `{ data: { user_id, week_start, locked_at } }`.
 */
export const PUT = byraTimeRoute<Params>('byra.time.weeks.lock', async (request, ctx, { params }) => {
  const { day } = await params
  if (!isSaneDateString(day)) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  const validation = await validateBody(request, TimeWeekLockSchema)
  if (!validation.success) return validation.response
  const { locked, user_id: userId } = validation.data
  return timeWriteResponse(await setTimeWeekLock(ctx.supabase, ctx.scope, { day, userId, locked }), ctx)
})
