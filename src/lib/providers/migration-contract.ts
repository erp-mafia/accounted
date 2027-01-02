import type { ProviderRefusalReason } from './with-provider-call'

/** Serializable contract shared by the provider worker and the migration wizard. */
export const MIGRATION_RESOURCES = ['customers', 'suppliers', 'salesInvoices', 'supplierInvoices'] as const
export type MigrationResource = typeof MIGRATION_RESOURCES[number]
export type MigrationJobState = 'queued' | 'running' | 'retry_wait' | 'needs_attention' | 'completed'
export type MigrationJobPhase = 'discover' | 'import' | 'link' | 'reconcile' | 'settle' | 'completed'

/**
 * How the SIE file of a year the wizard fetched from a provider is named
 * (sie_imports.filename): a file a person uploads keeps its own name.
 */
export const PROVIDER_SIE_FILE_PREFIX = 'migration-sie-'

/**
 * How the source id of an invoice's customer or supplier starts when the
 * provider gives the party no id of its own (invoicePartySourceId): derived
 * from its org number or the invoice, with no record at the source behind it.
 */
export const DERIVED_PARTY_PREFIX = 'invoice-party:'

/**
 * Which invoices a job imports (migration_jobs.fiscal_year_scope). start and
 * end are the migrated fiscal years as imported when the job was created; the
 * worker judges each invoice by the years imported when it processes it, and
 * these bounds stand in only when no import has bounds to read then
 * (invoiceScopeNow, crm#2002). A scope built from SIE imports without bounds
 * has none.
 * allSupplierInvoices is the member's request, for this sync, for Fortnox's
 * paid supplier invoices too (crm#1114): Fortnox is otherwise listed unpaid
 * only, and every other provider always lists the whole register.
 */
export interface MigrationJobScope {
  start?: string
  end?: string
  periods?: { start:string; end:string }[]
  allSupplierInvoices?: boolean
}

export interface ProviderMigrationJob {
  review_deferred_at?: string | null
  id: string
  company_id: string
  user_id: string
  consent_id: string | null
  provider: string
  account_key: string
  resources: MigrationResource[]
  resource_index: number
  next_page: number
  phase: MigrationJobPhase
  state: MigrationJobState
  attempt: number
  worker_id: string | null
  lease_until: string | null
  next_attempt_at: string | null
  failures: number
  error_code: string | null
  fiscal_year_scope: MigrationJobScope | null
  /**
   * When a member accepted the finished job with the records that still need
   * attention (accept_provider_migration_job). Those records keep their
   * state and code, so the result lists them. Absent before migration
   * 20261005193000.
   */
  review_accepted_at?: string | null
  review_accepted_by?: string | null
  /**
   * Registers the provider refused for this job, and why (migration
   * 20261005193815). The worker skips such a register and imports the rest;
   * the wizard names it with its remedy. Absent before that migration.
   */
  refused_resources?: Partial<Record<MigrationResource, ProviderRefusalReason>>

  created_at: string
  updated_at: string
}

export interface PendingImportPayables {
  count:number
  items:{id:string;invoiceNumber:string;dueDate:string;remaining:number;currency:string}[]
}
export interface MigrationResourceCounts {
  skipReasons?: {historicalReceivable?:number;outsideFiscalYears?:number;inactive?:number;zeroTotal?:number;creditNoteInOldShape?:number}

  unchanged?: number
  resource: MigrationResource
  total: number
  imported: number
  completed: number
  skipped: number
  needs_attention: number
  pending: number
  fx_unresolved: number
  vat_unresolved: number
  /**
   * Credit notes without a credited_invoice_id once their link phase has run:
   * the provider sent no reference, or named an invoice the import could not
   * resolve. Derived from the invoice row, not from a flag
   * (migration 20260920190600).
   */
  credit_notes_unlinked: number
  /** Credit notes paired with the invoice they credit. Absent before migration 20260920190600. */
  credit_notes_linked?: number
  /**
   * Invoices declined as outside the imported fiscal years before an SIE
   * import last completed: a retry judges them again against the years
   * imported now. Absent before migration 20261118221500.
   */
  outside_years_stale?: number
}

