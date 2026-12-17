/**
 * Recovery sweep for pending_operations stuck in 'committing' (issue #843).
 *
 * The commit dispatcher (lib/pending-operations/commit.ts) claims an op by
 * flipping pending -> committing in an atomic CAS, runs the executor's
 * side-effects, then writes the terminal 'committed' status. If the process
 * dies between those steps, or the terminal write itself fails (the
 * "failed to finalize pending_operation to committed" log line from PR #841),
 * the row stays status='committing' forever: the expire cron only sweeps
 * status='pending', so stuck rows were invisible until this sweep.
 *
 * Semantics:
 *
 *  - Only rows whose updated_at is older than STUCK_COMMITTING_THRESHOLD_MINUTES
 *    are touched. The claim CAS is an UPDATE, and pending_operations has the
 *    standard update_updated_at_column() BEFORE UPDATE trigger, so updated_at
 *    IS the claim timestamp on a stuck row (nothing else updates a
 *    'committing' row without also changing its status). 15 minutes is well
 *    past the Vercel function ceiling (300s), so no in-flight executor can
 *    still be running when a row qualifies.
 *
 *  - Rows with positive evidence that the side-effects posted are finalized
 *    to 'committed' with result_data.recovered=true. Evidence is per
 *    operation_type and only exists where the op's params identify a target
 *    row whose posted state is observable (see findPostedEvidence).
 *
 *  - A batch of independent links cut off part way (reconciliation_match:
 *    the executor links its pairs one after another in one request) with
 *    some pairs linked and some not goes to terminal 'failed_partial', with
 *    how many are linked and the pairs that are not. Calling it 'unknown'
 *    said nothing posted while most of the batch had. The same for a
 *    create_voucher whose verifikat stands without its document: it names
 *    the verifikat.
 *
 *  - Rows with no detectable evidence go to terminal 'unknown'. NEVER back to
 *    'pending': re-executing could duplicate side-effects that posted without
 *    leaving a detectable trace (sent emails, journal entries not referenced
 *    by the params). The person verifies the entities before staging anew.
 *    Verifikat posted in the company while the approval ran, and not known to
 *    belong to another operation, are listed in the note: "no trace" is said only when
 *    there are none.
 *
 *  - Every terminal write is CAS-guarded on status='committing' so a
 *    concurrent finalize (or a second sweep run) can never clobber a row that
 *    just resolved. The DB immutability trigger
 *    (enforce_pending_operations_immutability) additionally blocks UPDATEs on
 *    terminal rows; the CAS means we never even hit it.
 *
 * Observability: one structured line per recovered row with the constant
 * message 'pending_op_recovery' (metric-style; count by `outcome`).
 * Runbook: grep Vercel logs for pending_op_recovery. outcome='committed'
 * needs no action (side-effects verified present): a warning.
 * outcome='unknown' means side-effects could not be verified: check the
 * entities named in params and do not re-stage until that check is complete.
 * outcome='failed_partial' names in result_data what is done and what is
 * not; the rest is staged again. Both need a person, so they are errors
 * (once: the row is terminal).
 *
 * Callers: the attest mail cron every 5 minutes, so a stuck row (which is in
 * none of the Godkänn / Avvisa tabs) is resolved within about 20 minutes
 * instead of at the next night's run, and the daily expire cron as before.
 * Two runs at once are safe: every write is the CAS above. A row whose probe
 * or write keeps failing is skipped by every run until it works: the
 * 5-minute caller logs that at warn (failureLevel), the nightly one at error,
 * so it reaches the error tracker once a day, not 288 times.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger, type Logger } from '@/lib/logger'
import { readStagedPairsLinked, stagedMatchPairs } from '@/lib/reconciliation/approval-batch'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { roundOre } from '@/lib/money'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { emitProposalsResolved } from './events'

/**
 * Minutes a row may sit in 'committing' before the sweep considers it stuck.
 * Must stay comfortably above the max request duration (Vercel: 300s) so the
 * sweep can never race an in-flight executor.
 */
export const STUCK_COMMITTING_THRESHOLD_MINUTES = 15

/**
 * Minutes after its claim during which an approval can have posted something:
 * the longest request, the extension route that serves MCP, ends at 800 s.
 * Below the threshold above, so the whole run is over when it is read.
 */
