/**
 * The byrå's recurring tasks for agents (#4166): create a task for a client,
 * change it, remove it, and tick a day it fell due on, on the client company
 * of the call. The week's tasks across the clients is a read of its own
 * (GET /api/v1/byra/tasks, gnubok_list_byra_tasks), since it spans companies.
 *
 * Thin wrappers over lib/byra/tasks/write.ts, the service the dashboard's
 * Uppgifter page writes through, so the rules are the same on every door. A
 * task is the firm's planning: no verifikat, period or filing is touched and
 * nothing is sent anywhere, so the writes commit on the call under
 * tasks:write (DIRECT_WRITE_SCOPES), as the liquidity forecast's rows do.
 *
 * Authorization: the door has established that the key's user is a
 * non-viewer member of the client company. The task rule asks the rest of
 * the database (byra_task_clients_for): the user is a member of the byrå
 * team the client belongs to.
 */
import { z } from 'zod'
import { isMissingRpcSignature } from '@/lib/bookkeeping/actor-rpc'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { TASK_CADENCES } from '@/lib/byra/tasks/schedule'
import { TaskRuleCreateSchema, TaskRuleUpdateSchema } from '@/lib/byra/tasks/schemas'
import { createTaskRules, endTaskRule, setTaskDone, updateTaskRule, type TaskWriteResult, type TaskWriteScope } from '@/lib/byra/tasks/write'
import type { TaskRuleRow, TaskTickRow } from '@/lib/byra/tasks/week'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const RuleSchema = z.object({
  rule_id: z.string().uuid(),
  company_id: z.string().uuid().describe('The client company the task is for.'),
  title: z.string(),
  note: z.string().nullable(),
  cadence: z.enum(TASK_CADENCES),
  weekday: z.number().int().nullable().describe('Weekly: the ISO weekday it falls due, 1 = Monday ... 7 = Sunday.'),
  month_day: z.number().int().nullable().describe('Monthly, quarterly and yearly: the day of the month; a shorter month uses its last day.'),
  month: z
    .number()
    .int()
    .nullable()
    .describe('Yearly: the month, 1 = January ... 12 = December. Quarterly: the first of its four months in a year, 1 to 3 (2 = February, May, August and November).'),
  owner_user_id: z.string().uuid().nullable().describe('The team member who owns the task.'),
  starts_on: z.string().describe('YYYY-MM-DD: the first day it can fall due.'),
  ended_on: z.string().nullable().describe('YYYY-MM-DD: the first day without it, once removed or rescheduled; null while in force.'),
})

const TickSchema = z.object({
  done_by_user_id: z.string().uuid().nullable(),
  done_at: z.string(),
})

const EXAMPLE_RULE = {
  rule_id: '5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f',
  company_id: '8fd5b1f4-0000-4000-8000-000000000001',
  title: 'Leverantörsreskontra',
  note: null,
  cadence: 'weekly',
  weekday: 4,
  month_day: null,
  month: null,
  owner_user_id: '0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f',
  starts_on: '2026-11-30',
  ended_on: null,
}

const SCHEDULE_PITFALL =
  'cadence weekly takes weekday (1 = Monday ... 7 = Sunday); monthly takes month_day (1-31); quarterly and yearly take month (1-12) and month_day. A field the cadence does not use is refused. A quarterly task falls due in month and every third month from it, so any of its four months names the same schedule and the answer gives the first (month 5 comes back as 2). A month shorter than month_day uses its last day.'
const CLIENT_PITFALL =
  "The company in the path is the client: the key's user must be in the byrå team the client belongs to (FORBIDDEN otherwise) and may not only read it."

const ruleWire = (rule: TaskRuleRow) => ({
  rule_id: rule.id,
  company_id: rule.company_id,
  title: rule.title,
  note: rule.note,
  cadence: rule.cadence,
  weekday: rule.weekday,
  month_day: rule.month_day,
  month: rule.month,
  owner_user_id: rule.assignee_user_id,
  starts_on: rule.starts_on,
  ended_on: rule.ended_on,
})

const tickWire = (tick: TaskTickRow | null) => (tick ? { done_by_user_id: tick.done_by, done_at: tick.done_at } : null)

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/**
 * The byrå team the call's client belongs to, if the key's user may write its
 * tasks: the user is in that team, and a member of the client who writes.
 * The scope names the client as the database spells its id.
 */