/** The phase a record stopped in. 'import' means it is not in Accounted at all. */
export type MigrationIssuePhase = 'import' | 'link' | 'reconcile' | 'settle'

/**
 * How the user recognises a record: read from the record's own source
 * snapshot or receipt when the status is read, never stored separately.
 */
export interface MigrationIssueLabel {
  /** Invoice number, or the customer or supplier number. */
  number: string | null
  /** Invoice date, ISO day. */
  date: string | null
  /** Invoice total in its own currency. */
  amount: number | null
  currency: string | null
  /** Customer or supplier name. */
  party: string | null
}

/**
 * What a review outcome found, as the worker stored it with the record
 * (receipt.review, migration 20261005193000). Older records carry none.
 */
export interface MigrationIssueReview {
  kind: 'registration' | 'payment'
  /** Registration: 'ambiguous' or 'amountMismatch'. */
  outcome?: string | null
  /** Payment: the reconciliation's review reason. */
  reason?: string | null
  /** Registration amountMismatch: the voucher's AR/AP amount and the invoice's SEK total. */
  bookedSek?: number | null
  expectedSek?: number | null
}

/** One record that needs attention, with what the review needs to explain it. */
export interface ProviderMigrationIssue {
  invoiceNumber?: string; invoiceDate?: string; amount?: number; currency?: string;
  partyName?: string; targetId?: string | null; errorPhase?: string | null;
  differences?: MigrationFieldDifference[]; comparisonUnavailable?: boolean; targetUpdatedAt?: string;
  id: string
  resource: MigrationResource
  source_id: string
  error_code: string
  error_phase: MigrationIssuePhase | null
  /** The record is in Accounted: only its voucher link or payment check stopped. */
  imported: boolean
  /**
   * The record's own row in Accounted when it is there (an invoice, a
   * supplier invoice, a customer or a supplier): what the review opens.
   */
  target_id: string | null
  /** The last retry ended with this same code: retrying again alone changes nothing. */
  repeated: boolean
  label: MigrationIssueLabel | null
  /** The booking voucher the provider named, for a voucher-link review. */
  voucher: { series: string | null; number: number } | null
  review: MigrationIssueReview | null
}

/** Whole-job facts for the review: what the user can do next. */
export interface ProviderMigrationReview {
  /** Records that need attention in the whole job. */
  total: number
  /** Every record has an outcome and no worker holds the job: it can be accepted. */
  acceptable: boolean
  /**
   * The last retry changed nothing: every record that needs attention failed
   * again with the same code, and none of them failed for a passing reason.
   * A further retry would loop, so the wizard offers acceptance instead.
   */
  unchanged: boolean
  /** Fewer records are listed than need attention. */
  truncated: boolean
  /**
   * Invoices declined as outside the imported fiscal years before more years
   * were imported (outside_years_stale, every register): a retry judges them
   * again, so it is offered even when every listed record repeated.
   */
  staleOutsideYears: number
}

/** A finished job before the company's latest one that noted records: enough to offer its list. */
export interface EarlierMigrationReview {
  id: string
  provider: string
  created_at: string
  /** Records the job noted. */
  records: number
}

export interface MigrationFieldDifference {
  field: string
  source: string | number | boolean | null
  accounted: string | number | boolean | null
  line?: number
  currency?: string
}

export interface MigrationVatWarning {
  id: string
  resource: 'supplierInvoices' | 'salesInvoices'
  targetId: string
  invoiceNumber: string | null
  partyName: string
  invoiceDate: string
  total: number
  currency: string
  updatedAt: string
  canConfirm: boolean
}