export const COMMIT_RUN_MINUTES = 14

/** At most this many verifikat are named in the note of an 'unknown' row. */
const NAMED_ENTRIES_MAX = 20

export interface StuckCommittingRow {
  id: string
  company_id: string
  operation_type: string
  params: Record<string, unknown>
  updated_at: string
}

/**
 * Evidence signals, in the "what did we actually observe" sense. Serialized
 * into result_data.recovery.evidence so an auditor can see the basis for a
 * recovered 'committed'.
 */
export type PostedEvidence =
  | 'transaction_booked'
  | 'transaction_linked_to_target_entry'
  | 'invoice_payment_recorded'
  | 'reconciliation_pairs_linked'
  | VoucherPosted

/** The verifikat of a create_voucher was found posted, tied to its underlag when it has one. */
export interface VoucherPosted {
  evidence: 'voucher_posted'
  journalEntryId: string
}

/** A verifikat the sweep can name. `matches`: it carries what the operation was staged with. */
export interface NamedEntry {
  id: string
  voucher: string
  matches?: true
}

/**
 * Some of an operation's side-effects observed, some not: the row goes to
 * 'failed_partial' with `message` (what the approval did and what is left)
 * and `detail` beside the evidence in result_data.recovery.
 */
export interface PartialEvidence {
  evidence:
    | 'reconciliation_pairs_partly_linked'
    | 'voucher_posted_underlag_not_linked'
    | 'voucher_posted_then_reversed'
  message: string
  detail: Record<string, unknown>
  /** What was posted, under the key an approval's own failed_partial uses. */
  postedIds?: Record<string, string>
}

export interface RecoverySummary {
  scanned: number
  committed: number
  /** Rows finalized as 'failed_partial': some side-effects present, some not. */
  partial: number
  unknown: number
  /** Probe errors + lost CAS races: rows left for the next run. */
  skipped: number
}

/**
 * Probe for positive evidence that a stuck op's side-effects posted.
 *
 * Returns an evidence label when the target state is observably present,
 * null when nothing detectable posted (or the type has no reliable probe).
 * Throws on probe/database errors: the caller must then SKIP the row (leave
 * it 'committing' for the next run) rather than reject on a transient error.
 *
 * Probes exist only where params identify the target and the posted state is
 * unambiguous:
 *
 *  - categorize_transaction: the staged transaction is anchored to a
 *    verifikat per the canonical is_transaction_booked(uuid) predicate
 *    (transactions.journal_entry_id, payment rows, or voucher links).
 *    Skipped when params.allow_duplicate=true: those ops intentionally post
 *    on an already-booked transaction, so "booked" proves nothing.
 *  - link_transaction_journal_entry: the exact (transaction, journal entry)
 *    pair from params is linked, via transactions.journal_entry_id or a
 *    transaction_voucher_links row.
 *  - match_transaction_invoice: an invoice_payments row exists for the exact
 *    (transaction, invoice) pair from params (unique index guarantees the
 *    pair is only ever written by a match).
 *  - reconciliation_match: every staged pair stands linked as staged
 *    (readStagedPairsLinked). Some of them, and the batch was cut off part
 *    way: PartialEvidence naming the pairs that are not. None: null.
 *  - create_voucher with an inbox item: the item points at a verifikat that
 *    was posted while the approval ran and carries the staged date, text and
 *    lines. Reversed since, or without its document: PartialEvidence naming
 *    the verifikat and what to do. Without that pointer nothing says whose the
 *    verifikat is (the same voucher can be booked by hand, or by a second
 *    proposal), so the row is 'unknown' and its note names the verifikat that
 *    matches.
 *
 * Everything else returns null by design: the other create_* ops don't know the id of
 * the row they would have created, and state-flag types (period locks,
 * invoice statuses) can't be distinguished from a user doing the same thing
 * manually while the row sat stuck. Be conservative: no evidence, no
 * 'committed'.
 */
