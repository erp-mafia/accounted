/**
 * The writes of the byrå's time register: add hours (or update them by the
 * caller's own reference), change or remove an entry, and lock a person's
 * week.
 *
 * Two kinds of caller. The dashboard's routes write on the person's session,
 * so RLS and the table guards (20261223170000_byra_time_register.sql) apply
 * underneath. The agent doors (v1 and MCP) write on the service role for the
 * key's user, whose place in the team the scope says. The checks here answer
 * the common refusals in words before the database would.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { readOnlyRefusal } from '@/lib/auth/require-write'
import { startOfIsoWeek } from '@/lib/forecast/calendar'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { billableAfter } from './hours'
import type { TimeEntryInput, TimeEntryUpdateInput, TimeKind } from './schemas'

/** A row of public.byra_time_entries. */
export interface TimeEntryRow {
  id: string
  user_id: string | null
  kind: TimeKind
  company_id: string | null
  client_name: string | null
  activity: string | null
  worked_on: string
  hours: number
  billable_hours: number
  note: string | null
  source: 'app' | 'api' | 'agent'
  external_reference: string | null
  /** The invoice the hours are on: while it is set, nothing about them changes. */
  invoice_id: string | null
  created_at: string
  updated_at: string
}

const TIME_ENTRY_COLUMNS =
  'id, user_id, kind, company_id, client_name, activity, worked_on, hours, billable_hours, note, source, external_reference, invoice_id, created_at, updated_at'

/** A team's hours, to filter further: every read of them starts here. */
export const timeEntriesOf = (supabase: Pick<SupabaseClient, 'from'>, teamId: string) =>
  supabase.from('byra_time_entries').select(TIME_ENTRY_COLUMNS).eq('team_id', teamId)

/** Who writes, and for which team. */
export interface TimeScope {
  /** The byrå team that owns the hours. */
  teamId: string
  /** The person the call is for: the default whose hours, and who wrote them. */
  userId: string
  /** They run the team (owner, admin): they also write the team's client hours. */
  manages: boolean
  /** session: RLS applies underneath. app writes are always a session's. */
  source: TimeEntryRow['source']
  /** An agent door's key limited to chosen companies: hours on those clients only. Null: no limit. */
  restrictTo?: readonly string[] | null
  /** The clients where that key may only read: no hours are written on them. */
  readOnly?: readonly string[] | null
  /** Answer what the write would do, and write nothing. */
  dryRun?: boolean
}

export type TimeRefusal = {
  ok: false
  code: 'NOT_FOUND' | 'VALIDATION_ERROR' | 'CONFLICT' | 'FORBIDDEN' | 'TRANSIENT_ERROR'
  messageSv: string
  messageEn: string
  details?: Record<string, unknown>
}

export type TimeResult<T> = { ok: true; data: T } | TimeRefusal

/** A refusal in both languages. */
export const timeRefusal = (code: TimeRefusal['code'], messageSv: string, messageEn: string, details?: Record<string, unknown>): TimeRefusal => ({
  ok: false,
  code,
  messageSv,
  messageEn,
  ...(details ? { details } : {}),
})

const NOT_FOUND = timeRefusal('NOT_FOUND', 'Tiden hittades inte.', 'The time entry was not found.')
const OWN_HOURS_ONLY = timeRefusal(
  'FORBIDDEN',
  'Du kan bara lägga in din egen tid. En ägare eller administratör kan lägga in tid för andra i teamet.',
  "You can only write your own hours. An owner or admin can write them for others in the team.",
)
const ON_INVOICE = timeRefusal(
  'CONFLICT',
  'Tiden ligger på en faktura. Ta bort utkastet eller kreditera fakturan för att ändra den.',
  'The hours are on an invoice. Delete the draft, or credit the invoice, to change them.',
  { reason: 'on_invoice' },
)
const OUTSIDE_KEY = timeRefusal(
  'FORBIDDEN',
  'Nyckeln gäller bara vissa klienter. Den når varken övrig tid eller veckolås.',
  'This key is limited to certain clients. It reaches neither other hours nor week locks.',
)
/** The refusal every write door gives a key that may only read in a company. */
const readOnlyKey = (): TimeRefusal => ({ ok: false, code: 'FORBIDDEN', ...readOnlyRefusal('CONNECTION_READ_ONLY') })