export interface ProviderMigrationStatus {
  vatWarnings?: MigrationVatWarning[]
  skipped?: { id: string; resource: MigrationResource; source_id: string; reason: string;
    invoiceNumber?: string; partyName?: string; invoiceDate?: string; amount?: number; currency?: string; targetId?: string | null }[]
  paymentsAwaitingDueDate?: PendingImportPayables
  job: ProviderMigrationJob
  counts: MigrationResourceCounts[]
  changes?: {id:string;resource:MigrationResource;source_id:string;targetId:string;label:string;kind:'new'|'changed';differences?:MigrationFieldDifference[];comparisonUnavailable?:boolean}[]
  issues: ProviderMigrationIssue[]
  review: ProviderMigrationReview
  /** Only on the read that names no job (the import page opening), newest first. */
  earlier?: EarlierMigrationReview[]
}

export function migrationProgress(status: ProviderMigrationStatus): number {
  if (status.job.state === 'completed') return 100
  const total = status.counts.reduce((n, row) => n + row.total, 0)
  const done = status.counts.reduce((n, row) => n + row.completed + row.skipped + (row.unchanged ?? 0), 0)
  // Discovery has an unknown denominator. Persisted counts, never elapsed time,
  // determine the rest; final checks cannot appear as a completed import.
  if (status.job.phase === 'discover' || total === 0) return 0
  return Math.min(99, Math.floor(done / total * 100))
}

/**
 * A finished job's records that are not in Accounted and were not skipped.
 * needs_attention alone counts too many: a record that was imported and only
 * lacks its verifikat link is flagged as well, and it did not fail.
 */
export function migrationRecordsNotImported(
  count: Pick<MigrationResourceCounts, 'total' | 'imported' | 'skipped'>,
): number {
  return Math.max(0, count.total - count.imported - count.skipped)
}

/**
 * A job's noted records, split: `missing` never came in, `noted` are in
 * Accounted and only worth a look. A finished job's counts cover all of its
 * records. One that stopped part-way cannot tell a missing record from one it
 * has not reached yet, so there the listed records answer.
 */
export function migrationNotedCounts(
  status: Pick<ProviderMigrationStatus, 'job' | 'counts' | 'issues' | 'review'>,
): { missing: number; noted: number } {
  const missing = status.job.phase === 'completed'
    ? status.counts.reduce((n, row) => n + migrationRecordsNotImported(row), 0)
    : status.issues.filter(issue => !issue.imported).length
  return { missing, noted: Math.max(0, status.review.total - missing) }
}

export function migrationRetrySeconds(failures: number): number {
  return Math.min(900, 15 * 2 ** Math.min(Math.max(0, failures - 1), 6))
}

/** Group internal failure codes into actionable, translated messages. */
export function migrationIssueKind(code: string | null): 'connection' | 'access' | 'refused' | 'configuration' | 'missing' | 'registration' | 'payment' | 'overdue' | 'source_changed' | 'review' | 'lines' | 'size' | 'exists' | 'slow' | 'retry' {
  if (code === 'MIGRATION_SOURCE_CHANGED') return 'source_changed'
  if (code === 'MIGRATION_REGISTRATION_REVIEW') return 'registration'
  if (code === 'MIGRATION_UNPAID_OVERDUE') return 'overdue'
  if (code === 'MIGRATION_PAYMENT_REVIEW') return 'payment'
  if (code === '23502' || code === 'MIGRATION_INVOICE_NUMBER_REQUIRED') return 'missing'
  if (code === 'PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED') return 'configuration'

  if (code === 'PROVIDER_AUTH_EXPIRED') return 'connection'
  // The provider refused part of the data on a connection that still works:
  // an invoice's detail or verifikat the token may not read stops the job
  // (crm#1081), as did a refused register before the worker learned to skip
  // one (migration 20261005193815). A retry gets the same answer; the
  // remedy is a connection with the missing permission.
  if (code === 'PROVIDER_RESOURCE_FORBIDDEN') return 'refused'
  // The provider did not answer in time. The worker tries a timeout again by
  // itself like any other failure, so the job shows this code only once five
  // claims in a row failed and it stopped: the sentence names the slow
  // provider and the button that resumes the job (#3137).
  if (code === 'PROVIDER_TIMEOUT') return 'slow'
  // A record with the same number already exists and differs. Resuming
  // repeats the same outcome, so never suggest a retry (23505 = unique_violation).
  if (code === 'MIGRATION_INVOICE_NUMBER_TAKEN' || code === '23505') return 'exists'
  if (code?.includes('LICENSE') || code?.includes('MODULE') || code === 'BOKIO_PLAN_NO_API' || code === 'MIGRATION_WRITE_FORBIDDEN') return 'access'
  if (code?.includes('AMBIGUOUS') || code?.includes('REVIEW') || code?.includes('CHANGED')) return 'review'
  if (code?.includes('ROWS') || code?.includes('LINES')) return 'lines'
  if (code?.includes('TOO_LARGE')) return 'size'
  return 'retry'
}

