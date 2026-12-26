/**
 * The reads of the byrå's time register: the page of one week, the hours an
 * agent door lists, and the hours per person and week.
 *
 * Who sees what is the database's rule (20261223170000_byra_time_register.sql):
 * a person their own hours, an owner or admin also the team's client hours,
 * and of others' internal hours and absence only a week's sum. The page reads
 * on the person's session, so RLS decides. The agent doors read on the
 * service role, where listTimeEntries states the same rule for the key's user.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import { applyListPage, takeListPage } from '@/lib/api/v1/pagination'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { isMissingRpcSignature } from '@/lib/bookkeeping/actor-rpc'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { getByraMembership, type ClientOverview } from '@/lib/clients/fetch-client-overview'
import { fetchCompanySettingsNames } from '@/lib/company/settings-names'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { isoWeekLabel, startOfIsoWeek } from '@/lib/forecast/calendar'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { managesByra } from '../access-model'
import { loadWorkedRecords } from './load-worked'
import type { TimeKind, TimeListFilterSchema } from './schemas'
import { lineKey, type TimeLine } from './week'
import { workedDays, type WorkedDay } from './worked'
import { timeEntriesOf, withinKey, type TimeEntryRow, type TimeScope } from './write'

const log = createLogger('byra/time')

/** How far back the page looks for what the person usually works on. */
const RECENT_DAYS = 90
const RECENT_ROWS = 500

export interface TimeClient {
  id: string
  name: string
}

/** One person's hours of one week, as byra_time_week_totals answers them. */
export interface TimeWeekTotals {
  user_id: string
  week_start: string
  worked_hours: number
  billable_hours: number
  internal_hours: number
  absence_hours: number
  locked_at: string | null
}

export interface TimePerson extends Omit<TimeWeekTotals, 'week_start'> {
  name: string
}

export interface ByraTimePageData {
  userId: string
  userName: string
  team: { id: string; name: string }
  role: ClientOverview['role']
  today: string
  weekStart: string
  weekEnd: string
  /** ISO week, 2026-W51. */
  weekLabel: string
  isCurrentWeek: boolean
  /** When this person's week was locked; null while it is open. */
  lockedAt: string | null
  /** The person's own hours of the week. */
  entries: TimeEntryRow[]
  /** What they worked on the week before: rows of the grid to fill in without adding them. */
  carried: TimeLine[]
  /** Activities they have used lately, most recent first. */
  usedActivities: { client: string[]; internal: string[] }
  clients: TimeClient[]
  /**
   * What the person did at the clients this week, a row per client and day.
   * The page shows the days without hours (withoutTime). Empty for a locked
   * week. Null when it could not be read.
   */
  worked: WorkedDay[] | null
  /** The team's hours of the week, one sum per person: for owners and admins of a team of several, else null. */
  people: TimePerson[] | null
  /** False while the database has no time tables yet (the code shipped before its migration). */
  available: boolean
}

/** The time register is not in the database yet: the code shipped before its migration. */
export function isTimeRegisterMissing(error: unknown): boolean {
  const known = error as { code?: string }
  return isMissingTableError(known) || isMissingRpcSignature(known)
}

