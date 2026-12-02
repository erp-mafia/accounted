/**
 * The writes of the byrå's recurring tasks: create rules for one client or
 * several, change one, remove one (it ends today, the weeks before keep it),
 * and tick or untick a day it fell due on.
 *
 * Two kinds of caller. The dashboard's routes write on the person's session,
 * so RLS and the table guards (20261129114731_byra_recurring_tasks.sql) apply
 * underneath. The agent doors (lib/operations/byra-tasks.ts: MCP and v1) write
 * on the service role for one client company they cleared first
 * (byra_task_clients_for), named in the scope, and say who the write is for.
 * The checks here answer the common refusals in words before the database
 * would, and every write can be asked as a dry run.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { isMissingRpcSignature } from '@/lib/bookkeeping/actor-rpc'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { fallsDueOn, sameSchedule, type TaskSchedule } from './schedule'
import type { TaskRuleCreateInput, TaskRuleUpdateInput } from './schemas'
import type { TaskRuleRow, TaskTickRow } from './week'

/** Who writes, and for which part of the firm. */
export interface TaskWriteScope {
  /** The byrå team of the rules. */
  teamId: string
  /** The person the write is for: recorded as created_by and done_by (a session records the signed-in user itself). */
  userId: string
  /**
   * An agent door's cleared client company: a rule of another client is not
   * found, and rules are created for this client alone. A session route
   * leaves it out, as RLS decides there.
   */
  companyId?: string
  /** Answer what the write would do, and write nothing. */
  dryRun?: boolean
}

export type TaskWriteRefusal = {
  ok: false
  code: 'NOT_FOUND' | 'VALIDATION_ERROR' | 'CONFLICT' | 'FORBIDDEN'
  messageSv: string
  messageEn: string
  details?: Record<string, unknown>
}

export type TaskWriteResult<T> =
  | { ok: true; dryRun?: false; data: T }
  | { ok: true; dryRun: true; preview: Record<string, unknown> }
  | TaskWriteRefusal

/** A member who reads a client's tasks but writes none (a viewer membership of the client). */
const READ_ONLY: TaskWriteRefusal = {
  ok: false,
  code: 'FORBIDDEN',
  messageSv: 'Du kan se men inte ändra uppgifterna för den här klienten.',
  messageEn: "You can see but not change this client's tasks.",
}

const NOT_FOUND: TaskWriteRefusal = {
  ok: false,
  code: 'NOT_FOUND',
  messageSv: 'Uppgiften hittades inte.',
  messageEn: 'The task was not found.',
}

const CLIENT_NOT_FOUND: TaskWriteRefusal = {
  ok: false,
  code: 'NOT_FOUND',
  messageSv: 'En eller flera av klienterna finns inte bland byråns klienter.',
  messageEn: "One or more of the clients is not among the firm's clients.",
}

/**
 * A refusal of the table guards and RLS in words, for the races the checks
 * here cannot close (the rule changed or ended under the caller, the client
 * or the owner stopped qualifying, a read-only membership). Any other failure
 * is thrown, for the door to answer as it is.
 */
function refuseOrThrow(error: { code?: string }): TaskWriteRefusal {
  if (error.code === '22023') {
    return {
      ok: false,
      code: 'CONFLICT',
      messageSv: 'Uppgiften ändrades nyss eller kan inte sparas så längre. Ladda om sidan och försök igen.',
      messageEn: 'The task just changed, or can no longer be saved this way. Reload the page and try again.',
    }
  }
  if (error.code === '42501') return READ_ONLY
  if (error.code === '23503' || error.code === 'P0002') return NOT_FOUND
  throw error
}

function ownerRefusal(companyIds: string[]): TaskWriteRefusal {
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    messageSv: 'Den ansvariga når inte alla valda klienter. Välj någon i byrån som når dem.',
    messageEn: 'The owner does not reach every chosen client. Choose someone in the firm who does.',
    details: { company_ids: companyIds },
  }
}

/** The rule, if the caller reaches it (and, for an agent door, it is the cleared client's). */
async function readRule(supabase: SupabaseClient, scope: TaskWriteScope, ruleId: string): Promise<TaskRuleRow | null> {
  let query = supabase
    .from('byra_task_rules')
    .select('id, company_id, title, note, cadence, weekday, month_day, assignee_user_id, starts_on, ended_on')
    .eq('id', ruleId)
    .eq('team_id', scope.teamId)
  if (scope.companyId) query = query.eq('company_id', scope.companyId)
  const { data, error } = await query.maybeSingle()
  if (error) throw error
  return (data as TaskRuleRow | null) ?? null
}