/**
 * Record-level codes a plain retry can clear on its own: a provider detail
 * fetch that ran out of attempts, or a write that lost to a concurrent one
 * (serialization failure, deadlock, lock or statement timeout). Every other
 * code is a verdict on the record's data, and the same data gets the same
 * verdict on every retry.
 */
const TRANSIENT_ISSUE_CODES = new Set([
  'MIGRATION_DETAIL_RETRY', 'MIGRATION_RETRY', 'MIGRATION_LINK_RESULT_MISSING',
  '40001', '40P01', '55P03', '57014',
])

export function isTransientIssueCode(code: string | null | undefined): boolean {
  return !!code && TRANSIENT_ISSUE_CODES.has(code)
}

/** The page of each register's records in Accounted. */
const ISSUE_PAGES: Record<MigrationResource, string> = {
  customers: '/customers',
  suppliers: '/suppliers',
  salesInvoices: '/invoices',
  supplierInvoices: '/supplier-invoices',
}

/**
 * Where a record that needs attention opens in Accounted, or null for one
 * that never reached it. The invoice's own page is where a payment is linked
 * to its verifikat or marked by hand; the review only names what stopped.
 */
export function migrationIssueHref(issue: Pick<ProviderMigrationIssue, 'resource' | 'target_id'>): string | null {
  return issue.target_id ? `${ISSUE_PAGES[issue.resource]}/${encodeURIComponent(issue.target_id)}` : null
}

/**
 * Why a record was noted, in the terms the list explains it in. The `noted_`
 * ones are for a record that came in: nothing is missing, the import only
 * left its verifikat or payment for a person to look at.
 */
export type MigrationIssueReason =
  | 'noted_amount'
  | 'noted_voucher'
  | 'noted_shared'
  | 'noted_several'
  | 'noted_payment'
  | 'noted_retry'
  | 'noted_check'
  | 'number_taken'
  | 'number_missing'
  | 'missing_value'
  | 'invalid_value'
  | 'ambiguous_match'
  | 'party_ambiguous'
  | 'party_changed'
  | 'source_id_missing'
  | 'changed'
  | 'rows_mismatch'
  | 'currency_total_missing'
  | 'lines_missing'
  | 'too_large'
  | 'temporary'
  | 'connection'
  | 'unknown'

/**
 * Map a record's stored code (and the review detail stored with it) to the
 * reason the wizard explains. Codes are what the worker and its RPCs write
 * into migration_job_chunks.error_code: a named MIGRATION_ code, a named
 * provider code, or a bare SQLSTATE when Postgres refused the row.
 */
