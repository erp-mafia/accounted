/**
 * Behandlingshistorik: shared types and constants.
 *
 * Kept separate from the generator so client components can import the
 * shapes without pulling the xlsx builder into the browser bundle.
 */

export const BEHANDLINGSHISTORIK_CATEGORIES = [
  'verifikation',
  'kontoplan',
  'installningar',
  'period',
  'import',
  'atkomst',
  'arkiv',
  'beslut',
  'ovrigt',
] as const

export type BehandlingshistorikCategory = (typeof BEHANDLINGSHISTORIK_CATEGORIES)[number]

export type BehandlingshistorikActorType =
  | 'user'
  | 'api_key'
  | 'mcp_oauth'
  | 'cron'
  | 'agent_chat'
  | 'system'
  | 'service_account'

export type BehandlingshistorikSource =
  | 'journal_entries'
  | 'audit_log'
  | 'rattelse_log'
  | 'migration_reset'
  | 'sie_import'
  | 'bank_file_import'
  | 'collection_case'
  | 'suggestion_log'

export interface BehandlingshistorikActor {
  type: BehandlingshistorikActorType
  user_id: string | null
  /** Human-readable: e-mail for users, key name for API keys, "Systemet", ... */
  label: string
}

/**
 * The principal the database itself observed when a verifikat was posted
 * (journal_entries.committed_auth_role / committed_auth_uid, migration
 * 20261016110000), as opposed to the actor, which the application asserts.
 */
export interface BehandlingshistorikVerifiedPrincipal {
  /** Database role of the committing request: authenticated, service_role, or a login role such as postgres. */
  role: string
  /** auth.uid() of the committing request, when it had one. */
  user_id: string | null
  /** Human-readable, Swedish like the actor label: "Inloggad användare: anna@...", "Applikationsservern (service_role)". */
  label: string
}

export interface BehandlingshistorikEvent {
  /** Stable per source row, e.g. `audit:<uuid>`, `entry:<uuid>`. */
  id: string
  /** Registreringstidpunkt, ISO 8601 UTC. */
  occurred_at: string
  category: BehandlingshistorikCategory
  /** Stable machine code, e.g. `journal_entry.committed`. */
  code: string
  /** Swedish event label (räkenskapsinformation: stays Swedish in both locales). */
  event: string
  /** What the event concerns: voucher label, account, period name, file name. */
  object: string | null
  actor: BehandlingshistorikActor
  /**
   * Shown next to the actor. Present only on a posted verifikat that carries
   * the database's own stamp; absent on every other event and on verifikat
   * posted before the stamp existed.
   */
  verified?: BehandlingshistorikVerifiedPrincipal
  /** Human-readable detail lines (field diffs, counts, reasons). */
  details: string[]
  source: BehandlingshistorikSource
  /** Number of underlying rows this event summarises (burst collapse). */
  count: number
}

export interface BehandlingshistorikReport {
  company: { name: string; org_number: string | null }
  period: { id: string; name: string; start: string; end: string }
  /** Effective window (ISO dates, inclusive). */
  range: { from: string; to: string }
  mode: 'fiscal_year' | 'date_range'
  generated_at: string
  /** Running software version at generation time (BFNAR 2013:2 p. 9.16 second paragraph). */
  app_version: string | null
  total_events: number
  by_category: Record<BehandlingshistorikCategory, number>
  events: BehandlingshistorikEvent[]
  /** Category filter the report was generated with, if any (shown as "Urval" on the document). */
  category_filter?: BehandlingshistorikCategory[] | null
}

/**
 * The Bokföringssätt of a verifikat an SIE import or a provider migration
 * wrote (commit_method 'migration'). Its event carries it as the detail line
 * "Bokföringssätt: Importerad (SIE)", which is how the report view tells an
 * imported verifikat from one booked here.
 */
export const IMPORTED_VOUCHER_COMMIT_METHOD = 'Importerad (SIE)'

/** Swedish category labels for exports and the statutory document. */
export const BEHANDLINGSHISTORIK_CATEGORY_LABELS: Record<BehandlingshistorikCategory, string> = {
  verifikation: 'Verifikationer',
  kontoplan: 'Kontoplan',
  installningar: 'Inställningar',
  period: 'Räkenskapsår',
  import: 'Import',
  atkomst: 'Åtkomst',
  arkiv: 'Arkiv',
  beslut: 'Beslut och förslag',
  ovrigt: 'Övrigt',
}