/** The given clients the owner does not reach as a member of the team. */
async function clientsOutOfReach(
  supabase: SupabaseClient,
  teamId: string,
  ownerId: string,
  companyIds: string[],
): Promise<string[]> {
  const { data: member, error } = await supabase
    .from('team_members')
    .select('user_id')
    .eq('team_id', teamId)
    .eq('user_id', ownerId)
    .maybeSingle()
  if (error) throw error
  if (!member) return companyIds
  const access = await readInSlices<{ company_id: string; role: string }>(companyIds, (slice) =>
    supabase.from('company_members').select('company_id, role').eq('user_id', ownerId).in('company_id', slice),
  )
  if (access.error) throw access.error
  // The roles that can write for a client, as the guard's owner check.
  const reached = new Set(access.data.filter((row) => isBookkeepingWriterRole(row.role)).map((row) => row.company_id))
  return companyIds.filter((id) => !reached.has(id))
}

export async function createTaskRules(
  supabase: SupabaseClient,
  scope: TaskWriteScope,
  input: TaskRuleCreateInput,
): Promise<TaskWriteResult<{ rules: TaskRuleRow[] }>> {
  if (scope.companyId && input.company_ids.some((id) => id !== scope.companyId)) return CLIENT_NOT_FOUND
  const clients = await readInSlices<{ id: string }>(input.company_ids, (slice) =>
    supabase.from('companies').select('id').eq('team_id', scope.teamId).is('archived_at', null).in('id', slice),
  )
  if (clients.error) throw clients.error
  const found = new Set(clients.data.map((c) => c.id))
  if (input.company_ids.some((id) => !found.has(id))) return CLIENT_NOT_FOUND

  const outOfReach = await clientsOutOfReach(supabase, scope.teamId, input.assignee_user_id, input.company_ids)
  if (outOfReach.length > 0) return ownerRefusal(outOfReach)

  const rows = input.company_ids.map((companyId) => ({
    team_id: scope.teamId,
    company_id: companyId,
    title: input.title,
    note: input.note,
    cadence: input.cadence,
    weekday: input.weekday,
    month_day: input.month_day,
    assignee_user_id: input.assignee_user_id,
    created_by: scope.userId,
  }))
  if (scope.dryRun) {
    return { ok: true, dryRun: true, preview: { rules: rows.map((row) => ({ ...row, starts_on: todayIsoStockholm() })) } }
  }

  const { data, error } = await supabase
    .from('byra_task_rules')
    .insert(rows)
    .select('id, company_id, title, note, cadence, weekday, month_day, assignee_user_id, starts_on, ended_on')
  if (error) return refuseOrThrow(error)
  return { ok: true, data: { rules: (data ?? []) as TaskRuleRow[] } }
}

/**
 * Title, note and owner change in place. Another schedule is another rule:
 * this one ends today and its successor starts today
 * (reschedule_byra_task_rule), so the weeks before keep their days and ticks.
 */
export async function updateTaskRule(
  supabase: SupabaseClient,
  scope: TaskWriteScope,
  ruleId: string,
  input: TaskRuleUpdateInput,
): Promise<TaskWriteResult<{ rule: TaskRuleRow; replaced_rule_id: string | null }>> {
  const rule = await readRule(supabase, scope, ruleId)
  if (!rule) return NOT_FOUND
  if (rule.ended_on !== null) {
    return {
      ok: false,
      code: 'CONFLICT',
      messageSv: 'Uppgiften är borttagen och kan inte ändras.',
      messageEn: 'The task has been removed and cannot be changed.',
    }
  }

  const title = input.title ?? rule.title
  const note = input.note === undefined ? rule.note : input.note
  const owner = input.assignee_user_id ?? rule.assignee_user_id
  const schedule: TaskSchedule = input.schedule ?? rule
  const rescheduled = !sameSchedule(schedule, rule)

  if (owner && (rescheduled || owner !== rule.assignee_user_id)) {
    const outOfReach = await clientsOutOfReach(supabase, scope.teamId, owner, [rule.company_id])
    if (outOfReach.length > 0) return ownerRefusal(outOfReach)
  }

  if (scope.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        rule_id: rule.id,
        company_id: rule.company_id,
        title,
        note,
        assignee_user_id: owner,
        cadence: schedule.cadence,
        weekday: schedule.weekday,
        month_day: schedule.month_day,
        // A new schedule ends this rule today and starts its successor today.
        replaces_rule: rescheduled,
      },
    }
  }

  if (rescheduled) {
    const args = {
      p_rule_id: rule.id,
      p_title: title,
      p_note: note,
      p_assignee_user_id: owner,
      p_cadence: schedule.cadence,
      p_weekday: schedule.weekday,
      p_month_day: schedule.month_day,
    }
    let { data: newId, error } = await supabase.rpc('reschedule_byra_task_rule', { ...args, p_created_by: scope.userId })
    // A database before 20261129161947 has the call without who rescheduled.
    if (error && isMissingRpcSignature(error)) ({ data: newId, error } = await supabase.rpc('reschedule_byra_task_rule', args))
    if (error) return refuseOrThrow(error)
    const successor = await readRule(supabase, scope, newId as string)
    if (!successor) return NOT_FOUND
    return { ok: true, data: { rule: successor, replaced_rule_id: rule.id } }
  }

  // Only the fields the request names, so two people editing at once each change their own.
  if (input.title === undefined && input.note === undefined && input.assignee_user_id === undefined) {
    return { ok: true, data: { rule, replaced_rule_id: null } }
  }
  const { data, error } = await supabase
    .from('byra_task_rules')
    .update({ title: input.title, note: input.note, assignee_user_id: input.assignee_user_id })
    .eq('id', rule.id)
    .eq('team_id', scope.teamId)
    .select('id, company_id, title, note, cadence, weekday, month_day, assignee_user_id, starts_on, ended_on')
    .maybeSingle()
  if (error) return refuseOrThrow(error)
  if (!data) return NOT_FOUND
  return { ok: true, data: { rule: data as TaskRuleRow, replaced_rule_id: null } }
}