/** What a person worked on, one line each, most recent first. */
function distinctLines(rows: readonly TimeLine[]): TimeLine[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    const key = lineKey(row)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The dashboard page, on the person's session. Null when they are not a member of a byrå team. */
export async function loadByraTimePage(
  supabase: SupabaseClient,
  service: Pick<SupabaseClient, 'from'>,
  userId: string,
  options: { week?: string | null } = {},
): Promise<ByraTimePageData | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership) return null

  const today = todayIsoStockholm()
  const weekStart = startOfIsoWeek(options.week && isSaneDateString(options.week) ? options.week : today)
  const weekEnd = addDaysIso(weekStart, 6)
  const own = () => timeEntriesOf(supabase, membership.teamId).eq('user_id', userId)

  const readRegister = async () => {
    const [entries, recent, totals] = await Promise.all([
      fetchAllRows<TimeEntryRow>(({ from, to }) =>
        own().gte('worked_on', weekStart).lte('worked_on', weekEnd).order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to),
      ),
      own()
        .gte('worked_on', addDaysIso(weekStart, -RECENT_DAYS))
        .lt('worked_on', weekStart)
        .order('worked_on', { ascending: false })
        .order('id', { ascending: true })
        .limit(RECENT_ROWS),
      supabase.rpc('byra_time_week_totals', { p_from: weekStart, p_to: weekEnd }),
    ])
    if (recent.error) throw recent.error
    if (totals.error) throw totals.error
    return { entries, recent: (recent.data ?? []) as TimeEntryRow[], totals: (totals.data ?? []) as Array<TimeWeekTotals & { team_id: string }> }
  }

  const [companies, memberRows, register] = await Promise.all([
    // The team's live clients that the person reaches (RLS).
    fetchAllRows<TimeClient>(({ from, to }) =>
      supabase
        .from('companies')
        .select('id, name')
        .eq('team_id', membership.teamId)
        .is('archived_at', null)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    supabase.from('team_members').select('user_id').eq('team_id', membership.teamId),
    readRegister().catch((error: unknown) => {
      if (isTimeRegisterMissing(error)) return null
      throw error
    }),
  ])
  if (memberRows.error) throw memberRows.error
  const memberIds = ((memberRows.data ?? []) as Array<{ user_id: string }>).map((member) => member.user_id)
  const totals = (register?.totals ?? []).filter((row) => row.team_id === membership.teamId)
  const showsTeam = managesByra(membership.role) && memberIds.length > 1

  const lockedAt = totals.find((row) => row.user_id === userId)?.locked_at ?? null
  // A week that takes no hours, locked or not yet begun, asks for none.
  const asksForHours = register !== null && lockedAt === null && weekStart <= today

  const [settingsNames, names, records] = await Promise.all([
    fetchCompanySettingsNames(
      supabase,
      companies.map((company) => company.id),
    ),
    resolvePersonNames(service, showsTeam ? [...memberIds, ...totals.map((row) => row.user_id)] : [userId]),
    asksForHours
      ? loadWorkedRecords(
          supabase,
          companies.map((company) => company.id),
          userId,
          { from: weekStart, to: weekEnd },
        ).catch((error: unknown) => {
          // A help to fill the week in: a read that fails costs the page only that.
          log.error('the work of the week could not be read', error)
          return null
        })
      : [],
  ])
  const displayNames = new Map(settingsNames.map((row) => [row.company_id, row.company_name]))
  const clients = companies
    .map((company) => ({ id: company.id, name: displayNames.get(company.id) || company.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  const reached = new Set(clients.map((client) => client.id))

  const recent = register?.recent ?? []
  const used = (kind: TimeKind) => [...new Set(recent.filter((row) => row.kind === kind).flatMap((row) => (row.activity ? [row.activity] : [])))]
  const byPerson = new Map(totals.map((row) => [row.user_id, row]))
  const people: TimePerson[] | null = showsTeam
    ? [...new Set([...memberIds, ...byPerson.keys()])]
        .map((id) => {
          const row = byPerson.get(id)
          return {
            user_id: id,
            name: names.get(id) ?? '',
            worked_hours: row?.worked_hours ?? 0,
            billable_hours: row?.billable_hours ?? 0,
            internal_hours: row?.internal_hours ?? 0,
            absence_hours: row?.absence_hours ?? 0,
            locked_at: row?.locked_at ?? null,
          }
        })
        .sort((a, b) => (a.user_id === userId ? -1 : b.user_id === userId ? 1 : a.name.localeCompare(b.name, 'sv')))
    : null

  return {
    userId,
    userName: names.get(userId) ?? '',
    team: { id: membership.teamId, name: membership.teamName },
    role: membership.role,
    today,
    weekStart,
    weekEnd,
    weekLabel: isoWeekLabel(weekStart),
    isCurrentWeek: weekStart === startOfIsoWeek(today),
    lockedAt,
    entries: register?.entries ?? [],
    // A client the person no longer reaches takes no new hours, and absence is not a habit.
    carried: distinctLines(
      recent.filter((row) => row.worked_on >= addDaysIso(weekStart, -7) && row.kind !== 'absence' && (!row.company_id || reached.has(row.company_id))),
    ).map(({ kind, company_id, client_name, activity }) => ({ kind, company_id, client_name, activity })),
    usedActivities: { client: used('client'), internal: used('internal') },
    clients,
    worked: records && workedDays(records, new Map(clients.map((client) => [client.id, client.name]))),
    people,
    available: register !== null,
  }
}

export interface TimeListFilter extends z.output<typeof TimeListFilterSchema> {
  updated_since?: string | null
  cursor?: string | null
  limit: number
}

/** The hours a key's user sees, a page at a time: newest first, or the change feed with updatedSince. */
export async function listTimeEntries(
  service: SupabaseClient,
  scope: TimeScope,
  filter: TimeListFilter,
): Promise<{ entries: TimeEntryRow[]; nextCursor: string | undefined }> {
  const companyId = filter.company_id?.toLowerCase()
  if (companyId && !withinKey(scope, companyId)) return { entries: [], nextCursor: undefined }

  let query = timeEntriesOf(service, scope.teamId)
  // The select policy of the table, for a named user.
  query = scope.manages ? query.or(`user_id.eq.${scope.userId},kind.eq.client`) : query.eq('user_id', scope.userId)
  if (companyId) query = query.eq('company_id', companyId)
  else if (scope.restrictTo) query = query.in('company_id', [...scope.restrictTo])
  if (filter.user_id) query = query.eq('user_id', filter.user_id.toLowerCase())
  if (filter.kind) query = query.eq('kind', filter.kind)
  if (filter.from) query = query.gte('worked_on', filter.from)
  if (filter.to) query = query.lte('worked_on', filter.to)
  const updatedSince = filter.updated_since ?? null
  const { data, error } = await applyListPage(query, { updatedSince, cursor: filter.cursor ?? null, createdAscending: false }).limit(filter.limit + 1)
  if (error) throw error
  const { page, nextCursor } = takeListPage((data ?? []) as TimeEntryRow[], filter.limit, updatedSince)
  return { entries: page, nextCursor }
}

/** Hours per person and week for the weeks from..to touches: the team for who runs it, else the person alone. */
export async function listTimeWeeks(
  service: SupabaseClient,
  scope: TimeScope,
  range: { from: string; to: string },
): Promise<TimeWeekTotals[]> {
  const rows = await fetchAllRows<TimeWeekTotals & { team_id: string }>(({ from, to }) =>
    service
      .rpc('byra_time_week_totals_for', { p_user_id: scope.userId, p_from: range.from, p_to: range.to })
      .eq('team_id', scope.teamId)
      .order('week_start', { ascending: true })
      .order('user_id', { ascending: true })
      .range(from, to),
  )
  return rows.map(({ team_id: _team, ...week }) => week)
}