/** The clients of `ids` the person reaches in the team: reading a client is enough to work on it. */
async function reachedClients(supabase: SupabaseClient, scope: TimeScope, ids: string[]): Promise<Set<string>> {
  const pairs = await readInSlices<{ company_id: string }>(ids, (slice) =>
    (scope.source === 'app'
      ? supabase.rpc('byra_task_clients', { p_for_write: false })
      : supabase.rpc('byra_task_clients_for', { p_user_id: scope.userId, p_for_write: false })
    )
      .eq('team_id', scope.teamId)
      .in('company_id', slice),
  )
  if (pairs.error) throw pairs.error
  return new Set(pairs.data.map((pair) => pair.company_id))
}

/** Is the client within the key's own company allowlist? */
export function withinKey(scope: Pick<TimeScope, 'restrictTo'>, companyId: string | null): boolean {
  return !scope.restrictTo || (companyId !== null && scope.restrictTo.some((id) => id.toLowerCase() === companyId))
}

/** Why the key may not write hours on these clients (null: hours on none), or null when it may. */
function keyRefusal(scope: Pick<TimeScope, 'restrictTo' | 'readOnly'>, companyIds: ReadonlyArray<string | null>): TimeRefusal | null {
  if (companyIds.some((id) => !withinKey(scope, id))) return OUTSIDE_KEY
  const readOnly = new Set(scope.readOnly?.map((id) => id.toLowerCase()))
  return companyIds.some((id) => id !== null && readOnly.has(id)) ? readOnlyKey() : null
}

/** The locked weeks among these people's days, for the refusal of a write that met one. */
async function lockedWeeks(supabase: SupabaseClient, scope: TimeScope, rows: Array<{ user_id: string | null; worked_on: string }>) {
  const weeks = [...new Set(rows.map((row) => startOfIsoWeek(row.worked_on)))]
  const people = [...new Set(rows.map((row) => row.user_id).filter((id): id is string => id !== null))]
  const { data, error } = await supabase
    .from('byra_time_weeks')
    .select('user_id, week_start')
    .eq('team_id', scope.teamId)
    .in('user_id', people)
    .in('week_start', weeks)
  if (error) throw error
  return (data ?? []) as Array<{ user_id: string; week_start: string }>
}

const weekLocked = (weeks: Array<{ user_id: string; week_start: string }>) =>
  timeRefusal('CONFLICT', 'Veckan är låst. Lås upp den för att ändra tiden.', 'The week is locked. Unlock it to change the hours.', {
    reason: 'week_locked',
    locked_weeks: weeks,
  })

/**
 * In a locked week the hours to bill are still open to who runs the team. The
 * table guard knows a session's caller but not whom a service-role door
 * writes for, so a member's change through one is refused here.
 */
async function lockedBillable(
  supabase: SupabaseClient,
  scope: TimeScope,
  changes: Array<{ before: Pick<TimeEntryRow, 'user_id' | 'worked_on' | 'billable_hours'>; billable: number }>,
): Promise<TimeRefusal | null> {
  if (scope.source === 'app' || scope.manages) return null
  const changed = changes.filter(({ before, billable }) => before.billable_hours !== billable).map(({ before }) => before)
  if (changed.length === 0) return null
  const locked = await lockedWeeks(supabase, scope, changed)
  const met = locked.filter((week) => changed.some((row) => row.user_id === week.user_id && startOfIsoWeek(row.worked_on) === week.week_start))
  return met.length > 0 ? weekLocked(met) : null
}

/** A refusal of the table guards in words. Any other failure is thrown, for the door to answer as it is. */
async function refuseOrThrow(
  supabase: SupabaseClient,
  scope: TimeScope,
  error: { code?: string },
  rows: Array<{ user_id: string | null; worked_on: string }>,
): Promise<TimeRefusal> {
  if (error.code === '55000') return weekLocked(await lockedWeeks(supabase, scope, rows))
  if (error.code === '55006') return ON_INVOICE
  if (error.code === '22023') {
    return timeRefusal(
      'CONFLICT',
      'Klienten eller personen hör inte till byråns team längre. Ladda om sidan och försök igen.',
      "The client or the person is no longer in the firm's team. Reload and try again.",
    )
  }
  if (error.code === '23505') {
    return timeRefusal(
      'CONFLICT',
      'Samma referens skrevs nyss av ett annat anrop. Försök igen.',
      'Another call just wrote the same external_reference. Try again.',
    )
  }
  if (error.code === '42501') return OWN_HOURS_ONLY
  throw error
}