export async function findPostedEvidence(
  supabase: SupabaseClient,
  row: StuckCommittingRow,
): Promise<PostedEvidence | PartialEvidence | null> {
  const params = row.params ?? {}

  switch (row.operation_type) {
    case 'categorize_transaction': {
      const transactionId = params.transaction_id
      if (typeof transactionId !== 'string' || transactionId.length === 0) return null
      // allow_duplicate ops post a second entry on an already-booked tx:
      // "booked" would be true before the executor ever ran.
      if (params.allow_duplicate === true) return null
      const { data, error } = await supabase.rpc('is_transaction_booked', {
        p_transaction_id: transactionId,
      })
      if (error) throw new Error(`is_transaction_booked probe failed: ${error.message}`)
      return data === true ? 'transaction_booked' : null
    }

    case 'link_transaction_journal_entry': {
      const transactionId = params.transaction_id
      const journalEntryId = params.journal_entry_id
      if (typeof transactionId !== 'string' || typeof journalEntryId !== 'string') return null

      const { data: tx, error: txError } = await supabase
        .from('transactions')
        .select('id')
        .eq('id', transactionId)
        .eq('company_id', row.company_id)
        .eq('journal_entry_id', journalEntryId)
        .maybeSingle()
      if (txError) throw new Error(`transactions probe failed: ${txError.message}`)
      if (tx) return 'transaction_linked_to_target_entry'

      const { data: link, error: linkError } = await supabase
        .from('transaction_voucher_links')
        .select('id')
        .eq('company_id', row.company_id)
        .eq('transaction_id', transactionId)
        .eq('journal_entry_id', journalEntryId)
        .maybeSingle()
      if (linkError) throw new Error(`transaction_voucher_links probe failed: ${linkError.message}`)
      return link ? 'transaction_linked_to_target_entry' : null
    }

    case 'match_transaction_invoice': {
      const transactionId = params.transaction_id
      const invoiceId = params.invoice_id
      if (typeof transactionId !== 'string' || typeof invoiceId !== 'string') return null
      const { data, error } = await supabase
        .from('invoice_payments')
        .select('id')
        .eq('company_id', row.company_id)
        .eq('transaction_id', transactionId)
        .eq('invoice_id', invoiceId)
        .maybeSingle()
      if (error) throw new Error(`invoice_payments probe failed: ${error.message}`)
      return data ? 'invoice_payment_recorded' : null
    }

    case 'reconciliation_match': {
      const accountKey = params.account_key
      const pairs = stagedMatchPairs(params.pairs)
      if (typeof accountKey !== 'string' || !pairs) return null
      const read = await readStagedPairsLinked(supabase, row.company_id, accountKey, pairs)
      if (!read) return null
      const open = pairs.filter((_, index) => !read.linked[index])
      if (open.length === 0) return 'reconciliation_pairs_linked'
      if (!read.any) return null
      const linkedCount = pairs.length - open.length
      return {
        evidence: 'reconciliation_pairs_partly_linked',
        message:
          `The approval was cut off part way: ${linkedCount} of the ${pairs.length} pairs stand linked. ` +
          `The other ${open.length} are not linked as staged; recovery.open_pairs holds them as staged. ` +
          'Stage what is still open again with gnubok_reconcile_match: those pairs, or use_proposals: true for the rows the matcher proposes. ' +
          'A skattekonto row split over several verifikat that already sits on one of them was stopped before its settlement: ' +
          'unlink it with gnubok_reconcile_unmatch first.',
        detail: {
          account_key: accountKey,
          pair_count: pairs.length,
          linked_pair_count: linkedCount,
          open_pairs: open,
        },
      }
    }

    case 'create_voucher':
      return findPostedVoucher(supabase, row)

    default:
      return null
  }
}

interface EntryOfRun {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  source_type: string | null
  status: string
  journal_entry_lines?: Array<{ account_number: string; debit_amount: number | string | null; credit_amount: number | string | null }> | null
}

/**
 * The verifikat that took a number in the company while the approval could
 * still run (its claim is the row's updated_at), except those another
 * operation names as its own: in a bulk approval each verifikat belongs to
 * one operation. Many operations also name a verifikat they did not post (a
 * linked document, a note), so for a create_voucher only another
 * create_voucher counts. `posted` says whether there were any at all. Throws
 * on a failed read, so the row waits for the next run.
 */