async function clearedScope(ctx: OperationContext, dryRun: boolean): Promise<(TaskWriteScope & { companyId: string }) | Failure> {
  // Asked for this client alone: all of a user's clients can pass PostgREST's 1000-row cap.
  const { data, error } = await ctx.supabase
    .rpc('byra_task_clients_for', { p_user_id: ctx.userId, p_for_write: true })
    .eq('company_id', ctx.companyId)
  if (error) {
    // The code shipped before its migration.
    if (isMissingRpcSignature(error)) {
      return {
        ok: false,
        code: 'TRANSIENT_ERROR',
        messageSv: 'Byråns uppgifter är inte på plats ännu. Försök igen om en stund.',
        messageEn: "The firm's tasks are not available yet. Try again in a moment.",
      }
    }
    throw error
  }
  // A door passes the id as the caller wrote it; the gates before this one and Postgres take any case.
  const wanted = ctx.companyId.toLowerCase()
  const pair = ((data ?? []) as Array<{ team_id: string; company_id: string }>).find((row) => row.company_id.toLowerCase() === wanted)
  if (!pair) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      messageSv: 'Företaget är inte en klient till en byrå du är med i, eller så kan du bara läsa det. Uppgifter finns för byråns klienter.',
      messageEn: 'The company is not a client of an accounting firm you are in, or you can only read it. Tasks are for the firm\'s clients.',
    }
  }
  return { teamId: pair.team_id, userId: ctx.userId, companyId: pair.company_id, dryRun }
}

/** A write's answer in the operation's terms: its data shaped by `wire`, its preview, or its refusal. */
function outcome<T, O>(result: TaskWriteResult<T>, wire: (data: T) => O): OperationOutcome<O> {
  if (!result.ok) {
    return {
      ok: false,
      code: result.code,
      messageSv: result.messageSv,
      messageEn: result.messageEn,
      ...(result.details ? { details: result.details } : {}),
    }
  }
  if (result.dryRun) return { ok: true, dryRun: true, preview: result.preview }
  return { ok: true, data: wire(result.data) }
}

/** A body the shared task schemas refuse, as the door's validation error. */
function invalid(error: z.ZodError): Failure {
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { issues: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })) },
  }
}