/** The clients the entries name that the person does not reach, or null when they reach them all. */
async function clientRefusal(supabase: SupabaseClient, scope: TimeScope, companyIds: string[]): Promise<TimeRefusal | null> {
  const ids = [...new Set(companyIds)]
  if (ids.length === 0) return null
  const reached = await reachedClients(supabase, scope, ids)
  const missing = ids.filter((id) => !reached.has(id))
  if (missing.length === 0) return null
  return timeRefusal(
    'NOT_FOUND',
    'En eller flera av klienterna finns inte bland byråns klienter som du når.',
    "One or more of the clients is not among the firm's clients you reach.",
    { company_ids: missing },
  )
}

const columnsOf = (entry: Omit<TimeEntryInput, 'user_id' | 'external_reference'>) => ({
  kind: entry.kind,
  company_id: entry.company_id,
  client_name: entry.client_name,
  activity: entry.activity,
  worked_on: entry.date,
  hours: entry.hours,
  billable_hours: entry.billable_hours,
  note: entry.note,
})

/**
 * Adds the entries, all or none. One with an external_reference the team
 * already has updates that entry, so a call sent again never adds hours
 * twice. The answer keeps the order of the call.
 */
export async function writeTimeEntries(
  supabase: SupabaseClient,
  scope: TimeScope,
  entries: TimeEntryInput[],
): Promise<TimeResult<{ entries: TimeEntryRow[] }>> {
  const rows = entries.map((entry) => ({
    team_id: scope.teamId,
    user_id: entry.user_id ?? scope.userId,
    ...columnsOf(entry),
    external_reference: entry.external_reference,
    source: scope.source,
    created_by: scope.userId,
  }))
  if (!scope.manages && rows.some((row) => row.user_id !== scope.userId)) return OWN_HOURS_ONLY
  const outsideKey = keyRefusal(scope, rows.map((row) => row.company_id))
  if (outsideKey) return outsideKey

  const people = [...new Set(rows.map((row) => row.user_id))]
  const { data: members, error: memberError } = await supabase
    .from('team_members')
    .select('user_id')
    .eq('team_id', scope.teamId)
    .in('user_id', people)
  if (memberError) throw memberError
  const inTeam = new Set(((members ?? []) as Array<{ user_id: string }>).map((member) => member.user_id))
  const strangers = people.filter((id) => !inTeam.has(id))
  if (strangers.length > 0) {
    return timeRefusal('VALIDATION_ERROR', 'Personen är inte med i byråns team.', "The person is not in the firm's team.", { user_ids: strangers })
  }

  const outOfReach = await clientRefusal(supabase, scope, rows.flatMap((row) => (row.company_id ? [row.company_id] : [])))
  if (outOfReach) return outOfReach

  // A reference the team has names one entry: it may only be the same person's, and within the key.
  const references = rows.flatMap((row) => (row.external_reference ? [row.external_reference] : []))
  const known = await readInSlices<Pick<TimeEntryRow, 'id' | 'user_id' | 'company_id' | 'worked_on' | 'billable_hours'> & { external_reference: string }>(references, (slice) =>
    supabase
      .from('byra_time_entries')
      .select('id, user_id, company_id, worked_on, billable_hours, external_reference')
      .eq('team_id', scope.teamId)
      .in('external_reference', slice),
  )
  if (known.error) throw known.error
  const personOf = new Map(rows.map((row) => [row.external_reference, row.user_id]))
  const taken = known.data.filter((row) => row.user_id !== personOf.get(row.external_reference) || !withinKey(scope, row.company_id))
  if (taken.length > 0) {
    return timeRefusal(
      'CONFLICT',
      'Referensen används redan för en annan persons eller klients tid.',
      "The external_reference is already used for another person's or client's hours.",
      { external_references: taken.map((row) => row.external_reference) },
    )
  }
  // An entry on a client the key may only read is not moved off it either.
  const heldByReadOnly = keyRefusal(scope, known.data.map((row) => row.company_id))
  if (heldByReadOnly) return heldByReadOnly
  const billableOf = new Map(rows.map((row) => [row.external_reference, row.billable_hours]))
  const locked = await lockedBillable(supabase, scope, known.data.map((row) => ({ before: row, billable: billableOf.get(row.external_reference)! })))
  if (locked) return locked

  if (scope.dryRun) {
    // A new entry has no id yet; one whose reference the team has keeps its own.
    const idOf = new Map(known.data.map((row) => [row.external_reference, row.id]))
    const now = new Date().toISOString()
    const entries = rows.map(({ team_id: _team, created_by: _by, ...row }) => ({ ...row, id: idOf.get(row.external_reference ?? '') ?? '', invoice_id: null, created_at: now, updated_at: now }))
    return { ok: true, data: { entries } }
  }

  const table = supabase.from('byra_time_entries')
  const { data, error } = await (references.length > 0
    ? table.upsert(rows, { onConflict: 'team_id,external_reference' })
    : table.insert(rows)
  ).select(TIME_ENTRY_COLUMNS)
  if (error) return refuseOrThrow(supabase, scope, error, rows)
  const written = (data ?? []) as TimeEntryRow[]
  const byReference = new Map(written.map((row) => [row.external_reference, row]))
  return { ok: true, data: { entries: references.length === rows.length ? rows.map((row) => byReference.get(row.external_reference)!) : written } }
}