export function migrationIssueReason(issue: Pick<ProviderMigrationIssue, 'error_code' | 'review' | 'imported'>): MigrationIssueReason {
  const code = issue.error_code
  if (issue.imported) return importedIssueReason(code, issue.review)
  if (isTransientIssueCode(code)) return 'temporary'
  switch (code) {
    case 'MIGRATION_INVOICE_NUMBER_TAKEN':
    case '23505':
      return 'number_taken'
    // No longer raised: a supplier invoice without a number is stored with a
    // NULL number (20261005225009). Kept for records that still carry it.
    case 'MIGRATION_SUPPLIER_INVOICE_NUMBER_MISSING':
      return 'number_missing'
    // A NOT NULL column the source left empty (until 2026-10 the most common
    // one: a supplier invoice without a number) and other refused values.
    case '23502':
      return 'missing_value'
    case '23514':
    case '22001':
    case '22003':
    case '22007':
    case '22008':
    case '22P02':
      return 'invalid_value'
    case 'MIGRATION_INVOICE_AMBIGUOUS':
      return 'ambiguous_match'
    case 'MIGRATION_PARTY_AMBIGUOUS':
      return 'party_ambiguous'
    case 'MIGRATION_PARTY_CHANGED':
      return 'party_changed'
    case 'MIGRATION_PARTY_ID_MISSING':
    case 'MIGRATION_SOURCE_ID_MISSING':
      return 'source_id_missing'
    case 'MIGRATION_INVOICE_CHANGED':
    case 'MIGRATION_SOURCE_ID_CHANGED':
      return 'changed'
    case 'MIGRATION_ROWS_MISMATCH':
      return 'rows_mismatch'
    // A foreign invoice the provider stated no total for in its own currency.
    case 'MIGRATION_CURRENCY_TOTAL_MISSING':
      return 'currency_total_missing'
    case 'MIGRATION_SOURCE_LINES_MISSING':
      return 'lines_missing'
    case 'MIGRATION_INVOICE_TOO_LARGE':
      return 'too_large'
    case 'PROVIDER_AUTH_EXPIRED':
      return 'connection'
  }
  return 'unknown'
}

/**
 * An invoice that came in, whose verifikat or payment the import left alone.
 * "Another amount" is said only when both amounts are known, since the list
 * shows them. MIGRATION_REGISTRATION_AMBIGUOUS is another invoice on the
 * same verifikat; the outcome 'ambiguous' is either that or several verifikat
 * for one invoice, and the record does not say which. A bare SQLSTATE here comes from the link, not from the
 * invoice, so it is never explained as a fault in the record.
 */
function importedIssueReason(code: string, review: MigrationIssueReview | null): MigrationIssueReason {
  if (isTransientIssueCode(code)) return 'noted_retry'
  switch (code) {
    case 'MIGRATION_REGISTRATION_REVIEW':
      if (review?.outcome === 'ambiguous') return 'noted_several'
      return review?.outcome === 'amountMismatch' && typeof review.bookedSek === 'number' && typeof review.expectedSek === 'number'
        ? 'noted_amount' : 'noted_voucher'
    case 'MIGRATION_REGISTRATION_AMBIGUOUS':
      return 'noted_shared'
    case 'MIGRATION_VOUCHER_UNAVAILABLE':
      return 'noted_voucher'
    case 'MIGRATION_PAYMENT_REVIEW':
    case 'MIGRATION_PAYMENT_AMBIGUOUS':
    case 'MIGRATION_PAYMENT_REJECTED':
      return 'noted_payment'
  }
  return 'noted_check'
}

/**
 * Providers whose token carries its own read permissions, chosen when it is
 * created: a Bokio integration token. Elsewhere the permission belongs to
 * the user who connected, so the remedies differ.
 */
const TOKEN_PERMISSION_PROVIDERS = new Set(['bokio'])

/**
 * What to say when the user who connected a provider may not read something:
 * one sentence for every door (refused registers, a job stopped on a refusal,
 * the SIE preview, supplier-invoice files), with `{provider}` and `{what}`,
 * the refused thing in lower case. It names the two ways out (connect as a
 * user who has the right, for example the accounting firm, or grant it for a
 * while) because the customer reads "the integration has the permission" as
 * enough (crm#1014).
 */
export const USER_RIGHT_REFUSAL_MESSAGE_KEY = 'ext_arcim_refused_user_right'

/**
 * Translation key (extensions namespace) for what to do about a refused
 * register. A missing licence names the module: Fortnox requires Kundfaktura
 * or Order for customers and customer invoices, Bokföring for suppliers and
 * supplier invoices (Fortnox developer docs, Scopes). A missing permission
 * names the token or the user who connected depending on the provider; the
 * user's one takes the values from migrationRefusalMessageValues.
 */
