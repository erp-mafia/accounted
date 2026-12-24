/**
 * The one way an agent door (v1, MCP) reaches the time register: the key's
 * user in their byrå team, within the key's own company allowlist, on the
 * service role. A user in no byrå team, and a database that has no register
 * yet, are answered here as refusals, the same on both doors.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { fetchCompanySettingsNames } from '@/lib/company/settings-names'
import { addDaysIso } from '@/lib/dates/iso'
import { startOfIsoWeek } from '@/lib/forecast/calendar'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { managesByra } from '../access-model'
import { isTimeRegisterMissing, listTimeEntries, listTimeWeeks, type TimeListFilter } from './load'
import { loadWorkedRecords } from './load-worked'
import type { TimeEntryInput, TimeEntryUpdateInput } from './schemas'
import { timeEntryWire, timeWeekWire, workedDayWire, type TimeEntryWireRow } from './wire'
import { withoutTime, workedDays } from './worked'
import { deleteTimeEntry, setTimeWeekLock, timeEntriesOf, timeRefusal, updateTimeEntry, withinKey, writeTimeEntries, type TimeEntryRow, type TimeResult, type TimeScope } from './write'

export interface TimeCaller {
  service: SupabaseClient
  userId: string
  source: 'api' | 'agent'
  /** The key's company allowlist; null for every company. */
  restrictTo?: readonly string[] | null
  /** The companies of it where the key may only read. */
  readOnly?: readonly string[] | null
  dryRun?: boolean
}

async function withScope<T>(caller: TimeCaller, run: (scope: TimeScope) => Promise<TimeResult<T>>): Promise<TimeResult<T>> {
  try {
    const membership = await getByraMembership(caller.service, caller.userId)
    if (!membership) {
      return timeRefusal(
        'NOT_FOUND',
        'Nyckelns användare är inte med i någon byrås team.',
        "The key's user is not in an accounting firm's team: the time register is the firm's.",
      )
    }
    return await run({
      teamId: membership.teamId,
      userId: caller.userId,
      manages: managesByra(membership.role),
      source: caller.source,
      restrictTo: caller.restrictTo ?? null,
      readOnly: caller.readOnly ?? null,
      dryRun: caller.dryRun,
    })
  } catch (error) {
    if (!isTimeRegisterMissing(error)) throw error
    return timeRefusal('TRANSIENT_ERROR', 'Tid är inte på plats ännu. Försök igen om en stund.', 'Time is not available yet. Try again in a moment.')
  }
}

const wireAll = async (caller: TimeCaller, entries: TimeEntryRow[]): Promise<TimeEntryWireRow[]> => {
  const names = await resolvePersonNames(caller.service, entries.map((entry) => entry.user_id))
  return entries.map((entry) => timeEntryWire(entry, names))
}

export function agentListTimeEntries(caller: TimeCaller, filter: TimeListFilter): Promise<TimeResult<{ entries: TimeEntryWireRow[]; nextCursor?: string }>> {
  return withScope(caller, async (scope) => {
    const { entries, nextCursor } = await listTimeEntries(caller.service, scope, filter)
    return { ok: true, data: { entries: await wireAll(caller, entries), nextCursor } }
  })
}

export function agentWriteTimeEntries(caller: TimeCaller, entries: TimeEntryInput[]): Promise<TimeResult<{ entries: Array<Omit<TimeEntryWireRow, 'time_entry_id'> & { time_entry_id: string | null }> }>> {
  return withScope(caller, async (scope) => {
    const result = await writeTimeEntries(caller.service, scope, entries)
    if (!result.ok) return result
    const rows = await wireAll(caller, result.data.entries)
    // In a dry run an entry that would be new has no id yet.
    return { ok: true, data: { entries: rows.map((row) => ({ ...row, time_entry_id: row.time_entry_id || null })) } }
  })
}

export function agentUpdateTimeEntry(caller: TimeCaller, id: string, input: TimeEntryUpdateInput): Promise<TimeResult<TimeEntryWireRow>> {
  return withScope(caller, async (scope) => {
    const result = await updateTimeEntry(caller.service, scope, id, input)
    return result.ok ? { ok: true, data: (await wireAll(caller, [result.data.entry]))[0]! } : result
  })
}

