import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { dbError } from '@/lib/errors/db-error'
import { toError } from '@/lib/errors/to-error'
import { ExecutionBudgetExceeded, queryInExecutionBudget, withExecutionDeadline } from '@/lib/http/execution-budget'
import { resolveConsent, type ResolvedConsent } from '@/lib/providers/resolve-consent'
import { isProviderRefusal, ProviderCallError } from '@/lib/providers/with-provider-call'
import { FortnoxApiError } from '@/lib/providers/fortnox/client'
import { fortnoxCompletionBlock, type CompletionBlockReason } from '@/lib/providers/fortnox/completion-failure'
import { readProviderRefusal } from '@/lib/providers/read-refusal'
import { fetchInvoiceCompletionDetail, fetchInvoiceCompletionPage, type InvoiceCompletionSource } from '@/lib/providers/provider-data-fetcher'
import type { ProviderName } from '@/lib/providers/types'
import { completeInvoiceRows } from '@/lib/invoices/complete-invoice-rows'
import { equalOre } from '@/lib/money'
import { COMPLETE_INVOICE_LINES_SOURCE, planInvoiceLineCompletion, type CandidateRow } from './complete-invoice-lines'
import { nameVoucherRows } from './voucher-row-names'

const log = createLogger('invoice-completion-worker')
const COMPANY_BUDGET_MS = 120_000
/** How long a provider refusal waits before the next try (B11). */
export const REFUSED_RETRY_SECONDS = 86_400
const WRITE_RESERVE_MS = 15_000
/**
 * What one query may take before the run stops waiting for it. Longer than
 * the database's own statement timeout (8 s), so that a statement too slow
 * for it comes back as the database's error, its code kept, and fails what
 * it was for (queryInExecutionBudget). This only bounds a request that gets
 * no answer at all. At 8 s it ran out first, every time, and a statement
 * that can never finish read as the run's time running out.
 */
const QUERY_BUDGET_MS = 10_000

export interface InvoiceCompletionWork {
  company_id: string
  consent_id: string
  provider: ProviderName
  account_key: string
  scan_id: string
  part: 'invoices' | 'creditNotes'
  next_page: number | null
  worker_id: string
}
interface Candidate extends CandidateRow {
  ambiguous: boolean
  source_ref: InvoiceCompletionSource | null
}
interface Receipt {
  status: string
  headerUpdated?: boolean
  eventId?: string | null
  /** The invoice's last allowed try: it is parked for good, its status the reason (20261028042247). */
  gaveUp?: boolean
}

export function emptyCompletionSummary() {
  return {
    companies: 0, completed: 0, alreadyCompleted: 0, headersUpdated: 0, historyAppended: 0,
    unmatched: 0, ambiguous: 0, providerEmpty: 0, totalMismatch: 0, rowsMismatch: 0, failed: 0,
    deferred: 0, uncertain: 0, companiesFailed: 0, companiesBlocked: 0, pages: 0, gaveUp: 0,
    budgetReachedAt: null as string | null,
    /**
     * The code of the error that stopped company discovery (enqueue), e.g.
     * 57014 for the database's statement timeout. The run still worked the
     * companies already due, and is recorded as failed.
     */
    discoveryFailed: null as string | null,
    // Counts describe this invocation. Delayed retries and undiscovered work
    // are not a measured backlog, so never infer backlog completion from them.
    scope: 'attempted_invoices' as const, backlogComplete: null,
  }
}
export type InvoiceCompletionSummary = ReturnType<typeof emptyCompletionSummary>

function addReceipt(result: InvoiceCompletionSummary, receipt: Receipt) {
  const key = { written: 'completed', already_filled: 'alreadyCompleted', unmatched: 'unmatched',
    ambiguous: 'ambiguous', provider_empty: 'providerEmpty', total_mismatch: 'totalMismatch',
    rows_mismatch: 'rowsMismatch', failed: 'failed' }[receipt.status] as
    'completed' | 'alreadyCompleted' | 'unmatched' | 'ambiguous' | 'providerEmpty' | 'totalMismatch' | 'rowsMismatch' | 'failed' | undefined
  if (key) result[key]++
  if (receipt.gaveUp) result.gaveUp++
  if (receipt.status === 'written') {
    if (receipt.headerUpdated) result.headersUpdated++
    if (receipt.eventId) result.historyAppended++
  }
}