async function entriesPostedDuringRun(
  supabase: SupabaseClient,
  row: StuckCommittingRow,
): Promise<{ posted: boolean; unclaimed: EntryOfRun[] }> {
  const until = new Date(new Date(row.updated_at).getTime() + COMMIT_RUN_MINUTES * 60_000).toISOString()
  const entries = await fetchAllRows<EntryOfRun>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select(
        'id, voucher_series, voucher_number, entry_date, description, source_type, status, journal_entry_lines(account_number, debit_amount, credit_amount)',
      )
      .eq('company_id', row.company_id)
      .in('status', ['posted', 'reversed'])
      .gte('committed_at', row.updated_at)
      .lt('committed_at', until)
      .order('id', { ascending: true })
      .range(from, to),
  )
  if (entries.length === 0) return { posted: false, unclaimed: [] }

  const others = await fetchAllRows<{ id: string; operation_type: string; booked: string | null; posted: string | null }>(({ from, to }) =>
    supabase
      .from('pending_operations')
      .select('id, operation_type, booked:result_data->>journal_entry_id, posted:result_data->posted_ids->>journal_entry_id')
      .eq('company_id', row.company_id)
      .neq('id', row.id)
      .gte('updated_at', row.updated_at)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const posting = row.operation_type === 'create_voucher' ? others.filter((op) => op.operation_type === 'create_voucher') : others
  const claimed = new Set(posting.flatMap((op) => [op.booked, op.posted]))
  return { posted: true, unclaimed: entries.filter((entry) => !claimed.has(entry.id)) }
}

function namedEntry(entry: EntryOfRun): NamedEntry {
  return { id: entry.id, voucher: formatVoucher(entry) }
}

/** The lines as account and amounts, in an order that does not depend on how they were read. */
function lineKey(lines: unknown): string {
  if (!Array.isArray(lines)) return ''
  return lines
    .map((raw) => {
      const line = raw as Record<string, unknown>
      return [
        String(line.account_number),
        roundOre(Number(line.debit_amount) || 0),
        roundOre(Number(line.credit_amount) || 0),
      ].join('|')
    })
    .sort()
    .join(';')
}

/** Whether the verifikat carries what the voucher was staged with. */
function matchesStagedVoucher(params: Record<string, unknown>, entry: EntryOfRun): boolean {
  const staged = lineKey(params.lines)
  return (
    staged !== '' &&
    entry.entry_date === params.entry_date &&
    entry.description === params.description &&
    lineKey(entry.journal_entry_lines) === staged
  )
}

async function findPostedVoucher(
  supabase: SupabaseClient,
  row: StuckCommittingRow,
): Promise<PostedEvidence | PartialEvidence | null> {
  const params = row.params ?? {}
  if (typeof params.inbox_item_id !== 'string') return null
  const { data: item, error } = await supabase
    .from('invoice_inbox_items')
    .select('created_journal_entry_id')
    .eq('id', params.inbox_item_id)
    .eq('company_id', row.company_id)
    .maybeSingle()
  if (error) throw new Error(`invoice_inbox_items probe failed: ${error.message}`)
  const pointer = (item as { created_journal_entry_id?: string | null } | null)?.created_journal_entry_id
  if (!pointer) return null

  const entry = (await entriesPostedDuringRun(supabase, row)).unclaimed.find((posted) => posted.id === pointer)
  if (!entry || !matchesStagedVoucher(params, entry)) return null
  const { id, voucher } = namedEntry(entry)
  const detail = { journal_entry_id: id, voucher, inbox_item_id: params.inbox_item_id }

  if (entry.status === 'reversed') {
    return {
      evidence: 'voucher_posted_then_reversed',
      message:
        `The approval was cut off: verifikat ${voucher} was posted and has been reversed (storno), so nothing of it remains in effect. ` +
        'Check whether the event is booked elsewhere before staging it again.',
      detail,
      postedIds: { journal_entry_id: id },
    }
  }
  if (!(await documentLinked(supabase, row.company_id, params.document_id, id))) {
    return {
      evidence: 'voucher_posted_underlag_not_linked',
      message:
        `The approval was cut off: verifikat ${voucher} is posted and stands, but its document was not linked to it. ` +
        'Link the document with gnubok_link_document_to_voucher (copy: true when it already sits on a reversed verifikat). ' +
        'Do not stage the voucher again: that would book it twice.',
      detail,
      postedIds: { journal_entry_id: id },
    }
  }
  return { evidence: 'voucher_posted', journalEntryId: id }
}