export function agentDeleteTimeEntry(caller: TimeCaller, id: string): Promise<TimeResult<{ time_entry_id: string; deleted: true }>> {
  return withScope(caller, async (scope) => {
    const result = await deleteTimeEntry(caller.service, scope, id)
    return result.ok ? { ok: true, data: { time_entry_id: result.data.id, deleted: true } } : result
  })
}

export function agentListTimeWeeks(caller: TimeCaller, range: { from: string; to: string }) {
  return withScope(caller, async (scope) => {
    // A key limited to some clients must not learn a person's whole week.
    if (scope.restrictTo) {
      return timeRefusal(
        'FORBIDDEN',
        'Nyckeln gäller bara vissa klienter. Veckosummorna räknar all tid.',
        'This key is limited to certain clients, and the weekly sums count all hours. Read the entries instead.',
      )
    }
    const weeks = await listTimeWeeks(caller.service, scope, range)
    const names = await resolvePersonNames(caller.service, weeks.map((week) => week.user_id))
    return { ok: true, data: { weeks: weeks.map((week) => timeWeekWire(week, names)) } }
  })
}

export function agentLockTimeWeek(caller: TimeCaller, input: { day: string; userId?: string; locked: boolean }) {
  return withScope(caller, (scope) => setTimeWeekLock(caller.service, scope, input))
}

/** The clients the key's user reaches in the team, within the key. */
async function keyClients(service: SupabaseClient, scope: TimeScope): Promise<string[]> {
  const pairs = await fetchAllRows<{ company_id: string }>(({ from, to }) =>
    service
      .rpc('byra_task_clients_for', { p_user_id: scope.userId, p_for_write: false })
      .eq('team_id', scope.teamId)
      .order('company_id', { ascending: true })
      .range(from, to),
  )
  return pairs.map((pair) => pair.company_id).filter((id) => withinKey(scope, id))
}

/** The clients' names as the app shows them. */
async function clientNames(service: SupabaseClient, ids: readonly string[]): Promise<Map<string, string>> {
  const [companies, settingsNames] = await Promise.all([
    readInSlices<{ id: string; name: string }>(ids, (slice) => service.from('companies').select('id, name').in('id', slice)),
    fetchCompanySettingsNames(service, ids),
  ])
  if (companies.error) throw companies.error
  const displayNames = new Map(settingsNames.map((row) => [row.company_id, row.company_name]))
  return new Map(companies.data.map(({ id, name }) => [id, displayNames.get(id) || name]))
}

/**
 * The days the key's user worked at a client and has no hours on it. Only
 * ever the user's own, also for who runs the firm: when in the day someone
 * worked is theirs alone. A locked week is settled, and has none.
 */
export function agentListWorkWithoutTime(caller: TimeCaller, range: { from: string; to: string }) {
  return withScope(caller, async (scope) => {
    const records = await loadWorkedRecords(caller.service, await keyClients(caller.service, scope), scope.userId, range)
    // Read after the work, so hours logged meanwhile count.
    const [names, entries, locked] = await Promise.all([
      clientNames(caller.service, [...new Set(records.map((record) => record.company_id))]),
      fetchAllRows<TimeEntryRow>(({ from, to }) =>
        timeEntriesOf(caller.service, scope.teamId)
          .eq('user_id', scope.userId)
          .eq('kind', 'client')
          .gte('worked_on', range.from)
          .lte('worked_on', range.to)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      caller.service
        .from('byra_time_weeks')
        .select('week_start')
        .eq('team_id', scope.teamId)
        .eq('user_id', scope.userId)
        .gte('week_start', addDaysIso(range.from, -6))
        .lte('week_start', range.to),
    ])
    if (locked.error) throw locked.error
    const lockedWeeks = new Set(((locked.data ?? []) as Array<{ week_start: string }>).map((week) => week.week_start))
    return { ok: true, data: { days: withoutTime(workedDays(records, names), entries).filter((day) => !lockedWeeks.has(startOfIsoWeek(day.date))).map(workedDayWire) } }
  })
}