/**
 * How the provider refused this company's connection, or null when it did not.
 * 'aged' is a bare 401 on a data call, the token ageing mid-run: the next run
 * refreshes it. 'refused' answers the same until the customer acts (a closed
 * register under any status, a dead grant, a missing licence): that is the
 * customer's next step, not our fault.
 */
function providerRefusal(error: unknown): 'aged' | 'refused' | null {
  if (!isProviderRefusal(error)) return null
  return (error as { statusCode?: unknown }).statusCode === 401 ? 'aged' : 'refused'
}

/**
 * One delay rule for every provider. A refusal waits a day, anything else an
 * hour, and longer when the provider's Retry-After asks for it. A Visma and a
 * Bokio 403 were asked, and logged, every run for weeks (B11), and an opaque
 * Fortnox 403 every hour on a Fortnox-only hour floor (#51).
 */
function completionRetrySeconds(error: unknown, refusal: ReturnType<typeof providerRefusal>): number {
  const floor = refusal === 'refused' ? REFUSED_RETRY_SECONDS : 3600
  const retryAfter = error instanceof ProviderCallError ? error.retryAfterSeconds
    : error instanceof FortnoxApiError && error.retryAfterMs !== undefined ? error.retryAfterMs / 1000 : undefined
  return retryAfter !== undefined && Number.isFinite(retryAfter) ? Math.max(floor, Math.min(2_147_483_647, Math.ceil(retryAfter))) : floor
}

