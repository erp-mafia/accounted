/**
 * Aktivitet in the byrå cockpit: what happened at every client, one line per
 * event, newest first, so a byrå that works through agents and its own
 * systems sees where each thing landed. Read only, from the records that
 * already say so; nothing is written for it.
 *
 * Three kinds of line:
 *   - booked: a verifikat posted in the window (journal_entries, imported
 *     history left out), with who committed it, the person it acted for and
 *     whether its underlag is missing, by the rule every list in the app
 *     reads it with (lib/bookkeeping/missing-underlag.ts);
 *   - waiting: a proposal waiting in Att godkänna (pending_operations
 *     'pending'), however long ago it was staged;
 *   - stopped: a write an agent tried that was refused, from the MCP tool
 *     call log (event_log mcp.tool_called). The same refusal repeated by the
 *     same connection at the same client collapses into one line with its
 *     count. A call over the per-minute limit is not a stop: it waited and
 *     can be sent again (the connection's own drawer on Åtkomst counts them).
 *     Calls through the REST API are not in that log, so they have no line.
 *
 * Read on the person's session: RLS decides which clients are there, so a
 * member limited to chosen clients sees theirs. The names of the people the
 * lines act for are read with the service role, for exactly the ids the rows
 * name (profiles RLS keeps a profile to its person).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { managesByra } from '@/lib/byra/access-model'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { fetchCompanySettingsNames } from '@/lib/company/settings-names'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { committedActorKind } from '@/lib/bookkeeping/voucher-actor'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { scopeKind } from '@/lib/auth/scope-catalog'
import { isApiKeyScope } from '@/lib/permissions/doors'
import { listAllMissingUnderlagIds } from '@/lib/bookkeeping/missing-underlag'
import { mapWithConcurrency } from '@/lib/concurrency'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { headlineAmount } from '@/components/pending-operations/review-model'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { PendingOperationType } from '@/types'

/** The window of booked and stopped lines, in days back from now. Waiting lines have none. */
export const ACTIVITY_DAYS = 7

/** Booked lines read at most (newest first, over every client): past it the page says the list is cut. */
export const BOOKED_CAP = 500

/** Proposals read at most. */
export const WAITING_CAP = 500

/** Refused calls read at most before they collapse. */
export const STOP_READ_CAP = 2000

/**
 * The refusals that stopped a write from landing. Left out: a call over the
 * per-minute limit (it waited), arguments the server could not read and a
 * tool that does not exist (the agent's own slip, answered at once and sent
 * again), and a bridge pointed at the wrong tool.
 */
const STOP_ERROR_KINDS: ReadonlySet<string> = new Set([
  'execution',
  'scope_denied',
  'capability_denied',
  'company_access_denied',
  'test_key_write_blocked',
  'unattended_write_blocked',
  'package_off',
])

export type ActivityState = 'booked' | 'waiting' | 'stopped'

/** Who did it, by kind: a person or an agent of the byrå, or anyone of the client's own. */
export type ActivityWho = 'person' | 'agent' | 'client'

export interface ActivityRow {
  /** Unique in the list: the kind and the record's id. */
  key: string
  state: ActivityState
  /** When it happened: the commit, the staging, the last refusal. */
  at: string
  companyId: string
  companyName: string
  /** The stored actor columns, and the person they acted for. */
  actorType: string | null
  actorLabel: string | null
  personName: string | null
  who: ActivityWho
  /** booked: the verifikat. */
  entryId?: string
  voucher?: string
  description?: string
  /** booked: the verifikat's total (its debit side). waiting: the amount the proposal states. Null when there is none. */
  amount?: number | null
  /** waiting: the amount's currency when it is not kronor. */
  currency?: string | null
  /** booked: the verifikat needs an underlag and has none. */
  missingUnderlag?: boolean
  /** waiting: the proposal. */
  operationId?: string
  operationType?: string
  title?: string
  titleI18n?: unknown
  /** stopped: the tool, its refusal and how many times it came back. */
  tool?: string
  errorCode?: string | null
  errorKind?: string | null
  message?: string | null
  requestId?: string | null
  count?: number
}

