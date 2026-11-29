import { validateBody } from '@/lib/api/validate'
import { byraTaskRoute, taskWriteResponse } from '@/lib/byra/tasks/route'
import { TaskRuleCreateSchema } from '@/lib/byra/tasks/schemas'
import { createTaskRules } from '@/lib/byra/tasks/write'

/**
 * POST /api/byra/tasks/rules: a recurring task for one client company or
 * several at once (one rule per client), from Uppgifter in the byrå cockpit.
 * Body `{ company_ids, title, note?, cadence: 'weekly' | 'monthly', weekday
 * (1 = Monday) | month_day, assignee_user_id }`. The owner must be a member
 * of the byrå team who reaches every chosen client. Answers 201
 * `{ data: { rules } }`; the rules start today.
 */
export const POST = byraTaskRoute('byra.tasks.rules.create', async (request, ctx) => {
  const validation = await validateBody(request, TaskRuleCreateSchema)
  if (!validation.success) return validation.response
  return taskWriteResponse(await createTaskRules(ctx.supabase, ctx.teamId, validation.data), ctx, 201)
})
