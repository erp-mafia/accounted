/**
 * GET /api/v1/byra/tasks: the accounting firm's recurring tasks of one week,
 * across the clients the key's user reaches (#4166), as Uppgifter in the
 * app shows them: by day, the ones left undone in earlier weeks as late, and
 * the rules behind them.
 *
 * Company-less, like /portfolio: the clients are the ones
 * byra_task_clients_for answers for the key's user in their byrå team, and
 * always within the key's own company allowlist. The writes are per client
 * company (/companies/{companyId}/byra-tasks, lib/operations/byra-tasks.ts).
 */
import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { loadByraTasksForAgent } from '@/lib/byra/tasks/load'
import { TASK_CADENCES } from '@/lib/byra/tasks/schedule'
import { byraTaskWeekWire, ownerFilterOf } from '@/lib/byra/tasks/wire'

const Query = z.object({
  week: saneIsoDateSchema.optional().describe('Any day of the week to read, YYYY-MM-DD. Omitted: this week.'),
  owner: z
    .union([z.literal('none'), z.string().uuid()])
    .optional()
    .describe('Only the tasks of this team member (a user id), or none for the tasks without an owner.'),
})

const Done = z.object({
  done_by_user_id: z.string().uuid().nullable(),
  done_by_name: z.string().nullable(),
  done_at: z.string(),
})

const Task = z.object({
  rule_id: z.string().uuid(),
  company_id: z.string().uuid(),
  company_name: z.string(),
  title: z.string(),
  note: z.string().nullable(),
  due_date: z.string().describe('The day it falls due, YYYY-MM-DD: the date to tick.'),
  owner_user_id: z.string().uuid().nullable().describe('Null: no owner, or the owner no longer reaches the client.'),
  owner_name: z.string().nullable(),
  done: Done.nullable(),
  late: z.boolean().describe('Open and its due date has passed.'),
})

const Rule = z.object({
  rule_id: z.string().uuid(),
  company_id: z.string().uuid(),
  company_name: z.string(),
  title: z.string(),
  note: z.string().nullable(),
  cadence: z.enum(TASK_CADENCES),
  weekday: z.number().int().nullable(),
  month_day: z.number().int().nullable(),
  month: z.number().int().nullable().describe('Yearly: the month. Quarterly: the first of its four months in a year, 1 to 3.'),
  owner_user_id: z.string().uuid().nullable(),
  owner_name: z.string().nullable(),
  starts_on: z.string(),
})

const ByraTaskWeek = z.object({
  team: z.object({ id: z.string().uuid(), name: z.string() }),
  week: z.object({ start: z.string(), end: z.string(), label: z.string(), is_current: z.boolean() }),
  summary: z.object({ tasks: z.number().int(), done: z.number().int(), late: z.number().int() }),
  late: z.array(Task).describe('On the current week only: the tasks of the rules in force left undone in the 13 weeks before it (a yearly task: the 52 weeks).'),
  days: z.array(z.object({ date: z.string(), tasks: z.array(Task) })),
  rules: z.array(Rule).describe('The recurring tasks in force.'),
  people: z
    .array(z.object({ user_id: z.string().uuid(), name: z.string(), is_you: z.boolean(), company_ids: z.array(z.string().uuid()) }))
    .describe('The team, and the clients each can own and tick tasks for.'),
})

const EXAMPLE_TASK = {
  rule_id: '5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f',
  company_id: '8fd5b1f4-0000-4000-8000-000000000001',
  company_name: 'Acme AB',
  title: 'Leverantörsreskontra',
  note: null,
  due_date: '2026-11-26',
  owner_user_id: '0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f',
  owner_name: 'Sara Lind',
  done: null,
  late: true,
}

registerEndpoint({
  operation: 'byra-tasks.week',
  method: 'GET',
  path: '/api/v1/byra/tasks',
  summary: "The accounting firm's recurring tasks of one week, across the clients the key reaches.",
  description:
    "The week under Uppgifter in the app: every task that falls due that week on a client the key's user reaches in their byrå team, by day, done (who and when) or open, late when its due date has passed; on the current week also the tasks left undone in the 13 weeks before (late; a yearly task in the 52 weeks before). rules lists the recurring tasks in force, people the team and the clients each can own. The tasks are computed from the rules: there is nothing to create per week. owner narrows to one person's tasks, or none for the ones without an owner.",
  useWhen: 'Seeing what the firm has to do this week and what is late, one person\'s list, or finding the rule_id and due_date to tick a task (POST /companies/{companyId}/byra-tasks/{id}/complete).',
  doNotUseFor:
    "A company's statutory deadlines (GET /companies/{companyId}/deadlines) or the clients' bookkeeping status (GET /portfolio/overview).",
  pitfalls: [
    "A key user in no byrå team gets 404. A client the key's allowlist leaves out, or one the user does not reach in the team, is not in the answer.",
    'late lists earlier weeks on the current week only; on another week a past task that is open is marked late in its own day.',
    'Ticks are per due date: tick with the task\'s due_date, not today.',
  ],
  example: {
    response: {
      data: {
        team: { id: '2a7a9e8c-4c2e-4a68-9a1a-4f0f6f3f2a10', name: 'Siffra Redovisning' },
        week: { start: '2026-11-23', end: '2026-11-29', label: '2026-W48', is_current: true },
        summary: { tasks: 1, done: 0, late: 1 },
        late: [],
        days: [{ date: '2026-11-26', tasks: [EXAMPLE_TASK] }],
        rules: [
          {
            rule_id: EXAMPLE_TASK.rule_id,
            company_id: EXAMPLE_TASK.company_id,
            company_name: 'Acme AB',
            title: 'Leverantörsreskontra',
            note: null,
            cadence: 'weekly',
            weekday: 4,
            month_day: null,
            month: null,
            owner_user_id: EXAMPLE_TASK.owner_user_id,
            owner_name: 'Sara Lind',
            starts_on: '2026-11-02',
          },
        ],
        people: [{ user_id: EXAMPLE_TASK.owner_user_id, name: 'Sara Lind', is_you: true, company_ids: [EXAMPLE_TASK.company_id] }],
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'companies:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: Query },
  response: { success: dataEnvelope(ByraTaskWeek) },
})

export const GET = withApiV1('byra-tasks.week', async (request, ctx) => {
  const url = new URL(request.url)
  const parsed = Query.safeParse({
    week: url.searchParams.get('week') ?? undefined,
    owner: url.searchParams.get('owner') ?? undefined,
  })
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)

  const data = await loadByraTasksForAgent(ctx.supabase, ctx.userId, {
    week: parsed.data.week,
    restrictTo: ctx.allowedCompanyIds,
  })
  if (!data) {
    return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
      requestId: ctx.requestId,
      messageSv: 'Nyckelns användare är inte med i någon byrås team.',
      messageEn: "The key's user is not in an accounting firm's team.",
    })
  }
  if (!data.available) {
    return v1ErrorResponseFromCode('TRANSIENT_ERROR', ctx.log, {
      requestId: ctx.requestId,
      messageSv: 'Byråns uppgifter är inte på plats ännu. Försök igen om en stund.',
      messageEn: "The firm's tasks are not available yet. Try again in a moment.",
    })
  }
  return ok(byraTaskWeekWire(data, ownerFilterOf(parsed.data.owner)), { requestId: ctx.requestId })
})