export interface ByraActivity {
  team: { id: string; name: string }
  /** Whether the person may add client companies (owner or admin of the byrå). */
  addsClients: boolean
  /** The clients the person reaches, by name. */
  clients: Array<{ id: string; name: string }>
  days: number
  /** The Swedish calendar day the list was read on, for its day headings. */
  today: string
  rows: ActivityRow[]
  /** A kind reached its cap: the oldest lines of it are not shown. */
  capped: { booked: boolean; waiting: boolean; stopped: boolean }
}

// ── Pure readings ─────────────────────────────────────────────────────

export interface ToolCallRow {
  sequence: number
  created_at: string
  company_id: string
  user_id: string | null
  tool: string | null
  scope: string | null
  error_code: string | null
  error_kind: string | null
  message: string | null
  request_id: string | null
  actor_type: string | null
  actor_id: string | null
  actor_label: string | null
}

/**
 * Write scopes whose tools never reach the client's books or registers: the
 * agent's own memory and questions, the forecast's rows, the byrå's tasks and hours.
 * A refusal there stopped nothing that would have landed.
 */
const OFF_BOOKS_SCOPES: ReadonlySet<string> = new Set(['agent:write', 'forecast:write', 'tasks:write', 'time:write'])

/** A refused call that stopped a write: a write tool, refused for a reason that is not the agent's own slip. */
export function isStoppedWrite(row: Pick<ToolCallRow, 'scope' | 'error_kind'>): boolean {
  if (!row.error_kind || !STOP_ERROR_KINDS.has(row.error_kind)) return false
  if (!row.scope || !isApiKeyScope(row.scope) || OFF_BOOKS_SCOPES.has(row.scope)) return false
  return scopeKind(row.scope) === 'write'
}

/**
 * The refusals as lines: the same refusal (tool and code) by the same
 * connection at the same client is one line, at its newest moment, with how
 * many times it came. Rows come newest first.
 */
export function collapseStops(rows: readonly ToolCallRow[]): Array<ToolCallRow & { count: number }> {
  const lines = new Map<string, ToolCallRow & { count: number }>()
  for (const row of rows) {
    const key = [row.company_id, row.actor_id ?? row.user_id ?? '', row.tool ?? '', row.error_code ?? row.error_kind ?? ''].join('|')
    const line = lines.get(key)
    if (line) line.count += 1
    else lines.set(key, { ...row, count: 1 })
  }
  return [...lines.values()]
}

/** A verifikat's total: its debit side, rounded to the öre. */
export function entryTotal(lines: ReadonlyArray<{ debit_amount: number | string | null }> | null | undefined): number | null {
  if (!lines) return null
  return roundOre(lines.reduce((sum, line) => sum + (Number(line.debit_amount) || 0), 0))
}

/**
 * Who did it, by kind. A person the byrå team does not hold is the client's
 * own, and so is their agent. A rule or the system acts for no one, and
 * reads as an agent of the byrå's books.
 */
export function activityWho(kind: 'person' | 'agent' | 'rule' | 'system', personId: string | null, teamMemberIds: ReadonlySet<string>): ActivityWho {
  if (kind === 'rule' || kind === 'system') return 'agent'
  if (personId && !teamMemberIds.has(personId)) return 'client'
  return kind === 'person' ? 'person' : 'agent'
}

/** The actor type of a tool call as an attribution reads it. */
function callActorKind(actorType: string | null): 'person' | 'agent' {
  return actorType === 'user' ? 'person' : 'agent'
}

/** Newest first; a tie keeps the kinds in a fixed order so a reload shows the same list. */
export function sortActivity(rows: ActivityRow[]): ActivityRow[] {
  const order: Record<ActivityState, number> = { stopped: 0, waiting: 1, booked: 2 }
  return rows.sort((a, b) => b.at.localeCompare(a.at) || order[a.state] - order[b.state] || a.key.localeCompare(b.key))
}

// ── The reads ─────────────────────────────────────────────────────────

interface EntryRow {
  id: string
  company_id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  commit_method: string | null
  committed_at: string
  committed_actor_type: string | null
  committed_actor_label: string | null
  committed_by: string | null
  user_id: string | null
  lines: Array<{ debit_amount: number | string | null }> | null
}

interface OperationRow {
  id: string
  company_id: string
  operation_type: string
  title: string
  title_i18n: unknown
  preview_data: Record<string, unknown> | null
  created_at: string
  actor_type: string | null
  actor_label: string | null
  user_id: string | null
}

