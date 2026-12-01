/**
 * Behandlingshistorik as the report view reads it: who did each event (a
 * person, an agent or API key, a rule or the system, an import), what a
 * free-text search finds, and the counts the view's filters show.
 *
 * Pure and client-safe. The view filters the events it already loaded; the
 * statutory outputs (PDF, XLSX, CSV, the v1 report and MCP) carry none of it.
 */
import {
  BEHANDLINGSHISTORIK_CATEGORIES,
  IMPORTED_VOUCHER_COMMIT_METHOD,
  type BehandlingshistorikCategory,
  type BehandlingshistorikEvent,
} from './behandlingshistorik-types'

export const BEHANDLINGSHISTORIK_ACTOR_KINDS = ['person', 'agent', 'system', 'import'] as const

export type BehandlingshistorikActorKind = (typeof BEHANDLINGSHISTORIK_ACTOR_KINDS)[number]

/** The detail line of a verifikat an SIE import or a provider migration wrote. */
const IMPORTED_VOUCHER_DETAIL = `Bokföringssätt: ${IMPORTED_VOUCHER_COMMIT_METHOD}`

/** What the kind is read from: an event as the report sends it, or its raw form (same actor type). */
export type ActorKindInput = Pick<BehandlingshistorikEvent, 'category' | 'code' | 'details'> & {
  actor: Pick<BehandlingshistorikEvent['actor'], 'type'>
}

/**
 * Who did an event, as one of four kinds:
 *
 * - import: what came in from a file or another system. Every event of the
 *   Import category (SIE and bank files, migration resets), a verifikat an
 *   SIE import or a provider migration wrote, and the correction history the
 *   source system carried. The actor text still names who brought it in.
 * - agent: an API key, an MCP connection, the in-app assistant or a service
 *   account, also when it acted for a person ("Claude åt Anna").
 * - system: a scheduled run or the system itself (rules, Arkiv, a provider's
 *   own steps).
 * - person: a signed-in person. A person's decision on an agent's proposal is
 *   the person's; the proposal is named in the event's details.
 */
export function behandlingshistorikActorKind(event: ActorKindInput): BehandlingshistorikActorKind {
  if (
    event.category === 'import' ||
    event.code === 'journal_entry.imported_correction_history' ||
    event.details.includes(IMPORTED_VOUCHER_DETAIL)
  ) {
    return 'import'
  }
  switch (event.actor.type) {
    case 'api_key':
    case 'mcp_oauth':
    case 'agent_chat':
    case 'service_account':
      return 'agent'
    case 'cron':
    case 'system':
      return 'system'
    default:
      return 'person'
  }
}

/** Case and whitespace folded away, so "A 413" and "a413" read the same. */
function fold(raw: string): string {
  return raw.toLocaleLowerCase('sv-SE').replace(/\s+/g, '')
}

/** Between two fields of the search text: a search never runs from one field into the next. */
const FIELD_BREAK = '\u0000'

type SearchableEvent = Pick<BehandlingshistorikEvent, 'event' | 'object' | 'actor' | 'details'>

/** The text a search reads, folded once: the event, what it concerns (voucher, file, account), who did it, its details. */
export function behandlingshistorikSearchText(event: SearchableEvent): string {
  return [event.event, event.object ?? '', event.actor.label, ...event.details].map(fold).join(FIELD_BREAK)
}

function textHas(searchText: string, foldedNeedle: string): boolean {
  return foldedNeedle === '' || searchText.includes(foldedNeedle)
}

/**
 * True when the search finds the event: its text holds what was typed,
 * ignoring case and whitespace ("A 413" finds A413, "anna" finds
 * anna@example.se). An empty search finds every event.
 */
export function matchesBehandlingshistorikSearch(event: SearchableEvent, search: string): boolean {
  return textHas(behandlingshistorikSearchText(event), fold(search))
}

/** One event with its kind and its search text, worked out once per load. */
export interface BehandlingshistorikRow {
  event: BehandlingshistorikEvent
  kind: BehandlingshistorikActorKind
  text: string
}

export function behandlingshistorikRows(events: readonly BehandlingshistorikEvent[]): BehandlingshistorikRow[] {
  return events.map((event) => ({
    event,
    kind: behandlingshistorikActorKind(event),
    text: behandlingshistorikSearchText(event),
  }))
}

/** The kinds that occur among the rows, in the filter's order. */
export function actorKindsPresent(rows: readonly BehandlingshistorikRow[]): BehandlingshistorikActorKind[] {
  const seen = new Set(rows.map((row) => row.kind))
  return BEHANDLINGSHISTORIK_ACTOR_KINDS.filter((kind) => seen.has(kind))
}

export interface BehandlingshistorikFilter {
  category: BehandlingshistorikCategory | 'all'
  kind: BehandlingshistorikActorKind | 'all'
  search: string
}

export interface FilteredBehandlingshistorik {
  rows: BehandlingshistorikRow[]
  /** Per category, and all: the events the kind and the search let through. */
  categoryCounts: Record<BehandlingshistorikCategory | 'all', number>
  /** Per kind, and all: the events the category and the search let through. */
  kindCounts: Record<BehandlingshistorikActorKind | 'all', number>
}

function zeroCounts<K extends string>(keys: readonly K[]): Record<K | 'all', number> {
  const counts = { all: 0 } as Record<K | 'all', number>
  for (const key of keys) counts[key] = 0
  return counts
}

/**
 * The rows the category, the kind and the search let through, in their
 * order. Each filter's counts follow the other two, so a count always says
 * how many rows choosing it would show.
 */
export function filterBehandlingshistorik(
  rows: readonly BehandlingshistorikRow[],
  filter: BehandlingshistorikFilter,
): FilteredBehandlingshistorik {
  const needle = fold(filter.search)
  const categoryCounts = zeroCounts(BEHANDLINGSHISTORIK_CATEGORIES)
  const kindCounts = zeroCounts(BEHANDLINGSHISTORIK_ACTOR_KINDS)
  const visible: BehandlingshistorikRow[] = []
  for (const row of rows) {
    if (!textHas(row.text, needle)) continue
    const categoryOk = filter.category === 'all' || row.event.category === filter.category
    const kindOk = filter.kind === 'all' || row.kind === filter.kind
    if (kindOk) {
      categoryCounts.all += 1
      categoryCounts[row.event.category] += 1
    }
    if (categoryOk) {
      kindCounts.all += 1
      kindCounts[row.kind] += 1
    }
    if (categoryOk && kindOk) visible.push(row)
  }
  return { rows: visible, categoryCounts, kindCounts }
}