export const byraTasksCreate = defineOperation({
  id: 'byra-tasks.create',
  kind: 'write',
  scope: 'tasks:write',
  risk: 'low',
  // Removing it the same day (byra-tasks.remove) leaves no day it fell due on.
  reversible: true,
  docs: {
    summary: 'Create a recurring task of the accounting firm for this client company.',
    description:
      'Adds a recurring task to the firm\'s Uppgifter for the client company in the path, as Ny uppgift in the app does: a title, weekly on a weekday or on a day of the month every month, quarter or year, an owner from the firm\'s team (the key\'s user when left out) and an optional note. It starts today and falls due on its days from then on; nothing is copied into rows. Not bookkeeping: no verifikat, period or filing is touched, so it is written directly (no approval) under tasks:write. Dry-runnable.',
    useWhen: 'The firm sets up work it does for a client again and again, e.g. the supplier ledger every Thursday, payslips on the 15th, the quarterly VAT or the yearly closing.',
    doNotUseFor:
      'A one-off date or a statutory deadline: those are the company\'s deadlines (gnubok_list_deadlines). Several clients: call once per client (their ids: gnubok_list_companies, or gnubok_client_overview with scope team).',
    pitfalls: [
      SCHEDULE_PITFALL,
      CLIENT_PITFALL,
      'The owner must be a member of the firm\'s team who can write for the client (VALIDATION_ERROR otherwise); gnubok_list_byra_tasks lists the team (people) and the clients each can own.',
    ],
    example: {
      request: { title: 'Leverantörsreskontra', cadence: 'weekly', weekday: 4 },
      response: { data: { rule: EXAMPLE_RULE }, meta: META },
    },
  },
  input: z
    .object({
      title: z.string().describe('What is to be done, at most 200 characters.'),
      cadence: z.enum(TASK_CADENCES).describe('weekly, monthly, quarterly or yearly.'),
      weekday: z.number().int().optional().describe('Weekly: 1 = Monday ... 7 = Sunday.'),
      month_day: z.number().int().optional().describe('Monthly, quarterly and yearly: 1-31; a shorter month uses its last day.'),
      month: z.number().int().optional().describe('Quarterly and yearly: 1-12, a month it falls due in.'),
      assignee_user_id: z.string().uuid().optional().describe("The owner, a member of the firm's team. Left out: the key's user."),
      note: z.string().optional().describe('At most 2000 characters.'),
    })
    .strict(),
  output: z.object({ rule: RuleSchema }),
  errorCodes: ['FORBIDDEN', 'VALIDATION_ERROR', 'NOT_FOUND', 'CONFLICT', 'TRANSIENT_ERROR'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/byra-tasks' },
  mcp: {
    name: 'gnubok_create_byra_task',
    title: 'Create Firm Task',
    description:
      "Create a recurring task of the accounting firm for this client: weekly on a weekday, or on a day of the month every month, quarter or year, an owner from the team (default: you). Written directly, no approval: a task is planning, never bookkeeping. One client per call.",
    keywords: ['uppgift', 'uppgifter', 'återkommande', 'byrå', 'rutin', 'checklista', 'varje vecka', 'varje månad', 'varje kvartal', 'varje år', 'trello', 'ansvarig'],
    direct: true,
  },
  run: async (ctx, input, { dryRun }) => {
    const scope = await clearedScope(ctx, dryRun)
    if ('ok' in scope) return scope
    const parsed = TaskRuleCreateSchema.safeParse({
      ...input,
      company_ids: [scope.companyId],
      assignee_user_id: input.assignee_user_id ?? ctx.userId,
    })
    if (!parsed.success) return invalid(parsed.error)
    const created = outcome(await createTaskRules(ctx.supabase, scope, parsed.data), (data) => ({ rule: ruleWire(data.rules[0]!) }))
    // A new rule: 201 on v1, as the dashboard's create answers.
    return created.ok && !created.dryRun ? { ...created, created: true } : created
  },
})

export const byraTasksUpdate = defineOperation({
  id: 'byra-tasks.update',
  kind: 'write',
  scope: 'tasks:write',
  risk: 'low',
  // The same call with the earlier values puts them back (a schedule as a new rule from today).
  reversible: true,
  docs: {
    summary: "Change a recurring task's title, note, owner or schedule.",
    description:
      'Changes one task of the firm\'s Uppgifter for the client in the path, as Ändra in the app does. Title, note and owner change in place. Another schedule is another rule: the task ends today and its successor starts today with the new schedule (replaced_rule_id names the old one), so earlier weeks keep their days and ticks. A removed task takes no change. Not bookkeeping; written directly under tasks:write. Dry-runnable.',
    useWhen: 'A task moves to another day, gets another owner or its title or note changes.',
    doNotUseFor: 'Stopping a task (gnubok_remove_byra_task) or ticking a day done (gnubok_complete_byra_task).',
    pitfalls: [
      SCHEDULE_PITFALL + ' Send cadence with its fields to change the schedule.',
      CLIENT_PITFALL,
      'After a schedule change the task has a new rule_id: use the returned rule for later calls.',
    ],
    example: {
      request: { rule_id: EXAMPLE_RULE.rule_id, cadence: 'weekly', weekday: 3 },
      response: {
        data: { rule: { ...EXAMPLE_RULE, rule_id: '6c3e8d2f-4a1b-4f8c-8d6e-2b3c4d5e6f7a', weekday: 3 }, replaced_rule_id: EXAMPLE_RULE.rule_id },
        meta: META,
      },
    },
  },
  input: z
    .object({
      rule_id: z.string().uuid().describe('From gnubok_list_byra_tasks (rules, or a task of the week).'),
      title: z.string().optional(),
      note: z.string().nullable().optional().describe('null or an empty string removes the note.'),
      assignee_user_id: z.string().uuid().optional(),
      cadence: z.enum(TASK_CADENCES).optional().describe('With its weekday, month_day or month: a new schedule from today.'),
      weekday: z.number().int().optional(),
      month_day: z.number().int().optional(),
      month: z.number().int().optional(),
    })
    .strict(),
  output: z.object({
    rule: RuleSchema,
    replaced_rule_id: z.string().uuid().nullable().describe('The rule a new schedule replaced, from today; null for a change in place.'),
  }),
  errorCodes: ['FORBIDDEN', 'VALIDATION_ERROR', 'NOT_FOUND', 'CONFLICT', 'TRANSIENT_ERROR'],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/byra-tasks/:id',
    pathParams: { id: 'rule_id' },
  },
  mcp: {
    name: 'gnubok_update_byra_task',
    title: 'Update Firm Task',
    description:
      "Change a recurring firm task's title, note, owner or schedule. A new schedule makes a new rule from today (earlier weeks keep theirs). Written directly, no approval: planning, never bookkeeping.",
    keywords: ['uppgift', 'ändra uppgift', 'flytta', 'ny dag', 'ansvarig', 'byrå'],
    direct: true,
  },
  run: async (ctx, { rule_id, ...changes }, { dryRun }) => {
    const scope = await clearedScope(ctx, dryRun)
    if ('ok' in scope) return scope
    const parsed = TaskRuleUpdateSchema.safeParse(changes)
    if (!parsed.success) return invalid(parsed.error)
    return outcome(await updateTaskRule(ctx.supabase, scope, rule_id, parsed.data), (data) => ({
      rule: ruleWire(data.rule),
      replaced_rule_id: data.replaced_rule_id,
    }))
  },
})