const ENTRY_SELECT =
  'id, company_id, voucher_series, voucher_number, entry_date, description, commit_method, committed_at, committed_actor_type, committed_actor_label, committed_by, user_id, lines:journal_entry_lines(debit_amount)'

const OPERATION_SELECT = 'id, company_id, operation_type, title, title_i18n, preview_data, created_at, actor_type, actor_label, user_id'

const CALL_SELECT =
  'sequence, created_at, company_id, user_id, tool:data->>tool, scope:data->>requiredScope, error_code:data->>errorCode, error_kind:data->>errorKind, message:data->>errorMessage, request_id:data->>requestId, actor_type:data->>actorType, actor_id:data->>actorId, actor_label:data->>actorLabel'

/** Newest first over every slice, cut at the cap; `capped` says whether anything was cut. */
function newest<T>(rows: T[], at: (row: T) => string, cap: number): { rows: T[]; capped: boolean } {
  rows.sort((a, b) => at(b).localeCompare(at(a)))
  return rows.length > cap ? { rows: rows.slice(0, cap), capped: true } : { rows, capped: rows.length === cap }
}

/** How many clients' missing underlag are read at a time. */
const MISSING_READS_AT_ONCE = 8

/**
 * The booked lines whose verifikat lack an underlag, asked per client over
 * the bokföringsdatum its lines span. One definition for the whole app, so
 * this list and the client's own agree.
 */
async function missingUnderlag(supabase: SupabaseClient, entries: readonly EntryRow[]): Promise<Set<string>> {
  const spans = new Map<string, { dateFrom: string; dateTo: string }>()
  for (const { company_id, entry_date } of entries) {
    const span = spans.get(company_id)
    if (!span) spans.set(company_id, { dateFrom: entry_date, dateTo: entry_date })
    else {
      if (entry_date < span.dateFrom) span.dateFrom = entry_date
      if (entry_date > span.dateTo) span.dateTo = entry_date
    }
  }
  const ids = await mapWithConcurrency([...spans], MISSING_READS_AT_ONCE, ([companyId, span]) => listAllMissingUnderlagIds(supabase, companyId, span))
  return new Set(ids.flat())
}

/**
 * The byrå's activity for the person. Null when they are not a member of a
 * byrå team. Throws when a read fails.
 */
