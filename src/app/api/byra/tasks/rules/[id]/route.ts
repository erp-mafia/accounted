import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { byraTaskRoute, taskWriteResponse } from '@/lib/byra/tasks/route'
import { TaskRuleUpdateSchema } from '@/lib/byra/tasks/schemas'
import { endTaskRule, updateTaskRule } from '@/lib/byra/tasks/write'

type Params = { params: Promise<{ id: string }> }

/**
 * PATCH /api/byra/tasks/rules/:id: change a recurring task's title, note,
 * owner or schedule. Body: any of `{ title, note, assignee_user_id, cadence
 * with weekday or month_day }`. Another schedule ends this rule today and
 * starts a new one today, so earlier weeks keep their days and ticks: the
 * answer `{ data: { rule, replaced_rule_id } }` then names the new rule and
 * the one it replaced. 404 for a rule the caller does not reach, 409 for a
 * removed one.
 */
export const PATCH = byraTaskRoute<Params>('byra.tasks.rules.update', async (request, ctx, { params }) => {
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  const validation = await validateBody(request, TaskRuleUpdateSchema)
  if (!validation.success) return validation.response
  return taskWriteResponse(await updateTaskRule(ctx.supabase, ctx.teamId, id, validation.data), ctx)
})

/**
 * DELETE /api/byra/tasks/rules/:id: remove a recurring task. Its rule ends
 * today: it no longer falls due, and the weeks before keep it with their
 * ticks. Answers `{ data: { rule } }`; removing it again changes nothing.
 */
export const DELETE = byraTaskRoute<Params>('byra.tasks.rules.end', async (_request, ctx, { params }) => {
  const { id } = await params
  if (!z.uuid().safeParse(id).success) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  return taskWriteResponse(await endTaskRule(ctx.supabase, ctx.teamId, id, todayIsoStockholm()), ctx)
})