export const byraTasksRemove = defineOperation({
  id: 'byra-tasks.remove',
  kind: 'write',
  scope: 'tasks:write',
  risk: 'low',
  // No door brings a removed task back: create it again.
  reversible: false,
  docs: {
    summary: 'Remove a recurring task: it no longer falls due from today.',
    description:
      'Ends one task of the firm\'s Uppgifter for the client in the path, as Ta bort in the app does: from today it no longer falls due, and earlier weeks keep its days and ticks. Removing it again changes nothing. Not bookkeeping; written directly under tasks:write. Dry-runnable.',
    useWhen: 'The firm stops doing the work for the client.',
    doNotUseFor: 'Moving it to another day (gnubok_update_byra_task) or taking back a tick (gnubok_complete_byra_task with is_completed false).',
    pitfalls: [CLIENT_PITFALL],
    example: {
      request: { rule_id: EXAMPLE_RULE.rule_id },
      response: { data: { rule: { ...EXAMPLE_RULE, ended_on: '2026-12-01' } }, meta: META },
    },
  },
  input: z.object({ rule_id: z.string().uuid().describe('From gnubok_list_byra_tasks.') }).strict(),
  output: z.object({ rule: RuleSchema }),
  errorCodes: ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'TRANSIENT_ERROR'],
  http: {
    method: 'DELETE',
    path: '/api/v1/companies/:companyId/byra-tasks/:id',
    pathParams: { id: 'rule_id' },
  },
  mcp: {
    name: 'gnubok_remove_byra_task',
    title: 'Remove Firm Task',
    description:
      'Remove a recurring firm task for this client: it no longer falls due from today; earlier weeks keep it. Written directly, no approval: planning, never bookkeeping.',
    keywords: ['ta bort uppgift', 'sluta', 'uppgift', 'byrå'],
    hints: { idempotent: true },
    direct: true,
  },
  run: async (ctx, { rule_id }, { dryRun }) => {
    const scope = await clearedScope(ctx, dryRun)
    if ('ok' in scope) return scope
    return outcome(await endTaskRule(ctx.supabase, scope, rule_id, todayIsoStockholm()), (data) => ({ rule: ruleWire(data.rule) }))
  },
})

export const byraTasksComplete = defineOperation({
  id: 'byra-tasks.complete',
  kind: 'write',
  scope: 'tasks:write',
  risk: 'low',
  // The same call with the other is_completed takes it back.
  reversible: true,
  docs: {
    summary: 'Tick the task of one day done, or take the tick back.',
    description:
      'Ticks one day a firm task falls due on done for the client in the path, as the checkbox under Uppgifter in the app does, recording the key\'s user and the time. A day already ticked keeps its first tick (who and when). is_completed false takes the tick back, whoever made it. Not bookkeeping; written directly under tasks:write. Dry-runnable.',
    useWhen: 'The work of a task is done for that day (or was ticked by mistake).',
    doNotUseFor: 'A company deadline (gnubok_complete_deadline).',
    pitfalls: [
      'date is the day the task falls due (due_date in gnubok_list_byra_tasks), not today: a day it does not fall due on is a VALIDATION_ERROR.',
      CLIENT_PITFALL,
    ],
    example: {
      request: { rule_id: EXAMPLE_RULE.rule_id, date: '2026-12-03', is_completed: true },
      response: {
        data: {
          rule_id: EXAMPLE_RULE.rule_id,
          date: '2026-12-03',
          done: { done_by_user_id: EXAMPLE_RULE.owner_user_id, done_at: '2026-12-03T13:02:00.000Z' },
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      rule_id: z.string().uuid().describe('From gnubok_list_byra_tasks.'),
      date: saneIsoDateSchema.describe('The day the task falls due, YYYY-MM-DD.'),
      is_completed: z.boolean().default(true).describe('true ticks it done (default); false takes the tick back.'),
    })
    .strict(),
  output: z.object({
    rule_id: z.string().uuid(),
    date: z.string(),
    done: TickSchema.nullable().describe('Who ticked it and when; null when the day is open.'),
  }),
  errorCodes: ['FORBIDDEN', 'VALIDATION_ERROR', 'NOT_FOUND', 'CONFLICT', 'TRANSIENT_ERROR'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/byra-tasks/:id/complete',
    pathParams: { id: 'rule_id' },
  },
  mcp: {
    name: 'gnubok_complete_byra_task',
    title: 'Complete Firm Task',
    description:
      "Tick a firm task done for the day it falls due (date = its due_date), or take the tick back (is_completed false). Records you and the time; a day already ticked keeps its first tick. Written directly, no approval.",
    keywords: ['bocka av', 'klar', 'markera klar', 'uppgift', 'byrå', 'gjort'],
    hints: { idempotent: true },
    direct: true,
  },
  run: async (ctx, { rule_id, date, is_completed }, { dryRun }) => {
    const scope = await clearedScope(ctx, dryRun)
    if ('ok' in scope) return scope
    return outcome(await setTaskDone(ctx.supabase, scope, rule_id, date, is_completed), (data) => ({
      rule_id,
      date,
      done: tickWire(data.done),
    }))
  },
})
