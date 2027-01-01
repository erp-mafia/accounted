/**
 * The reads behind the byrå's Uppgifter: the byrå team, the clients a person
 * reaches, the team's members and which clients each can write for, the
 * recurring task rules and the ticks of the days shown.
 *
 * Two doors. The dashboard page reads on the person's session, so RLS
 * decides which clients are there (a member limited to chosen clients sees
 * only theirs). The agent doors (GET /api/v1/byra/tasks,
 * gnubok_list_byra_tasks) read on the service role, for the clients
 * byra_task_clients_for answers for the key's user, within the key's own
 * company allowlist. From the client list on, both read the same way: every
 * read names the client ids. The members' names are read with the service
 * role (profiles RLS keeps a profile to its person), for exactly the team's
 * member ids and the people who ticked a task shown.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { managesByra } from '@/lib/byra/access-model'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { fetchCompanySettingsNames } from '@/lib/company/settings-names'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { isMissingRpcSignature } from '@/lib/bookkeeping/actor-rpc'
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
  /** The signed-in person (on an agent door, the key's user). */
  userId: string
  team: { id: string; name: string }
  /** Whether the person may add client companies (owner or admin of the byrå). */
  addsClients: boolean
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

type Membership = NonNullable<Awaited<ReturnType<typeof getByraMembership>>>

/** The Monday of the week asked for in the URL (any day of it), else of this week. */
export function requestedWeekStart(value: string | null | undefined, today: string): string {
  return startOfIsoWeek(value && isSaneDateString(value) ? value : today)
}

/** The dashboard page, on the person's session. Null when they are not a member of a byrå team. */
export async function loadByraTasksPage(
  supabase: SupabaseClient,
  service: Pick<SupabaseClient, 'from'>,
  userId: string,
  options: { week?: string | null } = {},
): Promise<ByraTasksPageData | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership) return null

  // The team's live clients that the caller reaches (RLS).
  const companies = await fetchAllRows<{ id: string; name: string }>(({ from, to }) =>
    supabase
      .from('companies')
      .select('id, name')
      .eq('team_id', membership.teamId)
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  return loadForClients(supabase, service, { userId, membership, companies, week: options.week })
}

/**
 * The same view for an agent door, on the service role: the clients
 * byra_task_clients_for answers for the key's user in their byrå team, within
 * the key's company allowlist (`restrictTo`, null for every company). Null
 * when the user is not a member of a byrå team.
 */
export async function loadByraTasksForAgent(
  service: SupabaseClient,
  userId: string,
  options: { week?: string | null; restrictTo?: readonly string[] | null } = {},
): Promise<ByraTasksPageData | null> {
  const membership = await getByraMembership(service, userId)
  if (!membership) return null

  // Paged: a firm's clients can pass PostgREST's 1000-row cap.
  let pairs: Array<{ team_id: string; company_id: string }> = []
  let cleared = true
  try {
    pairs = await fetchAllRows<{ team_id: string; company_id: string }>(({ from, to }) =>
      service
        .rpc('byra_task_clients_for', { p_user_id: userId, p_for_write: false })
        .eq('team_id', membership.teamId)
        .order('company_id', { ascending: true })
        .range(from, to),
    )
  } catch (error) {
    if (!isMissingRpcSignature(error as { code?: string })) throw error
    // The code shipped before its migration: no client can be cleared yet.
    cleared = false
  }
  const allowed = options.restrictTo ? new Set(options.restrictTo.map((id) => id.toLowerCase())) : null
  const ids = pairs
    .filter((pair) => pair.team_id === membership.teamId && (!allowed || allowed.has(pair.company_id.toLowerCase())))
    .map((pair) => pair.company_id)

  const companies = await readInSlices<{ id: string; name: string }>(ids, (slice) =>
    service.from('companies').select('id, name').eq('team_id', membership.teamId).is('archived_at', null).in('id', slice),
  )
  if (companies.error) throw companies.error
  const data = await loadForClients(service, service, { userId, membership, companies: companies.data, week: options.week })
  return cleared ? data : { ...data, available: false }
}