/** The entry, if the person may change it: their own, or a client's hours for who runs the team. */
async function readForWrite(supabase: SupabaseClient, scope: TimeScope, id: string): Promise<TimeEntryRow | null> {
  const { data, error } = await timeEntriesOf(supabase, scope.teamId).eq('id', id).maybeSingle()
  if (error) throw error
  const row = data as TimeEntryRow | null
  if (!row || !withinKey(scope, row.company_id)) return null
  return row.user_id === scope.userId || (scope.manages && row.kind === 'client') ? row : null
}

/** The whole entry after the change, or why the two do not fit together. */
function merged(row: TimeEntryRow, input: TimeEntryUpdateInput): Omit<TimeEntryInput, 'user_id' | 'external_reference'> | TimeRefusal {
  const kind = input.kind ?? (input.company_id || input.client_name ? 'client' : row.kind)
  const hours = input.hours ?? row.hours
  const date = input.date ?? row.worked_on
  const note = input.note === undefined ? row.note : input.note
  const activity = input.activity === undefined ? row.activity : input.activity
  if (kind !== 'client') {
    if (input.company_id || input.client_name || input.billable_hours || (kind === 'absence' && input.activity)) {
      return timeRefusal(
        'VALIDATION_ERROR',
        'Intern tid och frånvaro har ingen klient och faktureras inte, och frånvaro har inget moment.',
        'Internal hours and absence have no client and are not billed, and absence has no activity.',
      )
    }
    return { kind, company_id: null, client_name: null, activity: kind === 'absence' ? null : activity, date, hours, billable_hours: 0, note }
  }
  const client = input.company_id
    ? { company_id: input.company_id, client_name: null }
    : input.client_name
      ? { company_id: null, client_name: input.client_name }
      : { company_id: row.company_id, client_name: row.company_id ? null : row.client_name }
  if (!client.company_id && !client.client_name) {
    return timeRefusal('VALIDATION_ERROR', 'Välj vilken klient tiden gäller.', 'Client hours name a company_id or a client_name.')
  }
  const billable = input.billable_hours ?? (row.kind === 'client' ? billableAfter(row, hours) : hours)
  return { kind, ...client, activity, date, hours, billable_hours: billable, note }
}

