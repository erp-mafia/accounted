/**
 * The reads behind the byrå's Uppgifter page: the caller's byrå team, the
 * clients they reach, the team's members and which clients each reaches, the
 * recurring task rules and the ticks of the days shown. Every read runs on
 * the caller's session, so RLS decides what is there (a member limited to
 * chosen clients sees only their rules and ticks); the one exception is the
 * members' names, which profiles RLS keeps to the person themselves, read
 * with the service role for exactly the team's member ids.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getByraMembership, type ClientOverview } from '@/lib/clients/fetch-client-overview'
import { fetchCompanySettingsNames } from '@/lib/company/settings-names'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { startOfIsoWeek } from '@/lib/forecast/calendar'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { buildTaskWeek, shownOwner, tickWindow, type TaskRuleRow, type TaskTickRow, type TaskWeek } from './week'

export interface ByraTaskClient {
  id: string
  name: string
}

export interface ByraTaskMember {
  userId: string
  name: string
  /** The clients of the list above this member can write for now: the ones a task of theirs can be for, and the ones they can tick. */
  companyIds: string[]
}

/** A rule in force, for the list of recurring tasks and the edit dialog. */
export interface ByraTaskRuleView extends TaskRuleRow {
  companyName: string
  /** As TaskOccurrence.ownerId: null when the owner no longer reaches the client. */
  ownerId: string | null
}

export interface ByraTasksPageData {
  /** The signed-in person. */
  userId: string
  team: { id: string; name: string }
  role: ClientOverview['role']
  today: string
  week: TaskWeek
  rules: ByraTaskRuleView[]
  clients: ByraTaskClient[]
  members: ByraTaskMember[]
  /** Names by user id: the members, and whoever ticked a task shown (also after they left the team). */
  names: Record<string, string>
  /** False while the database has no task tables yet (the code shipped before its migration). */
  available: boolean
}

/** The Monday of the week asked for in the URL (any day of it), else of this week. */
export function requestedWeekStart(value: string | null | undefined, today: string): string {
  return startOfIsoWeek(value && isSaneDateString(value) ? value : today)
}

/** Null when the caller is not a member of a byrå team. */
export async function loadByraTasksPage(
  supabase: SupabaseClient,
  service: Pick<SupabaseClient, 'from'>,
  userId: string,
  options: { week?: string | null } = {},
): Promise<ByraTasksPageData | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership) return null

  const today = todayIsoStockholm()
  const weekStart = requestedWeekStart(options.week, today)

  // The team's live clients that the caller reaches (RLS), with their display names.
  const companies = await fetchAllRows<{ id: string; name: string }>(({ from, to }) =>
    supabase
      .from('companies')
      .select('id, name')
      .eq('team_id', membership.teamId)
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const companyIds = companies.map((c) => c.id)
  const settingsNames = new Map(
    (await fetchCompanySettingsNames(supabase, companyIds)).map((row) => [row.company_id, row.company_name]),
  )
  const clients = companies
    .map((c) => ({ id: c.id, name: settingsNames.get(c.id) || c.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  const companyNames = new Map(clients.map((c) => [c.id, c.name]))

  // The team's members, and which of these clients each can write for now (byra_task_clients(true)).
  const { data: memberRows, error: memberError } = await supabase
    .from('team_members')
    .select('user_id')
    .eq('team_id', membership.teamId)
  if (memberError) throw memberError
  const memberIds = new Set(((memberRows ?? []) as Array<{ user_id: string }>).map((m) => m.user_id))

  // Every member of up to ID_READ_CHUNK companies can pass PostgREST's 1000-row cap: each slice is paged.
  const access = await readInSlices<{ company_id: string; user_id: string; role: string }>(companyIds, async (slice) => ({
    data: await fetchAllRows<{ id: string; company_id: string; user_id: string; role: string }>(({ from, to }) =>
      supabase
        .from('company_members')
        .select('id, company_id, user_id, role')
        .in('company_id', slice)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    error: null,
  }))
  if (access.error) throw access.error
  const reach = new Map<string, Set<string>>()
  for (const row of access.data) {
    if (!isBookkeepingWriterRole(row.role) || !memberIds.has(row.user_id)) continue
    const users = reach.get(row.company_id) ?? new Set<string>()
    users.add(row.user_id)
    reach.set(row.company_id, users)
  }

  // The rules in force during the days shown (the rules in force now, and those that ended after the
  // window began), and the ticks of those days.
  const window = tickWindow(weekStart, today)
  let rules: TaskRuleRow[] = []
  let ticks: TaskTickRow[] = []
  let available = true
  try {
    const [inForce, endedInWindow, tickRows] = await Promise.all([
      fetchAllRows<TaskRuleRow>(({ from, to }) =>
        supabase
          .from('byra_task_rules')
          .select('id, company_id, title, note, cadence, weekday, month_day, assignee_user_id, starts_on, ended_on')
          .eq('team_id', membership.teamId)
          .is('ended_on', null)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<TaskRuleRow>(({ from, to }) =>
        supabase
          .from('byra_task_rules')
          .select('id, company_id, title, note, cadence, weekday, month_day, assignee_user_id, starts_on, ended_on')
          .eq('team_id', membership.teamId)
          .gt('ended_on', window.from)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<TaskTickRow & { id: string }>(({ from, to }) =>
        supabase
          .from('byra_task_completions')
          .select('id, rule_id, occurrence_date, done_by, done_at')
          .eq('team_id', membership.teamId)
          .gte('occurrence_date', window.from)
          .lte('occurrence_date', window.to)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ])
    // Two statements: a rule that ends between them is in both, and counts once.
    rules = [...new Map([...inForce, ...endedInWindow].map((rule) => [rule.id, rule])).values()]
    ticks = tickRows
  } catch (error) {
    if (!isMissingTableError(error as { code?: string })) throw error
    available = false
  }

  const names = await resolvePersonNames(service, [...memberIds, ...ticks.map((tick) => tick.done_by)])
  const members: ByraTaskMember[] = [...memberIds]
    .map((id) => ({
      userId: id,
      name: names.get(id) ?? '',
      companyIds: clients.filter((c) => reach.get(c.id)?.has(id)).map((c) => c.id),
    }))
    .sort((a, b) => (a.userId === userId ? -1 : b.userId === userId ? 1 : a.name.localeCompare(b.name, 'sv')))

  const week = buildTaskWeek({ weekStart, today, rules, ticks, companyNames, reach })
  const activeRules: ByraTaskRuleView[] = rules
    .filter((rule) => rule.ended_on === null && companyNames.has(rule.company_id))
    .map((rule) => ({
      ...rule,
      companyName: companyNames.get(rule.company_id) ?? '',
      ownerId: shownOwner(rule, reach),
    }))
    .sort((a, b) => a.companyName.localeCompare(b.companyName, 'sv') || a.title.localeCompare(b.title, 'sv'))

  return {
    userId,
    team: { id: membership.teamId, name: membership.teamName },
    role: membership.role,
    today,
    week,
    rules: activeRules,
    clients,
    members,
    names: Object.fromEntries(names),
    available,
  }
}