/** Whether the staged document sits on the verifikat; true when none was staged. */
async function documentLinked(
  supabase: SupabaseClient,
  companyId: string,
  documentId: unknown,
  entryId: string,
): Promise<boolean> {
  if (typeof documentId !== 'string') return true
  const { data, error } = await supabase
    .from('document_attachments')
    .select('journal_entry_id')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`document_attachments probe failed: ${error.message}`)
  return (data as { journal_entry_id?: string | null } | null)?.journal_entry_id === entryId
}

/** The evidence as result_data and the log line name it. */
function evidenceLabel(evidence: PostedEvidence | PartialEvidence | null): string | null {
  return evidence !== null && typeof evidence === 'object' ? evidence.evidence : evidence
}

/** The note of an 'unknown' row: what the sweep saw, and no more than that. */
function unknownNote(unclaimed: readonly NamedEntry[], posted: boolean): string {
  const closed = 'Closed without re-execution; verify the target entities manually before re-staging.'
  if (unclaimed.length === 0 && posted) {
    return (
      'Operation was interrupted and its outcome could not be established. ' +
      `Every verifikat posted in the company while it ran is recorded on another operation. ${closed}`
    )
  }
  if (unclaimed.length === 0) {
    return `Operation was interrupted and no trace of posted side effects was found. ${closed}`
  }
  const matching = unclaimed.filter((entry) => entry.matches)
  if (matching.length > 0) {
    return (
      'Operation was interrupted and its outcome could not be established. ' +
      `Posted in the company while it ran, with exactly the date, text and lines staged: verifikat ${matching.map((entry) => entry.voucher).join(', ')}. ` +
      'Most likely that is this operation. Check that it has its underlag and that the event is not booked twice. ' +
      'Do not stage the voucher again unless that verifikat belongs to something else.'
    )
  }
  const named = unclaimed.slice(0, NAMED_ENTRIES_MAX).map((entry) => entry.voucher).join(', ')
  const more = unclaimed.length > NAMED_ENTRIES_MAX ? ` and ${unclaimed.length - NAMED_ENTRIES_MAX} more` : ''
  return (
    'Operation was interrupted and its outcome could not be established. ' +
    `Verifikat posted in the company while it ran and not known to belong to another operation: ${named}${more}. ` +
    `One of them may be this operation's. ${closed}`
  )
}

/** Pure builder for the terminal update payload, pinned by unit and pg tests. */
export function buildRecoveryUpdate(
  row: StuckCommittingRow,
  evidence: PostedEvidence | PartialEvidence | null,
  sweptAtIso: string,
  /** For a row without evidence: whether verifikat were posted while it ran, and those not known to be another operation's. */
  { unclaimed, posted }: { unclaimed: readonly NamedEntry[]; posted: boolean } = { unclaimed: [], posted: false },
): {
  status: 'committed' | 'failed_partial' | 'unknown'
  resolved_at: string
  result_data: Record<string, unknown>
} {
  const recovery = {
    reason: 'stuck_committing',
    evidence: evidenceLabel(evidence),
    stuck_since: row.updated_at,
    swept_at: sweptAtIso,
  }
  if (evidence !== null && typeof evidence === 'object' && evidence.evidence !== 'voucher_posted') {
    // The dispatcher's failed_partial shape: `error` is what an approval
    // answers for the row (MCP, v1), the rest is the sweep's record.
    return {
      status: 'failed_partial',
      resolved_at: sweptAtIso,
      result_data: {
        error: evidence.message,
        reason: 'stuck_committing',
        ...(evidence.postedIds ? { posted_ids: evidence.postedIds } : {}),
        recovery: { ...recovery, ...evidence.detail },
      },
    }
  }
  if (evidence) {
    return {
      status: 'committed',
      resolved_at: sweptAtIso,
      result_data: {
        recovered: true,
        ...(typeof evidence === 'object' ? { journal_entry_id: evidence.journalEntryId } : {}),
        recovery,
      },
    }
  }
  return {
    status: 'unknown',
    resolved_at: sweptAtIso,
    result_data: {
      outcome_unknown: true,
      reason: 'stuck_committing',
      recovery: {
        ...recovery,
        note: unknownNote(unclaimed, posted),
        ...(unclaimed.length > 0 ? { verifikat_posted_meanwhile: [...unclaimed].sort((a, b) => Number(b.matches ?? 0) - Number(a.matches ?? 0)).slice(0, NAMED_ENTRIES_MAX) } : {}),
      },
    },
  }
}