export async function updateTimeEntry(
  supabase: SupabaseClient,
  scope: TimeScope,
  id: string,
  input: TimeEntryUpdateInput,
): Promise<TimeResult<{ entry: TimeEntryRow }>> {
  const row = await readForWrite(supabase, scope, id)
  if (!row) return NOT_FOUND
  const next = merged(row, input)
  if ('ok' in next) return next
  const outsideKey = keyRefusal(scope, [row.company_id, next.company_id])
  if (outsideKey) return outsideKey
  if (row.user_id !== scope.userId && next.kind !== 'client') return OWN_HOURS_ONLY
  if (next.company_id && next.company_id !== row.company_id) {
    const outOfReach = await clientRefusal(supabase, scope, [next.company_id])
    if (outOfReach) return outOfReach
  }
  if (row.invoice_id) return ON_INVOICE
  const locked = await lockedBillable(supabase, scope, [{ before: row, billable: next.billable_hours }])
  if (locked) return locked
  const columns = columnsOf(next)
  if (scope.dryRun) return { ok: true, data: { entry: { ...row, ...columns, client_name: columns.client_name ?? row.client_name } } }

  const { data, error } = await supabase
    .from('byra_time_entries')
    .update({
      kind: columns.kind,
      company_id: columns.company_id,
      client_name: columns.client_name,
      activity: columns.activity,
      worked_on: columns.worked_on,
      hours: columns.hours,
      billable_hours: columns.billable_hours,
      note: columns.note,
    })
    .eq('id', row.id)
    .eq('team_id', scope.teamId)
    .select(TIME_ENTRY_COLUMNS)
    .maybeSingle()
  if (error) return refuseOrThrow(supabase, scope, error, [row, { user_id: row.user_id, worked_on: next.date }])
  if (!data) return NOT_FOUND
  return { ok: true, data: { entry: data as TimeEntryRow } }
}

export async function deleteTimeEntry(supabase: SupabaseClient, scope: TimeScope, id: string): Promise<TimeResult<{ id: string }>> {
  const row = await readForWrite(supabase, scope, id)
  if (!row) return NOT_FOUND
  const outsideKey = keyRefusal(scope, [row.company_id])
  if (outsideKey) return outsideKey
  if (row.invoice_id) return ON_INVOICE
  if (scope.dryRun) return { ok: true, data: { id: row.id } }
  const { data, error } = await supabase.from('byra_time_entries').delete().eq('id', row.id).eq('team_id', scope.teamId).select('id')
  if (error) return refuseOrThrow(supabase, scope, error, [row])
  if ((data ?? []).length === 0) return NOT_FOUND
  return { ok: true, data: { id: row.id } }
}

export interface TimeWeekLock {
  user_id: string
  week_start: string
  locked_at: string | null
}

/** Locks or unlocks a person's week (any day of it). Locking a locked week keeps the first lock. */
export async function setTimeWeekLock(
  supabase: SupabaseClient,
  scope: TimeScope,
  input: { day: string; userId?: string; locked: boolean },
): Promise<TimeResult<TimeWeekLock>> {
  const userId = input.userId?.toLowerCase() ?? scope.userId
  const weekStart = startOfIsoWeek(input.day)
  if (scope.restrictTo) return OUTSIDE_KEY
  if (userId !== scope.userId && !scope.manages) {
    return timeRefusal(
      'FORBIDDEN',
      'Du kan bara låsa din egen vecka. En ägare eller administratör kan låsa andras.',
      "You can only lock your own week. An owner or admin can lock others'.",
    )
  }
  const read = async () => {
    const { data, error } = await supabase
      .from('byra_time_weeks')
      .select('locked_at')
      .eq('team_id', scope.teamId)
      .eq('user_id', userId)
      .eq('week_start', weekStart)
      .maybeSingle()
    if (error) throw error
    return (data as { locked_at: string } | null)?.locked_at ?? null
  }
  const answer = (lockedAt: string | null): TimeResult<TimeWeekLock> => ({ ok: true, data: { user_id: userId, week_start: weekStart, locked_at: lockedAt } })

  if (scope.dryRun) return answer(input.locked ? (await read()) ?? new Date().toISOString() : null)
  if (!input.locked) {
    const { error } = await supabase.from('byra_time_weeks').delete().eq('team_id', scope.teamId).eq('user_id', userId).eq('week_start', weekStart)
    if (error) throw error
    return answer(null)
  }
  const { data, error } = await supabase
    .from('byra_time_weeks')
    .insert({ team_id: scope.teamId, user_id: userId, week_start: weekStart, locked_by: scope.userId })
    .select('locked_at')
    .single()
  if (!error) return answer((data as { locked_at: string }).locked_at)
  if (error.code === '23505') return answer(await read())
  if (error.code === '22023') return timeRefusal('VALIDATION_ERROR', 'Personen är inte med i byråns team.', "The person is not in the firm's team.")
  throw error
}