/** Removing a task ends its rule today: it no longer falls due, and the weeks before keep it. Removing it again changes nothing. */
export async function endTaskRule(
  supabase: SupabaseClient,
  scope: TaskWriteScope,
  ruleId: string,
  today: string,
): Promise<TaskWriteResult<{ rule: TaskRuleRow }>> {
  const rule = await readRule(supabase, scope, ruleId)
  if (!rule) return NOT_FOUND
  if (rule.ended_on !== null) {
    return scope.dryRun ? { ok: true, dryRun: true, preview: { rule, changes: false } } : { ok: true, data: { rule } }
  }
  if (scope.dryRun) return { ok: true, dryRun: true, preview: { rule: { ...rule, ended_on: today }, changes: true } }

  const { data, error } = await supabase
    .from('byra_task_rules')
    .update({ ended_on: today })
    .eq('id', rule.id)
    .eq('team_id', scope.teamId)
    .select('id, company_id, title, note, cadence, weekday, month_day, assignee_user_id, starts_on, ended_on')
    .maybeSingle()
  if (error) {
    // Ended meanwhile by someone else: removed is removed.
    const now = error.code === '22023' ? await readRule(supabase, scope, ruleId) : null
    if (now?.ended_on) return { ok: true, data: { rule: now } }
    return refuseOrThrow(error)
  }
  if (!data) return NOT_FOUND
  return { ok: true, data: { rule: data as TaskRuleRow } }
}

/**
 * Ticks the task of one day done, or takes the tick back. Ticking a day that
 * is already done keeps who ticked it and when; untick removes the tick
 * whoever made it.
 */
export async function setTaskDone(
  supabase: SupabaseClient,
  scope: TaskWriteScope,
  ruleId: string,
  date: string,
  done: boolean,
): Promise<TaskWriteResult<{ done: TaskTickRow | null }>> {
  const rule = await readRule(supabase, scope, ruleId)
  if (!rule) return NOT_FOUND
  if (done && !fallsDueOn(rule, date)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      messageSv: 'Uppgiften infaller inte den dagen.',
      messageEn: 'The task does not fall due on that day.',
      details: { occurrence_date: date },
    }
  }

  const readTick = async () => {
    const { data: tick, error: readError } = await supabase
      .from('byra_task_completions')
      .select('rule_id, occurrence_date, done_by, done_at')
      .eq('rule_id', rule.id)
      .eq('occurrence_date', date)
      .maybeSingle()
    if (readError) throw readError
    return (tick as TaskTickRow | null) ?? null
  }

  if (scope.dryRun) {
    const tick = await readTick()
    // Ticking a day already done keeps the first tick; untick takes any tick away.
    return { ok: true, dryRun: true, preview: { rule_id: rule.id, occurrence_date: date, is_completed: done, done: done ? tick : null, changes: done ? tick === null : tick !== null } }
  }

  if (!done) {
    const { data: removed, error } = await supabase
      .from('byra_task_completions')
      .delete()
      .eq('rule_id', rule.id)
      .eq('occurrence_date', date)
      .select('id')
    if (error) return refuseOrThrow(error)
    // RLS lets a read-only member see a tick but not take it back: the delete then removes nothing.
    if ((removed ?? []).length === 0 && (await readTick())) return READ_ONLY
    return { ok: true, data: { done: null } }
  }

  const { data, error } = await supabase
    .from('byra_task_completions')
    .insert({ rule_id: rule.id, team_id: scope.teamId, company_id: rule.company_id, occurrence_date: date, done_by: scope.userId })
    .select('rule_id, occurrence_date, done_by, done_at')
    .single()
  if (!error) return { ok: true, data: { done: data as TaskTickRow } }
  if (error.code !== '23505') return refuseOrThrow(error)
  // Already ticked: the first tick stands.
  return { ok: true, data: { done: await readTick() } }
}