/**
 * Sweep rows stuck in 'committing' beyond the threshold and drive each to a
 * terminal status. Runs with the service-role client from the attest mail
 * cron (every 5 minutes) and the expire cron (daily); one failing row never
 * aborts the rest.
 */
export async function recoverStuckCommittingOperations(
  supabase: SupabaseClient,
  opts: {
    log?: Logger
    now?: Date
    /** The level of a row skipped because its probe or write failed (it is retried by the next run): 'error' by default, 'warn' for a caller that runs every few minutes. */
    failureLevel?: 'warn' | 'error'
  } = {},
): Promise<RecoverySummary> {
  const log = opts.log ?? createLogger('pending-operations/recover-stuck-committing')
  const now = opts.now ?? new Date()
  const logSkipped = (err: unknown, ctx: Record<string, unknown>): void => {
    if (opts.failureLevel === 'warn') log.warn('pending_op_recovery', { ...ctx, error: err instanceof Error ? err.message : (err as { message?: string })?.message })
    else log.error('pending_op_recovery', err as Error, ctx)
  }
  const cutoff = new Date(now.getTime() - STUCK_COMMITTING_THRESHOLD_MINUTES * 60_000)

  const stuck = await fetchAllRows<StuckCommittingRow>(({ from, to }) =>
    supabase
      .from('pending_operations')
      .select('id, company_id, operation_type, params, updated_at')
      .eq('status', 'committing')
      .lt('updated_at', cutoff.toISOString())
      .order('id', { ascending: true })
      .range(from, to),
  )

  const summary: RecoverySummary = {
    scanned: stuck.length,
    committed: 0,
    partial: 0,
    unknown: 0,
    skipped: 0,
  }

  for (const row of stuck) {
    const baseCtx = {
      pendingOperationId: row.id,
      companyId: row.company_id,
      operationType: row.operation_type,
      stuckSince: row.updated_at,
      ageMinutes: Math.round((now.getTime() - new Date(row.updated_at).getTime()) / 60_000),
    }

    let evidence: PostedEvidence | PartialEvidence | null
    let unclaimed: NamedEntry[] = []
    let postedMeanwhile = false
    try {
      evidence = await findPostedEvidence(supabase, row)
      if (evidence === null) {
        const run = await entriesPostedDuringRun(supabase, row)
        postedMeanwhile = run.posted
        unclaimed = run.unclaimed.map((entry) =>
          row.operation_type === 'create_voucher' && matchesStagedVoucher(row.params ?? {}, entry)
            ? { ...namedEntry(entry), matches: true }
            : namedEntry(entry),
        )
      }
    } catch (err) {
      // Transient probe failure: leave the row 'committing' for the next
      // run rather than rejecting on incomplete information.
      summary.skipped++
      logSkipped(err, { ...baseCtx, outcome: 'skipped_probe_error' })
      continue
    }

    const update = buildRecoveryUpdate(row, evidence, new Date().toISOString(), { unclaimed, posted: postedMeanwhile })

    // CAS on status='committing': if a concurrent finalize resolved the row
    // between the listing and this write, zero rows match and we skip. The
    // immutability trigger never fires because OLD.status is not terminal on
    // any row we actually update.
    const { data: updated, error: updateError } = await supabase
      .from('pending_operations')
      .update(update)
      .eq('id', row.id)
      .eq('status', 'committing')
      .select('id, company_id, user_id, operation_type, risk_level, actor_type, actor_id')
      .maybeSingle()

    if (updateError) {
      summary.skipped++
      logSkipped(updateError, { ...baseCtx, outcome: 'skipped_write_error' })
      continue
    }
    if (!updated) {
      summary.skipped++
      log.warn('pending_op_recovery', { ...baseCtx, outcome: 'lost_cas' })
      continue
    }

    if (update.status === 'committed') summary.committed++
    else if (update.status === 'failed_partial') summary.partial++
    else summary.unknown++

    const line = { ...baseCtx, outcome: update.status, evidence: evidenceLabel(evidence) }
    if (update.status === 'committed') log.warn('pending_op_recovery', line)
    else log.error('pending_op_recovery', line)
    await emitProposalsResolved([updated], update)
  }

  return summary
}