/** What failed, for the run's summary: the error's code (a SQLSTATE such as 57014), or its name. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code) return code
  return error instanceof Error ? error.name : 'UNKNOWN'
}

async function stage<T>(name: string, deadline: number, fields: Record<string, unknown>, operation: () => Promise<T>): Promise<T> {
  const start = Date.now()
  log.info('invoice completion stage started', { stage: name, ...fields, remainingMs: deadline - start })
  try { return await withExecutionDeadline(deadline, name, operation) }
  finally { log.info('invoice completion stage finished', { stage: name, ...fields, durationMs: Date.now() - start }) }
}

async function rpc<T>(supabase: SupabaseClient, name: string, args: Record<string, unknown>, deadline: number): Promise<T> {
  return withExecutionDeadline(Math.min(deadline, Date.now() + QUERY_BUDGET_MS), name, async () => {
    const { data, error } = await queryInExecutionBudget(supabase.rpc(name, args))
    // The same message as before, with the database's code kept for the run's summary.
    if (error) throw dbError(error, name)
    return data as T
  })
}

/** Exported for integration tests with real provider transport and fake persistence. */
export async function completeInvoiceCompletionWork(
  supabase: SupabaseClient, work: InvoiceCompletionWork, deadline: number,
): Promise<InvoiceCompletionSummary> {
  const result = emptyCompletionSummary()
  result.companies = 1
  const providerDeadline = deadline - WRITE_RESERVE_MS
  const fields = { companyId: work.company_id, runId: work.worker_id }
  const args = { p_company_id: work.company_id, p_worker_id: work.worker_id }
  const confirmed = new Map<string, Receipt>()
  const uncertain = new Set<string>()
  // 0 kr invoices the provider holds no rows for (a cancelled invoice is
  // one): no row is missing, so their parking is no give-up.
  const nothingMissing = new Set<string>()
  let connection: ResolvedConsent | undefined
  let retrySeconds = 0
  let block: { reason: CompletionBlockReason; revision: string } | undefined
  let currentStage = 'candidate-selection'
  let pendingIds = new Set<string>()
  const connectionForWork = async () => {
    if (!connection) {
      currentStage = 'credential-resolution'
      connection = await stage(currentStage, providerDeadline, fields, () => resolveConsent(work.company_id, work.consent_id))
      const org = String(connection.consent.org_number ?? '').replace(/[^a-z0-9]/gi, '')
      const account = org || connection.providerCompanyId || work.consent_id
      if (connection.consent.provider !== work.provider || account !== work.account_key) throw new Error('MIGRATION_SOURCE_IDENTITY_CHANGED')
    }
    return connection
  }
  const record = async (row: Candidate, outcome: string) => {
    currentStage = 'persistence'
    let started = false
    try {
      const receipt = await stage(currentStage, deadline - 3000, { ...fields, invoiceId: row.id }, () => {
        started = true
        return rpc<Receipt>(supabase, 'finish_invoice_completion', { ...args, p_invoice_id: row.id, p_outcome: outcome }, deadline - 3000)
      })
      confirmed.set(row.id, receipt)
    } catch (error) { if (started) uncertain.add(row.id); throw error }
  }
  const candidates = async (mappedOnly: boolean) => {
    currentStage = 'candidate-selection'
    return stage(currentStage, providerDeadline, fields, () => rpc<Candidate[]>(supabase,
      'load_invoice_completion_candidates', { ...args, p_mapped_only: mappedOnly }, providerDeadline))
  }
  // The company's own names of the accounts asked, for the rows a provider
  // read off the invoice's voucher and sent no text for (nameVoucherRows).
  // Read under the run's budget like every query here. A chart that cannot be
  // read stops the company for a later run with this invoice still without
  // rows: its rows are written once, so never without their names.
  const accountNames = async (accounts: readonly string[]) => {
    currentStage = 'account-names'
    const { data, error } = await stage(currentStage, Math.min(providerDeadline, Date.now() + QUERY_BUDGET_MS), fields, () => queryInExecutionBudget(
      supabase.from('chart_of_accounts').select('account_number, account_name')
        .eq('company_id', work.company_id).in('account_number', [...accounts]),
    ))
    if (error) throw new Error(`chart_of_accounts: ${error.message}`)
    return new Map((data ?? []).map((account: { account_number: string; account_name: string }) => [account.account_number, account.account_name]))
  }
  const process = async (mappedOnly: boolean) => {
    for (;;) {
      const batch = await candidates(mappedOnly)
      pendingIds = new Set(batch.map(row => row.id))
      if (!batch.length) return
      for (const row of batch) {
        if (Date.now() >= providerDeadline) throw new ExecutionBudgetExceeded('invoice-detail')
        if (row.ambiguous) await record(row, 'ambiguous')
        else if (!row.source_ref) await record(row, 'unmatched')
        else {
          const resolved = await connectionForWork()
          currentStage = 'invoice-detail'
          let dto
          try {
            dto = await stage(currentStage, providerDeadline, { ...fields, invoiceId: row.id }, () =>
              fetchInvoiceCompletionDetail(work.provider, resolved.accessToken, resolved.providerCompanyId, row.source_ref!))
          } catch (error) {
            if (error instanceof ExecutionBudgetExceeded) throw error
            if (providerRefusal(error)) throw error
            if (work.provider === 'fortnox' && (error instanceof ProviderCallError ||
              (error instanceof FortnoxApiError && error.statusCode === 429))) throw error
            log.warn('invoice detail failed; retry scheduled', { ...fields, invoiceId: row.id, error: String(error) })
            await record(row, 'failed'); pendingIds.delete(row.id); continue
          }
          if (!dto || dto.id !== row.source_ref.id || dto.invoiceNumber !== row.invoice_number || dto.issueDate.slice(0, 10) !== row.invoice_date.slice(0, 10)) {
            await record(row, 'unmatched')
          } else {
            const prepared = planInvoiceLineCompletion(row, await nameVoucherRows(dto, accountNames), work.company_id)
            if ('reason' in prepared) {
              if (prepared.reason === 'noLinesAtProvider' && equalOre(row.total, 0)) nothingMissing.add(row.id)
              await record(row, { noLinesAtProvider: 'provider_empty', totalMismatch: 'total_mismatch', rowsMismatch: 'rows_mismatch' }[prepared.reason])
            } else {
              currentStage = 'persistence'
              let started = false
              try {
                const receipt = await stage(currentStage, Math.min(deadline - 3000, Date.now() + QUERY_BUDGET_MS), { ...fields, invoiceId: row.id }, () => {
                  started = true
                  return completeInvoiceRows(supabase, {
                    companyId: work.company_id, invoiceId: row.id, rows: prepared.plan.items,
                    header: prepared.plan.header, headerBefore: row, historyClient: supabase,
                    completionWorkerId: work.worker_id,
                    trail: { source: COMPLETE_INVOICE_LINES_SOURCE, provider: work.provider, consentId: work.consent_id,
                      correlationId: work.worker_id, actor: { type: 'cron', id: COMPLETE_INVOICE_LINES_SOURCE } },
                  })
                })
                confirmed.set(row.id, receipt)
              } catch (error) { if (started) uncertain.add(row.id); throw error }
            }
          }
        }
        pendingIds.delete(row.id)
      }
    }
  }
  try {
    // Stable source identities can avoid discovery entirely for newer imports.
    await process(true)
    const remaining = await candidates(false)
    if (remaining.length) {
      pendingIds = new Set(remaining.map(row => row.id))
      if (work.next_page !== null) {
        const resolved = await connectionForWork()
        while (work.next_page !== null) {
          currentStage = 'provider-listing'
          const page: Awaited<ReturnType<typeof fetchInvoiceCompletionPage>> = await stage(currentStage, providerDeadline, { ...fields, page: work.next_page, part: work.part }, () =>
            fetchInvoiceCompletionPage(work.provider, resolved.accessToken, resolved.providerCompanyId, work.part, work.next_page!))
          currentStage = 'discovery-checkpoint'
          await stage(currentStage, deadline - 3000, fields, () => rpc(supabase, 'save_invoice_completion_page', {
            ...args, p_scan_id: work.scan_id, p_part: work.part, p_page: work.next_page, p_records: page.sources,
            p_next_page: page.nextPage, p_next_part: page.nextPart,
          }, deadline - 3000))
          result.pages++
          work.next_page = page.nextPage; work.part = page.nextPart
        }
      }
      // No fallback match is acted on until ALL pages have established uniqueness.
      await process(false)
    }
  } catch (error) {
    if (error instanceof ExecutionBudgetExceeded) {
      result.budgetReachedAt = currentStage
      log.info('invoice completion yielded at deadline', { ...fields, stage: currentStage })
    } else {
      result.companiesFailed++
      const refusal = providerRefusal(error)
      retrySeconds = completionRetrySeconds(error, refusal)
      // Only Fortnox work can be blocked (block_invoice_completion_work takes
      // Fortnox consents only), and only on evidence: a code Fortnox
      // documents, or an opaque 403 on a token that still answers, which
      // refused the invoices and not the grant. That one was retried and
      // logged every hour, and the user was never told (#51); the block shows
      // the recovery card naming the missing permission.
      const revision = error instanceof ProviderCallError ? error.credentialRevision ?? connection?.credentialRevision : connection?.credentialRevision
      let reason: CompletionBlockReason | null = null
      if (work.provider === 'fortnox') {
        reason = fortnoxCompletionBlock(error)
        // The probe gets at most ten seconds. Out of time: no evidence this
        // run, and the refusal waits a day.
        if (!reason && revision && refusal === 'refused' && connection && await readProviderRefusal(error, work.provider, connection,
          Math.min(providerDeadline, Date.now() + 10_000)).catch(() => error) !== error) reason = 'PROVIDER_RESOURCE_FORBIDDEN'
      }
      if (reason && revision) block = { reason, revision }
      const logFields = { ...fields, provider: work.provider, stage: currentStage, error: String(error) }
      if (refusal !== null) log.warn('invoice completion company refused by the provider', { ...logFields, retrySeconds })
      else log.error('invoice completion company interrupted', logFields)
    }
  }
  // The provider deadline leaves room for receipt recovery and releasing the
  // lease. If the DB is unavailable, the lease expires and unknown writes replay.
  if (uncertain.size && Date.now() < deadline - 1000) {
    try {
      const { data, error } = await stage('receipt-reconciliation', deadline - 1000, fields, () => queryInExecutionBudget(
        supabase.from('invoice_completion_entries').select('invoice_id, receipt')
          .eq('company_id', work.company_id).eq('run_id', work.worker_id).in('invoice_id', [...uncertain]),
      ))
      if (error) throw error
      for (const row of data ?? []) { confirmed.set(row.invoice_id, row.receipt as Receipt); uncertain.delete(row.invoice_id) }
    } catch { log.warn('invoice completion receipts remain uncertain', { ...fields, count: uncertain.size }) }
  }
  result.deferred = [...pendingIds].filter(id => !confirmed.has(id) && !uncertain.has(id)).length
  result.uncertain = uncertain.size
  // The database parks those like any other invoice; here they are neither
  // counted nor reported as given up on.
  for (const id of nothingMissing) {
    const receipt = confirmed.get(id)
    if (receipt?.gaveUp) confirmed.set(id, { ...receipt, gaveUp: false })
  }
  for (const receipt of confirmed.values()) addReceipt(result, receipt)
  // An invoice's last allowed try: the database parked it for good
  // (20261028042247) and it stays without rows. That was only a number in the
  // run's info summary. One error per company and run, on the run that parks
  // them: a parked invoice is never a candidate again, so it is said once.
  const parked = [...confirmed].filter(([, receipt]) => receipt.gaveUp)
  if (parked.length) {
    const byReason: Record<string, number> = {}
    for (const [, receipt] of parked) byReason[receipt.status] = (byReason[receipt.status] ?? 0) + 1
    log.error('invoice lines given up on: the invoices stay without rows', {
      ...fields, provider: work.provider, count: parked.length, byReason, invoiceIds: parked.slice(0, 20).map(([id]) => id),
    })
  }
  try {
    if (block) {
      const blocked = await rpc<boolean>(supabase, 'block_invoice_completion_work', {
        ...args, p_consent_id: work.consent_id, p_credential_revision: block.revision, p_reason: block.reason,
      }, deadline)
      if (blocked) result.companiesBlocked++
      // A newer revision/attempt won. Release only our lease, without imposing
      // the obsolete failure's delay on renewed credentials.
      else await rpc(supabase, 'release_invoice_completion_work', { ...args, p_retry_seconds: 0 }, deadline)
    } else await rpc(supabase, 'release_invoice_completion_work', { ...args, p_retry_seconds: retrySeconds }, deadline)
  }
  catch { log.warn('invoice completion lease will expire', fields) }
  return result
}

