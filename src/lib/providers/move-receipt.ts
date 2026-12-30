import type { SupabaseClient } from '@supabase/supabase-js'
import { isSieImportInPlace, whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { isSIEJobUnresolved, type SIEJobState } from '@/lib/import/sie-job-contract'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { MIGRATION_PROVIDERS } from './catalog'
import {
  DERIVED_PARTY_PREFIX,
  MIGRATION_RESOURCES,
  PROVIDER_SIE_FILE_PREFIX,
  type MigrationResource,
  type ProviderMigrationJob,
} from './migration-contract'
import type { ProviderName } from './types'

/**
 * The receipt of a move to Accounted, as Hem shows it: what came in from each
 * source, what did not, and what is left to do. Everything is read from the
 * records the move itself keeps:
 *
 *   - the years and their verifikat from sie_imports, the ones in place;
 *   - customers, suppliers and invoices from migration_source_records, one row
 *     per record at the source that is in Accounted. Never the jobs' own
 *     counts: a register fetched twice is two jobs over the same records;
 *   - what did not come in from the latest job that fetched each register,
 *     since a later fetch settles what an earlier one left, and never what is
 *     here by another way.
 */

/** How long after the latest move the receipt is offered. */
export const MOVE_RECEIPT_DAYS = 30

/** Where records came from: a system Accounted connects to, or an SIE file from any other program. */
export type MoveSourceId = ProviderName | 'sie'

export interface MoveReceiptSource {
  id: MoveSourceId
  /** Fiscal years whose books came from here. */
  years: number
  vouchers: number
  records: Partial<Record<MigrationResource, number>>
}

/**
 * Why the worker left a record out on purpose (migration_job_chunks.receipt.reason).
 * Its creditNoteInOldShape is not one of them: that document is in Accounted already.
 */
export type MoveSkipReason = 'inactive' | 'outsideFiscalYears' | 'cancelled' | 'zeroTotal'

/** One thing that did not come in. */
export type MoveReceiptGap =
  | { kind: 'years'; years: { start: string; end: string }[] }
  | { kind: 'missing'; resource: MigrationResource; count: number }
  | { kind: 'refused'; provider: ProviderName; resource: MigrationResource }
  | { kind: 'skipped'; resource: MigrationResource; reason: MoveSkipReason; count: number }
  | { kind: 'paid_supplier_invoices' }
  | { kind: 'not_in_move'; resources: MigrationResource[] }

/** What still waits for a person: a move that stopped part-way, or records it noted. */
export type MoveReceiptTask =
  | { kind: 'stopped'; provider: ProviderName }
  | { kind: 'review'; count: number }

export interface MoveReceipt {
  /** The latest move it tells of (ISO). Closing the receipt stores this, never the browser's clock. */
  movedAt: string
  /** In the order the providers are offered, an SIE file last. Never empty. */
  sources: MoveReceiptSource[]
  notIn: MoveReceiptGap[]
  /** One register job at a time is open per company (migration_jobs_one_active_company), so one task at most. */
  left: MoveReceiptTask | null
  /** The import page's part that holds the rest: the register moves, or the SIE history for a move by file alone. */
  href: '/import?mode=migration' | '/import?history=sie'
}

type JobRow = Pick<ProviderMigrationJob, 'id' | 'account_key' | 'resources' | 'phase' | 'state' | 'fiscal_year_scope' | 'refused_resources' | 'created_at'> & {
  provider: ProviderName
}

interface ImportRow {
  id: string
  filename: string | null
  status: string
  job_state: SIEJobState | null
  job_kind: string | null
  base_import_id: string | null
  fiscal_year_start: string | null
  fiscal_year_end: string | null
  transactions_count: number | null
  next_attempt_at: string | null
  created_at: string
  program: string | null
}

/** What the worker may skip in each register (migration-job-worker.ts). */
const SKIP_REASONS: Record<MigrationResource, readonly MoveSkipReason[]> = {
  customers: ['inactive'],
  suppliers: ['inactive'],
  salesInvoices: ['outsideFiscalYears'],
  supplierInvoices: ['outsideFiscalYears', 'cancelled', 'zeroTotal'],
}

/**
 * The source of one imported year. The file's #PROGRAM names the system that
 * wrote it. A file the wizard fetched can carry another name: WINT has no SIE
 * export, so Accounted writes the file from WINT's verifikat and signs it
 * itself (wint/sie-builder.ts), and a system may sign with a product name. Such a
 * file belongs to the one provider the registers came from.
 */
function sourceOf(row: Pick<ImportRow, 'filename' | 'program'>, registerProviders: readonly ProviderName[]): MoveSourceId {
  const program = (row.program ?? '').toLowerCase()
  const named = MIGRATION_PROVIDERS.find((provider) => program.startsWith(provider.name.toLowerCase()))
  if (named) return named.id
  if (!row.filename?.startsWith(PROVIDER_SIE_FILE_PREFIX)) return 'sie'
  if (program === 'accounted') return 'wint'
  return registerProviders.length === 1 ? registerProviders[0] : 'sie'
}

/** Whether the job fetched the register to its end: the provider handed it out, and the job did not stop part-way. */
const fetched = (job: Pick<JobRow, 'resources' | 'phase' | 'refused_resources'>, resource: MigrationResource): boolean =>
  job.resources.includes(resource) && job.phase === 'completed' && !job.refused_resources?.[resource]

/**
 * Whether Fortnox's paid supplier invoices are still only at the source: no
 * job brought them, since Fortnox is listed unpaid only unless a job asks for
 * the paid ones too (MigrationJobScope). Takes the company's jobs, of any
 * provider.
 */
export function paidSupplierInvoicesLeft(
  jobs: readonly (Pick<JobRow, 'provider' | 'resources' | 'phase' | 'refused_resources' | 'fiscal_year_scope'>)[],
): boolean {
  return !jobs.some((job) => job.provider === 'fortnox' && fetched(job, 'supplierInvoices') && job.fiscal_year_scope?.allSupplierInvoices)
}

/**
 * The latest job for each register of each provider, from the company's jobs
 * newest first. A job the provider refused the register says nothing about it
 * when an earlier one fetched it.
 */
function latestJobPerRegister(jobs: readonly JobRow[]): { job: JobRow; resource: MigrationResource }[] {
  const seen = new Set<string>()
  const latest: { job: JobRow; resource: MigrationResource }[] = []
  for (const job of jobs) {
    for (const resource of MIGRATION_RESOURCES) {
      const key = `${job.provider}:${resource}`
      if (!job.resources.includes(resource) || seen.has(key)) continue
      if (job.refused_resources?.[resource] && jobs.some((other) => other.provider === job.provider && fetched(other, resource))) continue
      seen.add(key)
      latest.push({ job, resource })
    }
  }
  return latest
}

/**
 * Whether an import is still being worked on. A paused one is tried again by
 * itself until record_sie_job_failure gives up, which it writes as 'infinity'.
 */
function isUnderWay(row: ImportRow): boolean {
  if (row.job_state === null || !isSIEJobUnresolved(row.job_state)) return false
  return row.job_state !== 'paused' || row.next_attempt_at !== 'infinity'
}

/** The fiscal years an import was made for that no import in place covers. */
function yearsNotIn(imports: readonly ImportRow[], inPlace: readonly ImportRow[]): { start: string; end: string }[] {
  const covered = new Set(inPlace.map((row) => row.fiscal_year_start))
  const missing = new Map<string, string>()
  for (const row of imports) {
    if (row.base_import_id !== null || !row.fiscal_year_start || !row.fiscal_year_end) continue
    // A paused undo keeps the status 'completed': its year came in.
    const stopped = row.status !== 'completed'
      && (row.job_state === null ? row.status === 'failed' : row.job_state === 'failed' || row.job_state === 'paused')
    if (stopped && !covered.has(row.fiscal_year_start)) missing.set(row.fiscal_year_start, row.fiscal_year_end)
  }
  return [...missing].sort(([a], [b]) => (a < b ? -1 : 1)).map(([start, end]) => ({ start, end }))
}

function rowsOf<T>(result: { data: unknown; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message)
  return result.data as T
}

/** A read's exact count. A missing one is a failure, never zero: the receipt states these numbers. */
function countOf(result: { count: number | null; error: { message: string } | null }): number {
  if (result.error || result.count === null) throw new Error(result.error?.message ?? 'count missing')
  return result.count
}

/**
 * The company's move receipt, or null when there is none to show: nothing
 * moved in the last MOVE_RECEIPT_DAYS days and no move is open, something is
 * still being brought in, or the person closed it for the latest move
 * (`readClosedAt`, asked only when there is one). A company that moved long
 * ago costs the first two reads and nothing else. Throws when a read fails:
 * a receipt with a part missing would say that something did not come in.
 */
export async function readMoveReceipt(
  supabase: SupabaseClient,
  companyId: string,
  now: Date,
  readClosedAt: () => Promise<string | null>,
): Promise<MoveReceipt | null> {
  const [jobs, latestRes] = await Promise.all([
    fetchAllRows<JobRow>(({ from, to }) =>
      supabase
        .from('migration_jobs')
        .select('id, provider, account_key, resources, phase, state, fiscal_year_scope, refused_resources, created_at')
        .eq('company_id', companyId)
        .order('created_at', { ascending: false })
        .order('id')
        .range(from, to)),
    // Not the ones that add to a year already in (base_import_id): Fortnox's nightly top-up is no new move.
    whereMigrationImportInPlace(supabase.from('sie_imports').select('created_at').eq('company_id', companyId))
      .is('base_import_id', null)
      .order('created_at', { ascending: false })
      .limit(1),
  ])
  const movedAt = Math.max(0, ...[...rowsOf<{ created_at: string }[]>(latestRes), ...jobs].map((row) => Date.parse(row.created_at)))
  const open = jobs.find((job) => job.state !== 'completed') ?? null
  if (open && open.state !== 'needs_attention') return null
  if (!open && now.getTime() - movedAt > MOVE_RECEIPT_DAYS * 24 * 60 * 60 * 1000) return null
  const closedAt = await readClosedAt()
  if (closedAt && Date.parse(closedAt) >= movedAt) return null

  const imports = await fetchAllRows<ImportRow>(({ from, to }) =>
    supabase
      .from('sie_imports')
      .select('id, filename, status, job_state, job_kind, base_import_id, fiscal_year_start, fiscal_year_end, transactions_count, next_attempt_at, created_at, program:migration_documentation->>sourceSystem')
      .eq('company_id', companyId)
      .eq('job_kind', 'import')
      .eq('mailed_file', false)
      .order('created_at')
      .order('id')
      .range(from, to))
  if (imports.some((row) => row.base_import_id === null && isUnderWay(row))) return null
  const inPlace = imports.filter(isSieImportInPlace)

  // A job that stopped part-way has not settled its registers: it is what is left to do, not what did not come in.
  const latest = latestJobPerRegister(jobs)
  const settled = latest.filter(({ job, resource }) => fetched(job, resource))
  const registerProviders = [...new Set(jobs.map((job) => job.provider))]
  const [records, left, reviewCount] = await Promise.all([
    // Every register, also one no job fetched: an invoice brings its customer or supplier with it. Beside a
    // fetched register such a party is the same customer a second time, when the provider gives it no id.
    Promise.all(registerProviders.flatMap((provider) => MIGRATION_RESOURCES.map(async (resource) => {
      const rows = supabase
        .from('migration_source_records')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('provider', provider)
        .eq('resource', resource)
      const own = settled.some(({ job, resource: of }) => job.provider === provider && of === resource)
      return { provider, resource, count: countOf(await (own ? rows.not('source_id', 'like', `${DERIVED_PARTY_PREFIX}%`) : rows)) }
    }))),
    Promise.all(settled.map(async ({ job, resource }) => ({ resource, ...await countLeftOut(supabase, companyId, job, resource, jobs) }))),
    open?.phase === 'completed'
      ? supabase
          .from('migration_job_chunks')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', companyId)
          .eq('job_id', open.id)
          .eq('state', 'needs_attention')
          .then(countOf)
      : 0,
  ])

  const sources = [...MIGRATION_PROVIDERS.map((provider) => provider.id), 'sie' as const].flatMap((id): MoveReceiptSource[] => {
    const books = inPlace.filter((row) => sourceOf(row, registerProviders) === id)
    const registers = records.filter((row) => row.provider === id && row.count > 0)
    if (books.length === 0 && registers.length === 0) return []
    return [{
      id,
      // A file that adds to a year already in brings verifikat, not a year.
      years: new Set(books.flatMap((row) => (row.base_import_id === null ? row.fiscal_year_start ?? [] : []))).size,
      vouchers: books.reduce((sum, row) => sum + (row.transactions_count ?? 0), 0),
      records: Object.fromEntries(registers.map((row) => [row.resource, row.count])),
    }]
  })
  if (sources.length === 0) return null

  const years = yearsNotIn(imports, inPlace)
  const notInMove = MIGRATION_RESOURCES.filter((resource) =>
    !latest.some((row) => row.resource === resource) && !records.some((row) => row.resource === resource && row.count > 0))
  const notIn: MoveReceiptGap[] = [
    ...(years.length > 0 ? [{ kind: 'years' as const, years }] : []),
    ...left.flatMap(({ resource, missing }) => (missing > 0 ? [{ kind: 'missing' as const, resource, count: missing }] : [])),
    ...latest.flatMap(({ job, resource }) => (job.refused_resources?.[resource] ? [{ kind: 'refused' as const, provider: job.provider, resource }] : [])),
    ...left.flatMap(({ resource, skipped }) =>
      skipped.filter((gap) => gap.count > 0).map((gap) => ({ kind: 'skipped' as const, resource, ...gap }))),
    ...(settled.some(({ job, resource }) => job.provider === 'fortnox' && resource === 'supplierInvoices')
      && paidSupplierInvoicesLeft(jobs)
      ? [{ kind: 'paid_supplier_invoices' as const }]
      : []),
    ...(notInMove.length > 0 ? [{ kind: 'not_in_move' as const, resources: notInMove }] : []),
  ]

  return {
    movedAt: new Date(movedAt).toISOString(),
    sources,
    notIn,
    left: open && open.phase !== 'completed'
      ? { kind: 'stopped', provider: open.provider }
      : reviewCount > 0 ? { kind: 'review', count: reviewCount } : null,
    href: jobs.length > 0 ? '/import?mode=migration' : '/import?history=sie',
  }
}

/**
 * How many of a register's records its latest job could not bring in, and how
 * many it left out on purpose, by reason. Never one that is in Accounted by
 * another way: an earlier job may have brought it, and an invoice brings its
 * customer or supplier, also one the register calls inactive. Where neither can
 * be, a count is enough: one job can leave out tens of thousands of invoices.
 */
async function countLeftOut(
  supabase: SupabaseClient,
  companyId: string,
  job: JobRow,
  resource: MigrationResource,
  jobs: readonly JobRow[],
): Promise<{ missing: number; skipped: { reason: MoveSkipReason; count: number }[] }> {
  const mayBeHere = resource === 'customers' || resource === 'suppliers'
    || jobs.some((other) => other.id !== job.id && other.provider === job.provider && other.resources.includes(resource))
  if (!mayBeHere) {
    const chunks = () => supabase
      .from('migration_job_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .eq('job_id', job.id)
      .eq('resource', resource)
    const [missing, skipped] = await Promise.all([
      chunks().eq('state', 'needs_attention').is('target_id', null).then(countOf),
      Promise.all(SKIP_REASONS[resource].map(async (reason) => ({
        reason,
        count: countOf(await chunks().eq('state', 'skipped').eq('receipt->>reason', reason)),
      }))),
    ])
    return { missing, skipped }
  }

  const left = await fetchAllRows<{ source_id: string; state: string; reason: string | null }>(({ from, to }) =>
    supabase
      .from('migration_job_chunks')
      .select('source_id, state, reason:receipt->>reason')
      .eq('company_id', companyId)
      .eq('job_id', job.id)
      .eq('resource', resource)
      .in('state', ['needs_attention', 'skipped'])
      .is('target_id', null)
      .order('source_id')
      .range(from, to))
  const here = new Set(left.length === 0 ? [] : (await fetchAllRows<{ source_id: string }>(({ from, to }) =>
    supabase
      .from('migration_source_records')
      .select('source_id')
      .eq('company_id', companyId)
      .eq('provider', job.provider)
      .eq('account_key', job.account_key)
      .eq('resource', resource)
      .order('source_id')
      .range(from, to))).map((row) => row.source_id))
  const notHere = left.filter((row) => !here.has(row.source_id))
  return {
    missing: notHere.filter((row) => row.state === 'needs_attention').length,
    skipped: SKIP_REASONS[resource].map((reason) => ({
      reason,
      count: notHere.filter((row) => row.state === 'skipped' && row.reason === reason).length,
    })),
  }
}