export function migrationRefusalMessageKey(resource: MigrationResource, reason: ProviderRefusalReason, provider?: string | null): string {
  if (reason === 'permission') {
    return TOKEN_PERMISSION_PROVIDERS.has(provider ?? '') ? 'ext_arcim_job_refused_token' : USER_RIGHT_REFUSAL_MESSAGE_KEY
  }
  return resource === 'customers' || resource === 'salesInvoices'
    ? 'ext_arcim_job_refused_license_sales'
    : 'ext_arcim_job_refused_license_purchase'
}

/**
 * A subscription that shuts the provider's API out stops the whole job: every
 * register answers the same. Under the 'access' kind both read "check the
 * provider's API subscription and your permission to import", which named
 * neither the module nor the licence, while the registry sentences the
 * retired /migrate steps answered with did (crm#1081). Each says what to
 * activate at the provider.
 */
const SUBSCRIPTION_STOP_MESSAGE_KEYS: Readonly<Record<string, string>> = {
  PROVIDER_API_MODULE_INACTIVE: 'ext_arcim_job_error_api_module',
  PROVIDER_LICENSE_MISSING: 'ext_arcim_job_error_api_license',
  BOKIO_PLAN_NO_API: 'ext_arcim_job_error_bokio_plan',
}

/**
 * Translation key (extensions namespace) for the code a job stopped on
 * (job.error_code), with `{provider}`. A refusal on a working connection
 * names the token or the user who connected, as migrationRefusalMessageKey;
 * the user's one also takes `{what}`, which the stopped job cannot name.
 */
export function migrationJobErrorMessageKey(job: Pick<ProviderMigrationJob, 'error_code'> & { provider?: string | null }): string {
  const own = job.error_code ? SUBSCRIPTION_STOP_MESSAGE_KEYS[job.error_code] : undefined
  if (own) return own
  const kind = migrationIssueKind(job.error_code)
  if (kind !== 'refused') return `ext_arcim_job_error_${kind}`
  return TOKEN_PERMISSION_PROVIDERS.has(job.provider ?? '') ? 'ext_arcim_job_error_refused_token' : USER_RIGHT_REFUSAL_MESSAGE_KEY
}

/**
 * The job's refused registers, grouped by remedy in register order, so
 * customers and customer invoices refused for the same missing licence read
 * as one line. Empty for a job with none, and for one stored before
 * refused_resources existed.
 */
export function migrationRefusals(job: Pick<ProviderMigrationJob, 'refused_resources'> & { provider?: string | null }): { messageKey: string; resources: MigrationResource[] }[] {
  const groups = new Map<string, MigrationResource[]>()
  for (const resource of MIGRATION_RESOURCES) {
    const reason = job.refused_resources?.[resource]
    if (reason !== 'license' && reason !== 'permission') continue
    const key = migrationRefusalMessageKey(resource, reason, job.provider)
    groups.set(key, [...(groups.get(key) ?? []), resource])
  }
  return [...groups].map(([messageKey, resources]) => ({ messageKey, resources }))
}

/**
 * The registers a job asked for that came back without a single record and
 * were not refused (crm#1516). provider_migration_counts groups the records
 * the job saved, so such a register has no counts row, and the wizard showed
 * no line for it: an empty register read the same as one never asked for.
 * A refused register is left out: its refusal names it with the remedy.
 */
export function emptyMigrationRegisters(
  job: Pick<ProviderMigrationJob, 'resources' | 'refused_resources'>,
  counts: readonly Pick<MigrationResourceCounts, 'resource'>[],
): MigrationResource[] {
  const counted = new Set<string>(counts.map((row) => row.resource))
  return MIGRATION_RESOURCES.filter((resource) =>
    (job.resources ?? []).includes(resource) && !counted.has(resource) && !job.refused_resources?.[resource])
}

/**
 * The values a refusal group's message takes: `{provider}`, and `{what}`,
 * the refused registers by their labels in lower case ("leverantörer,
 * leverantörsfakturor").
 */
export function migrationRefusalMessageValues(resources: readonly MigrationResource[], provider: string,
  label: (resource: MigrationResource) => string): { provider: string; what: string } {
  return { provider, what: resources.map(resource => label(resource).toLowerCase()).join(', ') }
}