export async function runInvoiceCompletion(supabase: SupabaseClient, deadline: number): Promise<InvoiceCompletionSummary> {
  const result = emptyCompletionSummary()
  const visited: string[] = []
  const claimUntil = deadline - WRITE_RESERVE_MS - 5000
  try {
    try {
      await stage('company-discovery', deadline, {}, () => rpc(supabase, 'enqueue_invoice_completion_work', {}, deadline))
    } catch (error) {
      // The run's own deadline is a deferral, as everywhere in the run.
      if (error instanceof ExecutionBudgetExceeded && Date.now() >= claimUntil) throw error
      // Anything else, the database's statement timeout among it, failed
      // discovery and not the run: the companies already queued and due are
      // still worked, and the run is recorded as failed (the cron route).
      // Read as out of time, it stopped every run here with nothing done.
      result.discoveryFailed = errorCode(error)
      log.error('invoice completion discovery failed; the companies already due are still worked', toError(error),
        { code: result.discoveryFailed })
    }
    while (Date.now() < claimUntil) {
      const workerId = crypto.randomUUID()
      const work = await stage('company-selection', deadline - 5000, {}, () => rpc<InvoiceCompletionWork | null>(supabase,
        'claim_invoice_completion_work', { p_worker_id: workerId, p_exclude: visited }, deadline - 5000))
      if (!work?.company_id) break
      visited.push(work.company_id)
      const companyDeadline = Math.min(deadline - 2000, Date.now() + COMPANY_BUDGET_MS)
      const completed = await completeInvoiceCompletionWork(supabase, work, companyDeadline)
      for (const key of Object.keys(completed) as (keyof InvoiceCompletionSummary)[]) {
        if (typeof completed[key] === 'number') (result[key] as number) += completed[key] as number
      }
      if (completed.budgetReachedAt) result.budgetReachedAt = completed.budgetReachedAt
    }
    if (Date.now() >= claimUntil) result.budgetReachedAt ??= 'company-selection'
  } catch (error) {
    // Only the run's own deadline is a deferral. A claim that got no answer
    // within its query budget while the run had time left failed, and the
    // run with it.
    if (!(error instanceof ExecutionBudgetExceeded) || Date.now() < claimUntil) throw error
    result.budgetReachedAt = error.stage
  }
  return result
}
