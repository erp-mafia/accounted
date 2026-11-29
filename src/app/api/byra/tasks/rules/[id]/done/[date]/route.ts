import { z } from 'zod'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { byraTaskRoute, taskWriteResponse, type ByraTaskRouteContext } from '@/lib/byra/tasks/route'
import { setTaskDone } from '@/lib/byra/tasks/write'

type Params = { params: Promise<{ id: string; date: string }> }

/** The rule id and due date of the path, or the answer for a path that names no task. */
async function pathTask(
  params: Params['params'],
  ctx: ByraTaskRouteContext,
): Promise<{ ok: true; id: string; date: string } | { ok: false; response: Response }> {
  const { id, date } = await params
  if (!z.uuid().safeParse(id).success) {
    return { ok: false, response: errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId }) }
  }
  if (!isSaneDateString(date)) {
    return {
      ok: false,
      response: errorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        messageSv: 'Datumet ska skrivas ÅÅÅÅ-MM-DD.',
        messageEn: 'The date is written YYYY-MM-DD.',
      }),
    }
  }
  return { ok: true, id, date }
}

/**
 * PUT /api/byra/tasks/rules/:id/done/:date: tick the task of that due date
 * done. The tick records the caller and the time; ticking a day already done
 * keeps the first tick. Answers `{ data: { done: { rule_id,
 * occurrence_date, done_by, done_at } } }`. 400 for a day the task does not
 * fall due on, 404 for a rule the caller does not reach.
 */
export const PUT = byraTaskRoute<Params>('byra.tasks.done.set', async (_request, ctx, { params }) => {
  const task = await pathTask(params, ctx)
  if (!task.ok) return task.response
  return taskWriteResponse(await setTaskDone(ctx.supabase, ctx.teamId, task.id, task.date, true), ctx)
})

/**
 * DELETE /api/byra/tasks/rules/:id/done/:date: take the tick back, whoever
 * made it. Answers `{ data: { done: null } }`, also when the day was not ticked.
 */
export const DELETE = byraTaskRoute<Params>('byra.tasks.done.clear', async (_request, ctx, { params }) => {
  const task = await pathTask(params, ctx)
  if (!task.ok) return task.response
  return taskWriteResponse(await setTaskDone(ctx.supabase, ctx.teamId, task.id, task.date, false), ctx)
})
