/**
 * Who booked a verifikat, as a kind: a person, an agent, a rule (a scheduled
 * run), the system, or an import of history kept elsewhere. The one reading
 * of the commit columns behind the verifikat list's "who" column and filter,
 * the series line's share of verifikat booked without a person, and the
 * verifikat page's "Därför bokfördes den så" (lib/suggestion-log/receipt-display).
 *
 * Read off journal_entries.committed_actor_type (WHO relayed the commit,
 * migration 20260619120000). An entry committed before that column existed
 * reads the way behandlingshistoriken reads it: an API-key commit method is
 * an agent, anything else a person. An imported verifikat (an SIE file or a
 * provider migration: source_type 'import' or commit_method 'migration') is
 * history brought in, whoever submitted it.
 *
 * Pure and client-safe. The PostgREST filters below are the same reading in
 * the list query's terms; a change here changes both.
 */

/** Who committed, from the actor columns alone. */
export type CommittedActorKind = 'person' | 'agent' | 'rule' | 'system'

/** Who booked the verifikat: the committed actor, or an import. */
export type VoucherActorKind = CommittedActorKind | 'import'

/** Actor types that are an agent: a key, a connected AI, a service account, the in-app assistant. */
export const AGENT_ACTOR_TYPES = ['api_key', 'mcp_oauth', 'service_account', 'agent_chat'] as const

/** Every committed_actor_type that is not a person (the CHECK constraint's other values). */
const NON_PERSON_ACTOR_TYPES = [...AGENT_ACTOR_TYPES, 'cron', 'system'] as const

/**
 * The kind of actor that committed: a person (`user`), an agent, a rule (a
 * scheduled run, `cron`) or the system. No actor recorded: an API-key commit
 * method is an agent, anything else a person.
 */
export function committedActorKind(
  actorType: string | null | undefined,
  commitMethod?: string | null,
): CommittedActorKind {
  switch (actorType) {
    case 'user':
      return 'person'
    case 'api_key':
    case 'mcp_oauth':
    case 'service_account':
    case 'agent_chat':
      return 'agent'
    case 'cron':
      return 'rule'
    case 'system':
      return 'system'
    default:
      return commitMethod === 'api_key' ? 'agent' : 'person'
  }
}

interface ImportColumns {
  source_type: string | null
  commit_method: string | null
}

/** History brought in from elsewhere: an SIE import or a provider migration. */
export function isImportedVoucher(entry: ImportColumns): boolean {
  return entry.source_type === 'import' || entry.commit_method === 'migration'
}

export interface VoucherActorColumns extends ImportColumns {
  status: string
  committed_actor_type: string | null
}

/** Who booked a verifikat; null for one that is not booked (a draft, a cancelled draft). */
export function voucherActorKind(entry: VoucherActorColumns): VoucherActorKind | null {
  if (entry.status !== 'posted' && entry.status !== 'reversed') return null
  if (isImportedVoucher(entry)) return 'import'
  return committedActorKind(entry.committed_actor_type, entry.commit_method)
}

/** Booked with no person: a rule, the system or an agent. An import is history, not counted. */
export function bookedWithoutPerson(kind: VoucherActorKind | null): boolean {
  return kind === 'rule' || kind === 'system' || kind === 'agent'
}

// ── The list's "who" filter ────────────────────────────────────────────

/**
 * The verifikat list's quick filter: booked by a person, by everything that
 * is not a person (rules, the system, agents, imports), or the verifikat
 * that correct or reverse another (a storno, a rättelse).
 */
export const VOUCHER_WHO_FILTERS = ['person', 'automatic', 'corrections'] as const
export type VoucherWhoFilter = (typeof VOUCHER_WHO_FILTERS)[number]

/** Whether a value (the list's `who` query parameter, a menu choice) names one of the filters. */
export function isVoucherWhoFilter(value: string | null | undefined): value is VoucherWhoFilter {
  return (VOUCHER_WHO_FILTERS as readonly (string | null | undefined)[]).includes(value)
}

/** The source types of a verifikat that corrects or reverses another (CorrectionChain's roles). */
export const CORRECTING_SOURCE_TYPES = ['storno', 'correction'] as const

/**
 * Whether a verifikat is in the filter's set: the same reading, column for
 * column, as applyVoucherWhoFilter (which leaves the status to the list's
 * own filters).
 */
export function matchesVoucherWhoFilter(entry: Omit<VoucherActorColumns, 'status'>, filter: VoucherWhoFilter): boolean {
  if (filter === 'corrections') {
    return (CORRECTING_SOURCE_TYPES as readonly (string | null)[]).includes(entry.source_type)
  }
  const person =
    !isImportedVoucher(entry) && committedActorKind(entry.committed_actor_type, entry.commit_method) === 'person'
  return filter === 'person' ? person : !person
}

const NON_PERSON_LIST = `(${NON_PERSON_ACTOR_TYPES.join(',')})`
/** An entry committed before the actor columns existed, through an API key: an agent. */
const AGENT_BEFORE_ACTOR_COLUMNS = 'and(committed_actor_type.is.null,commit_method.eq.api_key)'
/** commit_method IS DISTINCT FROM 'migration'. */
const NOT_MIGRATED = 'commit_method.is.null,commit_method.neq.migration'

/**
 * The PostgREST filters the "who" reading needs. Any builder that has them
 * fits, and the same builder type comes back (the pattern of
 * applyVerifikatSearch in ./verifikat-search.ts).
 */
interface WhoFilterQuery {
  neq(column: string, value: string): WhoFilterQuery
  in(column: string, values: readonly string[]): WhoFilterQuery
  or(filters: string): WhoFilterQuery
}

/**
 * Narrows a `journal_entries` query to the verifikat the filter shows, as
 * column filters, so the count and the pages stay one statement. 'person'
 * and 'automatic' split every booked verifikat between them.
 */
export function applyVoucherWhoFilter<Q extends { [K in keyof WhoFilterQuery]: unknown }>(
  query: Q,
  filter: VoucherWhoFilter,
): Q {
  const q = query as unknown as WhoFilterQuery
  switch (filter) {
    case 'corrections':
      return q.in('source_type', CORRECTING_SOURCE_TYPES) as unknown as Q
    case 'person':
      // Not imported, and a person committed it (or no actor was recorded
      // and it did not come through an API key).
      return q
        .neq('source_type', 'import')
        .or(NOT_MIGRATED)
        .or(
          'committed_actor_type.eq.user,' +
            'and(committed_actor_type.is.null,or(commit_method.is.null,commit_method.neq.api_key))',
        ) as unknown as Q
    case 'automatic':
      // Everything 'person' leaves: imported, or committed by anything but a person.
      return q.or(
        [
          'source_type.eq.import',
          'commit_method.eq.migration',
          `committed_actor_type.in.${NON_PERSON_LIST}`,
          AGENT_BEFORE_ACTOR_COLUMNS,
        ].join(','),
      ) as unknown as Q
  }
}

/**
 * Narrows a `journal_entries` query to the verifikat booked without a person
 * (bookedWithoutPerson): not imported, committed by a rule, the system or an
 * agent. For the series line's share; the caller narrows to booked statuses.
 */
export function applyBookedWithoutPersonFilter<Q extends { [K in keyof WhoFilterQuery]: unknown }>(query: Q): Q {
  const q = query as unknown as WhoFilterQuery
  return q
    .neq('source_type', 'import')
    .or(NOT_MIGRATED)
    .or(`committed_actor_type.in.${NON_PERSON_LIST},${AGENT_BEFORE_ACTOR_COLUMNS}`) as unknown as Q
}