/** Everything after the client list, every read naming the client ids. */
async function loadForClients(
  db: SupabaseClient,
  service: Pick<SupabaseClient, 'from'>,
  input: { userId: string; membership: Membership; companies: Array<{ id: string; name: string }>; week?: string | null },
): Promise<ByraTasksPageData> {
  const { userId, membership } = input
  const today = todayIsoStockholm()
  const weekStart = requestedWeekStart(input.week, today)

  const companyIds = input.companies.map((c) => c.id)
  const settingsNames = new Map(
    (await fetchCompanySettingsNames(db, companyIds)).map((row) => [row.company_id, row.company_name]),
  )
  const clients = input.companies
    .map((c) => ({ id: c.id, name: settingsNames.get(c.id) || c.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  const companyNames = new Map(clients.map((c) => [c.id, c.name]))

  // The team's members, and which of these clients each can write for now (byra_task_clients_for(.., true)).
  const { data: memberRows, error: memberError } = await db
    .from('team_members')
    .select('user_id')
    .eq('team_id', membership.teamId)
  if (memberError) throw memberError
  const memberIds = new Set(((memberRows ?? []) as Array<{ user_id: string }>).map((m) => m.user_id))

  // Every member of up to ID_READ_CHUNK companies can pass PostgREST's 1000-row cap: each slice is paged.
  const access = await readInSlices<{ company_id: string; user_id: string; role: string }>(companyIds, async (slice) => ({
    data: await fetchAllRows<{ id: string; company_id: string; user_id: string; role: string }>(({ from, to }) =>
      db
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
  // window began), and the ticks of those days, of these clients.
  const window = tickWindow(weekStart, today)
  let rules: TaskRuleRow[] = []
  let ticks: TaskTickRow[] = []
  let available = true
  try {
    const [inForce, endedInWindow, tickRows] = await Promise.all([
      readInSlices<TaskRuleRow>(companyIds, async (slice) => ({
        data: await fetchAllRows<TaskRuleRow>(({ from, to }) =>
          db
            .from('byra_task_rules')
            .select('id, company_id, title, note, cadence, weekday, month_day, month, assignee_user_id, starts_on, ended_on')
            .eq('team_id', membership.teamId)
            .in('company_id', slice)
            .is('ended_on', null)
            .order('id', { ascending: true })
            .range(from, to),
        ),
        error: null,
      })),
      readInSlices<TaskRuleRow>(companyIds, async (slice) => ({
        data: await fetchAllRows<TaskRuleRow>(({ from, to }) =>
          db
            .from('byra_task_rules')
            .select('id, company_id, title, note, cadence, weekday, month_day, month, assignee_user_id, starts_on, ended_on')
            .eq('team_id', membership.teamId)
            .in('company_id', slice)
            .gt('ended_on', window.from)
            .order('id', { ascending: true })
            .range(from, to),
        ),
        error: null,
      })),
      readInSlices<TaskTickRow>(companyIds, async (slice) => ({
        data: await fetchAllRows<TaskTickRow & { id: string }>(({ from, to }) =>
          db
            .from('byra_task_completions')
            .select('id, rule_id, occurrence_date, done_by, done_at')
            .eq('team_id', membership.teamId)
            .in('company_id', slice)
            .gte('occurrence_date', window.from)
            .lte('occurrence_date', window.to)
            .order('id', { ascending: true })
            .range(from, to),
        ),
        error: null,
      })),
    ])
    for (const read of [inForce, endedInWindow, tickRows]) if (read.error) throw read.error
    // Two statements: a rule that ends between them is in both, and counts once.
    rules = [...new Map([...inForce.data, ...endedInWindow.data].map((rule) => [rule.id, rule])).values()]
    ticks = tickRows.data

    // A yearly task stays late for longer than the window above: its ticks before it, one a rule at most.
    const yearly = rules.filter((rule) => rule.cadence === 'yearly' && rule.ended_on === null).map((rule) => rule.id)
    if (window.yearlyFrom < window.from && yearly.length > 0) {
      const earlier = await readInSlices<TaskTickRow>(yearly, (slice) =>
        db
          .from('byra_task_completions')
          .select('rule_id, occurrence_date, done_by, done_at')
          .eq('team_id', membership.teamId)
          .in('rule_id', slice)
          .gte('occurrence_date', window.yearlyFrom)
          .lt('occurrence_date', window.from),
      )
      if (earlier.error) throw earlier.error
      ticks = [...ticks, ...earlier.data]
    }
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
    addsClients: managesByra(membership.teamRole),
    today,
    week,
    rules: activeRules,
    clients,
    members,
    names: Object.fromEntries(names),
    available,
  }
}