export async function loadByraActivity(
  supabase: SupabaseClient,
  service: Pick<SupabaseClient, 'from'>,
  userId: string,
  now: Date = new Date(),
): Promise<ByraActivity | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership) return null
  const team = { id: membership.teamId, name: membership.teamName }
  const addsClients = managesByra(membership.teamRole)

  // The team's live clients that the person reaches (RLS).
  const companies = await fetchAllRows<{ id: string; name: string }>(({ from, to }) =>
    supabase
      .from('companies')
      .select('id, name')
      .eq('team_id', membership.teamId)
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const today = todayIsoStockholm(now)
  const empty = { booked: false, waiting: false, stopped: false }
  if (companies.length === 0) return { team, addsClients, clients: [], days: ACTIVITY_DAYS, today, rows: [], capped: empty }

  const companyIds = companies.map((c) => c.id)
  const settingsNames = new Map((await fetchCompanySettingsNames(supabase, companyIds)).map((row) => [row.company_id, row.company_name]))
  const clients = companies
    .map((c) => ({ id: c.id, name: settingsNames.get(c.id) || c.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  const companyName = new Map(clients.map((c) => [c.id, c.name]))

  const since = new Date(now.getTime() - ACTIVITY_DAYS * 24 * 60 * 60 * 1000).toISOString()

  const [members, entries, operations, calls] = await Promise.all([
    supabase.from('team_members').select('user_id').eq('team_id', membership.teamId),
    readInSlices<EntryRow>(companyIds, (slice) =>
      supabase
        .from('journal_entries')
        .select(ENTRY_SELECT)
        .in('company_id', slice)
        .in('status', ['posted', 'reversed'])
        .gte('committed_at', since)
        // Imported history (an SIE file, a provider migration) is not something that happened here.
        .neq('source_type', 'import')
        .or('commit_method.is.null,commit_method.neq.migration')
        .order('committed_at', { ascending: false })
        .limit(BOOKED_CAP),
    ),
    readInSlices<OperationRow>(companyIds, (slice) =>
      supabase
        .from('pending_operations')
        .select(OPERATION_SELECT)
        .in('company_id', slice)
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(WAITING_CAP),
    ),
    // Paged on the log's own sequence (unique), newest first, up to the cap.
    readInSlices<ToolCallRow>(companyIds, async (slice) => ({
      data: await fetchAllRows<ToolCallRow>(
        ({ from, to }) =>
          supabase
            .from('event_log')
            .select(CALL_SELECT)
            .in('company_id', slice)
            .eq('event_type', 'mcp.tool_called')
            .gte('created_at', since)
            .eq('data->>isError', 'true')
            .order('sequence', { ascending: false })
            .range(from, to),
        { maxRows: STOP_READ_CAP },
      ),
      error: null,
    })),
  ])
  if (members.error) throw members.error
  if (entries.error) throw entries.error
  if (operations.error) throw operations.error
  if (calls.error) throw calls.error

  const teamMemberIds = new Set(((members.data ?? []) as Array<{ user_id: string }>).map((m) => m.user_id))
  const booked = newest(entries.data, (e) => e.committed_at, BOOKED_CAP)
  const waiting = newest(operations.data, (o) => o.created_at, WAITING_CAP)
  const refused = newest(calls.data, (c) => c.created_at, STOP_READ_CAP)
  const stops = collapseStops(refused.rows.filter(isStoppedWrite))

  const [names, missing] = await Promise.all([
    resolvePersonNames(service, [
      ...booked.rows.map((e) => e.committed_by ?? e.user_id),
      ...waiting.rows.map((o) => o.user_id),
      ...stops.map((s) => s.user_id),
    ]),
    missingUnderlag(supabase, booked.rows),
  ])
  const nameOf = (id: string | null) => (id ? (names.get(id) ?? null) : null)

  const rows: ActivityRow[] = [
    ...booked.rows.map((e): ActivityRow => {
      const person = e.committed_by ?? e.user_id
      return {
        key: `booked:${e.id}`,
        state: 'booked',
        at: e.committed_at,
        companyId: e.company_id,
        companyName: companyName.get(e.company_id) ?? '',
        actorType: e.committed_actor_type,
        actorLabel: e.committed_actor_label,
        personName: nameOf(person),
        who: activityWho(committedActorKind(e.committed_actor_type, e.commit_method), person, teamMemberIds),
        entryId: e.id,
        voucher: formatVoucher(e),
        description: e.description ?? '',
        amount: entryTotal(e.lines),
        missingUnderlag: missing.has(e.id),
      }
    }),
    ...waiting.rows.map((o): ActivityRow => {
      const amount = headlineAmount({ operation_type: o.operation_type as PendingOperationType, preview_data: o.preview_data ?? {} })
      return {
        key: `waiting:${o.id}`,
        state: 'waiting',
        at: o.created_at,
        companyId: o.company_id,
        companyName: companyName.get(o.company_id) ?? '',
        actorType: o.actor_type,
        actorLabel: o.actor_label,
        personName: nameOf(o.user_id),
        who: activityWho(committedActorKind(o.actor_type), o.user_id, teamMemberIds),
        operationId: o.id,
        operationType: o.operation_type,
        title: o.title,
        titleI18n: o.title_i18n ?? null,
        amount: amount?.value ?? null,
        currency: amount && !isLedgerCurrency(amount.currency) ? amount.currency : null,
      }
    }),
    ...stops.map((s): ActivityRow => ({
      key: `stopped:${s.sequence}`,
      state: 'stopped',
      at: s.created_at,
      companyId: s.company_id,
      companyName: companyName.get(s.company_id) ?? '',
      actorType: s.actor_type,
      actorLabel: s.actor_label,
      personName: nameOf(s.user_id),
      who: activityWho(callActorKind(s.actor_type), s.user_id, teamMemberIds),
      tool: s.tool ?? '',
      errorCode: s.error_code,
      errorKind: s.error_kind,
      message: s.message,
      requestId: s.request_id,
      count: s.count,
    })),
  ]

  return {
    team,
    addsClients,
    clients,
    days: ACTIVITY_DAYS,
    today,
    rows: sortActivity(rows),
    capped: { booked: booked.capped, waiting: waiting.capped, stopped: refused.capped },
  }
}
