/**
 * A proposal whose work got done another way is closed, not left to fail.
 *
 * A staged booking of a bank row waits for an approval. Meanwhile the person
 * books the same row by hand, accepts the system's own suggestion for it, or
 * matches it to an invoice. The proposal then stays in the queue, approvable
 * but dead: the commit refuses a booked row, so the approval answers
 * "Misslyckades", and until then the person has to reject it by hand.
 * "Redan gjort manuellt" was the most common reason people typed on a
 * rejection. A proposed account that was added to the chart meanwhile, an
 * underlag booked on another verifikat and a row linked by hand are the same
 * story.
 *
 * This reads the pending operations a list is about to show and closes the
 * ones the database says can never commit. Each type is closed only on a
 * state its own commit refuses, so nothing that could still succeed leaves
 * the queue:
 *
 *   - categorize_transaction, bulk_book_transactions, ignore_transaction and
 *     match_ready_supplier_payments: a row they would book or ignore is
 *     booked (transactions.is_booked, the one answer every booking door uses;
 *     for match_ready_supplier_payments every row, since it books each row on
 *     its own).
 *   - match_transaction_invoice, match_batch_allocate and
 *     link_transaction_journal_entry: a posted verifikat books the row
 *     through its pointer or a bank_line link (rowsAnchored). The two matches
 *     ask the bank-row gate (decideBankRowRebooking) and the link asks the
 *     bank link core (prepareBankLink); both refuse that row. The rest of
 *     is_booked is left out for them, because one of the two lets it
 *     through: a pointer whose verifikat lives on only through a correction
 *     passes prepareBankLink, and a payment row alone passes both.
 *   - create_account: an active account with that number is in the chart.
 *     The insert would meet the chart's unique number and answer
 *     ACCOUNT_EXISTS. A deactivated one stays: its refusal tells the person
 *     to reactivate it, which is theirs to decide.
 *   - create_voucher and create_expense_claim that name an inbox item: the
 *     item is booked (readBookedInboxItemIds, the reading both commits ask
 *     through readInboxItemBookingState before they post anything). An item
 *     whose verifikat was reversed is open again and stays.
 *   - reconciliation_match: every row of every pair is linked. The approval
 *     links pair by pair and fails only when none of them could be linked, so
 *     one open row keeps the proposal. A bank row counts as linked when it is
 *     anchored (rowsAnchored: the links ask prepareBankLink or the stricter
 *     split), a skattekonto row when its pointer is set, which every
 *     skattekonto link refuses. A pair of verifikat settled against each other
 *     has no row to read: its proposal stays.
 *
 *   - approve_supplier_invoice: the invoice no longer waits for attest, which
 *     its commit refuses. Also when someone has attested or rejected it since
 *     the proposal was made: the proposal asked for an answer and got one, and
 *     whoever is still to attest or correct it has it on their own list.
 *
 * They are rejected as 'superseded', the system's word for "handled another
 * way": nobody judged the proposal, and nothing was booked by it.
 * result_data.reason says which (handled-elsewhere.ts), so the history says
 * what happened.
 *
 * A possible duplicate (same day, same amount on another row) is a person's
 * call and is never closed here. A row or account that is missing, ignored
 * or unreadable leaves its proposal alone too.
 *
 * Runs where the queue is read, not where rows are booked: there are many
 * booking doors and one queue, and a proposal nobody looks at harms nobody
 * (the 30-day expiry still closes it).
 *
 * Never throws: a list that cannot tidy itself still lists.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { findMissingActiveAccounts } from '@/lib/bookkeeping/account-validation'
import { readBookedInboxItemIds } from '@/lib/documents/inbox-item-claim'
import { isAccountNumber } from '@/lib/invariants'
import { isUuid } from '@/lib/invariants/uuid'
import { createLogger } from '@/lib/logger'
import { stagedMatchPairs } from '@/lib/reconciliation/approval-batch'
import { parseAccountKey } from '@/lib/reconciliation/schemas'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { readBankRowAnchors } from '@/lib/transactions/bank-row-anchors'
import type { PendingOperation } from '@/types'
import { emitProposalsResolved } from './events'
import {
  ACCOUNT_EXISTS_REASON,
  ATTEST_ANSWERED_REASON,
  HANDLED_ELSEWHERE_REASON,
  ROWS_LINKED_REASON,
  UNDERLAG_BOOKED_REASON,
  type HandledElsewhereReason,
} from './handled-elsewhere'
import { canApproveSupplierInvoice } from '@/lib/supplier-invoices/lifecycle'
import { ROW_SETTLING_TYPES } from './claimed-rows'
import { claimedTransactionIds } from './transaction-claims'

const log = createLogger('pending-operations/resolve-handled')

type Candidate = Pick<PendingOperation, 'id' | 'operation_type' | 'params' | 'status' | 'risk_level'> & Partial<Pick<PendingOperation, 'created_at'>>

/**
 * Types that book each row on its own and answer a row booked meanwhile on
 * that row (lib/invoices/ready-supplier-payments.ts): one is dead only when
 * every row it would book is booked.
 */
const CLOSED_WHEN_EVERY_ROW_IS_BOOKED: ReadonlySet<string> = new Set(['match_ready_supplier_payments'])

/**
 * Types that name one bank row in params.transaction_id and are closed only
 * when a posted verifikat books it through its pointer or a bank_line link
 * (rowsAnchored): the state their commit's gate always refuses.
 */
const CLOSED_WHEN_THE_ROW_IS_ANCHORED: ReadonlySet<string> = new Set(ROW_SETTLING_TYPES)

/**
 * Types that book the inbox item in params.inbox_item_id and refuse a booked
 * one before anything is posted (INBOX_ITEM_ALREADY_BOOKED).
 */
const CLOSED_WHEN_THE_UNDERLAG_IS_BOOKED: ReadonlySet<string> = new Set(['create_voucher', 'create_expense_claim'])

/** The bank rows an open proposal needs unbooked in order to commit. */
function rowsItNeedsUnbooked(operation: Candidate): string[] {
  if (operation.operation_type === 'ignore_transaction' || CLOSED_WHEN_THE_ROW_IS_ANCHORED.has(operation.operation_type)) {
    const id = operation.params?.transaction_id
    return typeof id === 'string' && id.length > 0 ? [id] : []
  }
  return claimedTransactionIds(operation.operation_type, operation.params)
}

/** The account a create_account proposal would add, trimmed as the commit trims it; null when it is no account number. */
function accountItWouldAdd(operation: Candidate): string | null {
  if (operation.operation_type !== 'create_account') return null
  const number = operation.params?.account_number
  if (typeof number !== 'string') return null
  const trimmed = number.trim()
  return isAccountNumber(trimmed) ? trimmed : null
}

/** The inbox item a voucher or expense claim proposal would book; null when it names none. */
function underlagItWouldBook(operation: Candidate): string | null {
  if (!CLOSED_WHEN_THE_UNDERLAG_IS_BOOKED.has(operation.operation_type)) return null
  const id = operation.params?.inbox_item_id
  return isUuid(id) ? id : null
}

/** The outside rows a reconciliation_match would link, and where their links are kept. */
interface RowsToLink {
  kind: 'bank' | 'skattekonto'
  rows: string[]
}

/** The rows a reconciliation_match would link; null when a pair has none, or the params are not the staged shape. */
function rowsItWouldLink(operation: Candidate): RowsToLink | null {
  if (operation.operation_type !== 'reconciliation_match') return null
  const accountKey = operation.params?.account_key
  const account = typeof accountKey === 'string' ? parseAccountKey(accountKey) : null
  const pairs = stagedMatchPairs(operation.params?.pairs)
  if (!account || account.kind === 'manual' || !pairs) return null
  if (pairs.some((pair) => pair.external_ids.length === 0)) return null
  return { kind: account.kind, rows: pairs.flatMap((pair) => pair.external_ids) }
}

/** Of these bank rows, the booked ones (transactions.is_booked) with their pointers. Throws on a failed read. */
async function readBookedRows(
  supabase: SupabaseClient,
  companyId: string,
  rowIds: readonly string[],
): Promise<Map<string, string | null>> {
  const read = await readInSlices<{ id: string; is_booked: boolean | null; journal_entry_id: string | null }>(
    [...new Set(rowIds)],
    (slice) => supabase.from('transactions').select('id, is_booked, journal_entry_id').eq('company_id', companyId).in('id', slice),
  )
  if (read.error) throw new Error(read.error.message)
  const booked = new Map<string, string | null>()
  for (const row of read.data) {
    if (row.is_booked === true) booked.set(row.id, row.journal_entry_id ?? null)
  }
  return booked
}

/**
 * Of these booked rows (id to its pointer), the ones a posted verifikat books
 * through the pointer or a bank_line link, read from public.bank_row_anchors.
 * A 'link' anchor is a bank_line link to a live verifikat. A 'pointer' anchor
 * counts only when it is the pointer's own verifikat: the view answers a
 * pointer at a reversed verifikat with the id of the correction that stands,
 * and prepareBankLink lets that pointer be linked again. 'payment' anchors
 * are not asked for. A failed read is logged and anchors nothing: only these
 * types stay, and the rest of the sweep goes on.
 */
async function rowsAnchored(
  supabase: SupabaseClient,
  companyId: string,
  pointers: ReadonlyMap<string, string | null>,
): Promise<Set<string>> {
  const anchored = new Set<string>()
  if (pointers.size === 0) return anchored
  const read = await readBankRowAnchors(supabase, companyId, [...pointers.keys()], { via: ['pointer', 'link'] })
  if (read.error) {
    log.warn('bank row anchors not read: matches and links stay', { companyId, error: read.error.message })
    return anchored
  }
  for (const anchor of read.data) {
    const pointer = pointers.get(anchor.transaction_id)
    if (anchor.via === 'link' || (anchor.via === 'pointer' && !!pointer && anchor.journal_entry_id === pointer)) {
      anchored.add(anchor.transaction_id)
    }
  }
  return anchored
}

/** The proposals among `needs` (operation id to its rows) whose rows are booked as their type's commit refuses. */
async function bookedElsewhere(
  supabase: SupabaseClient,
  companyId: string,
  needs: ReadonlyMap<string, string[]>,
  typeOf: ReadonlyMap<string, string>,
): Promise<string[]> {
  if (needs.size === 0) return []
  // An unreadable row decides nothing: its proposal stays.
  const booked = await readBookedRows(supabase, companyId, [...needs.values()].flat())

  // Only a booked row can be anchored: the anchors are read for those alone.
  const anchoredTypeRows = new Map<string, string | null>()
  for (const [id, rows] of needs) {
    if (!CLOSED_WHEN_THE_ROW_IS_ANCHORED.has(typeOf.get(id) ?? '')) continue
    for (const row of rows) if (booked.has(row)) anchoredTypeRows.set(row, booked.get(row) ?? null)
  }
  const anchored = await rowsAnchored(supabase, companyId, anchoredTypeRows)

  return [...needs.entries()]
    .filter(([id, rows]) => {
      const type = typeOf.get(id) ?? ''
      if (CLOSED_WHEN_THE_ROW_IS_ANCHORED.has(type)) return rows.some((row) => anchored.has(row))
      if (CLOSED_WHEN_EVERY_ROW_IS_BOOKED.has(type)) return rows.every((row) => booked.has(row))
      return rows.some((row) => booked.has(row))
    })
    .map(([id]) => id)
}

/**
 * The proposals among `accounts` (operation id to the number) whose number is
 * an active account in the chart. A failed read is logged and closes none of
 * them: the rest of the sweep goes on.
 */
async function accountsInChart(
  supabase: SupabaseClient,
  companyId: string,
  accounts: ReadonlyMap<string, string>,
): Promise<string[]> {
  if (accounts.size === 0) return []
  let missing: Set<string>
  try {
    missing = new Set(await findMissingActiveAccounts(supabase, companyId, [...accounts.values()]))
  } catch (err) {
    log.warn('chart of accounts not read: proposed accounts stay', {
      companyId,
      error: err instanceof Error ? err.message : String((err as { message?: unknown } | null)?.message ?? err),
    })
    return []
  }
  return [...accounts.entries()].filter(([, number]) => !missing.has(number)).map(([id]) => id)
}

/**
 * The proposals among `underlag` (operation id to its inbox item) whose item
 * is booked already. A failed read is logged and closes none of them: the rest
 * of the sweep goes on.
 */
async function underlagBookedElsewhere(
  supabase: SupabaseClient,
  companyId: string,
  underlag: ReadonlyMap<string, string>,
): Promise<string[]> {
  if (underlag.size === 0) return []
  try {
    const booked = await readBookedInboxItemIds(supabase, companyId, [...underlag.values()])
    return [...underlag.entries()].filter(([, itemId]) => booked.has(itemId)).map(([id]) => id)
  } catch (err) {
    log.warn('inbox items not read: proposals that book an underlag stay', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

/**
 * The proposals among `links` whose every row is linked to a verifikat
 * already. A failed read is logged and closes none of them: the rest of the
 * sweep goes on.
 */
async function rowsLinkedElsewhere(
  supabase: SupabaseClient,
  companyId: string,
  links: ReadonlyMap<string, RowsToLink>,
): Promise<string[]> {
  if (links.size === 0) return []
  const rowsOf = (kind: RowsToLink['kind']) =>
    [...new Set([...links.values()].filter((link) => link.kind === kind).flatMap((link) => link.rows))]
  try {
    const bank = await rowsAnchored(supabase, companyId, await readBookedRows(supabase, companyId, rowsOf('bank')))
    const skattekontoRows = await readInSlices<{ id: string; journal_entry_id: string | null }>(rowsOf('skattekonto'), (slice) =>
      supabase.from('skattekonto_transactions').select('id, journal_entry_id').eq('company_id', companyId).in('id', slice),
    )
    if (skattekontoRows.error) throw new Error(skattekontoRows.error.message)
    const skattekonto = new Set(skattekontoRows.data.filter((row) => row.journal_entry_id).map((row) => row.id))
    const linked = { bank, skattekonto }
    return [...links.entries()].filter(([, link]) => link.rows.every((row) => linked[link.kind].has(row))).map(([id]) => id)
  } catch (err) {
    log.warn('rows to link not read: reconciliation proposals stay', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

/** The supplier invoice a proposal asks for the attest of, and since when; null for any other proposal. */
function attestItAsksFor(operation: Candidate): { invoiceId: string; since: string | null } | null {
  if (operation.operation_type !== 'approve_supplier_invoice') return null
  const id = operation.params?.supplier_invoice_id
  return isUuid(id) ? { invoiceId: id, since: operation.created_at ?? null } : null
}

/** The proposals among `asks` whose invoice has got its answer. A failed read is logged and closes none of them. */
async function attestAnsweredElsewhere(
  supabase: SupabaseClient,
  companyId: string,
  asks: ReadonlyMap<string, { invoiceId: string; since: string | null }>,
): Promise<string[]> {
  if (asks.size === 0) return []
  const ids = [...new Set([...asks.values()].map((ask) => ask.invoiceId))]
  const [invoices, answers] = await Promise.all([
    readInSlices<{ id: string; status: string; approved_at: string | null }>(ids, (slice) =>
      supabase.from('supplier_invoices').select('id, status, approved_at').eq('company_id', companyId).in('id', slice),
    ),
    readInSlices<{ supplier_invoice_id: string; decided_at: string }>(ids, (slice) =>
      supabase.from('supplier_invoice_attestations').select('supplier_invoice_id, decided_at').eq('company_id', companyId).in('supplier_invoice_id', slice),
    ),
  ])
  const failed = invoices.error ?? answers.error
  if (failed) {
    log.warn('attests not read: proposals to attest stay', { companyId, error: failed.message })
    return []
  }
  const over = new Set(invoices.data.filter((invoice) => !canApproveSupplierInvoice(invoice)).map((invoice) => invoice.id))
  const answeredSince = ({ invoiceId, since }: { invoiceId: string; since: string | null }) =>
    since !== null && answers.data.some((row) => row.supplier_invoice_id === invoiceId && Date.parse(row.decided_at) > Date.parse(since))
  return [...asks].filter(([, ask]) => over.has(ask.invoiceId) || answeredSince(ask)).map(([id]) => id)
}

/**
 * Close `ids` as handled another way for `reason`. Returns the ids actually
 * closed (compare-and-set on 'pending': one approved or rejected meanwhile is
 * left as it is). A failed write closes nothing and is logged, so the other
 * reason's write still runs.
 */
async function closeAs(
  supabase: SupabaseClient,
  companyId: string,
  ids: string[],
  reason: HandledElsewhereReason,
  byId: ReadonlyMap<string, Candidate>,
): Promise<string[]> {
  const resolvedAt = new Date().toISOString()
  const { data: closed, error: closeError } = await supabase
    .from('pending_operations')
    .update({
      status: 'rejected',
      resolved_at: resolvedAt,
      rejection_category: 'superseded',
      result_data: { auto_rejected: true, reason },
    })
    .in('id', ids)
    .eq('company_id', companyId)
    .eq('status', 'pending')
    .select('id, company_id, user_id, operation_type, risk_level, actor_type, actor_id')
  if (closeError) {
    log.warn('handled proposals not closed', { companyId, reason, error: closeError.message })
    return []
  }
  const closedIds = ((closed ?? []) as Array<{ id: string }>).map((row) => row.id)

  await Promise.all(
    closedIds.map(async (id) => {
      const operation = byId.get(id)
      if (!operation) return
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: id,
          aggregateType: 'System',
          aggregateId: id,
          eventType: 'PendingOperationRejected',
          payload: {
            operation_id: id,
            operation_type: operation.operation_type,
            risk_level: operation.risk_level,
            channel: 'system',
            has_reason: false,
            reason,
          },
          actor: { type: 'system', id: 'pending-operations/resolve-handled' },
          occurredAt: new Date(),
        })
      } catch (err) {
        log.warn('Failed to append PendingOperationRejected audit event', {
          operationId: id,
          error: err instanceof Error ? err.message : 'unknown',
        })
      }
    }),
  )
  await emitProposalsResolved(closed, { status: 'rejected', resolved_at: resolvedAt, rejection_category: 'superseded' })
  return closedIds
}

/**
 * Close the pending operations among `operations` that can no longer commit
 * because their work was done another way. Returns the ids actually closed.
 */
export async function resolveHandledProposals(
  supabase: SupabaseClient,
  companyId: string,
  operations: Candidate[],
): Promise<string[]> {
  try {
    const needs = new Map<string, string[]>()
    const accounts = new Map<string, string>()
    const underlag = new Map<string, string>()
    const links = new Map<string, RowsToLink>()
    const attests = new Map<string, { invoiceId: string; since: string | null }>()
    for (const operation of operations) {
      if (operation.status !== 'pending') continue
      const rows = rowsItNeedsUnbooked(operation)
      if (rows.length > 0) needs.set(operation.id, rows)
      const account = accountItWouldAdd(operation)
      if (account) accounts.set(operation.id, account)
      const item = underlagItWouldBook(operation)
      if (item) underlag.set(operation.id, item)
      const link = rowsItWouldLink(operation)
      if (link) links.set(operation.id, link)
      const attest = attestItAsksFor(operation)
      if (attest) attests.set(operation.id, attest)
    }
    if (needs.size === 0 && accounts.size === 0 && underlag.size === 0 && links.size === 0 && attests.size === 0) return []

    const typeOf = new Map(operations.map((operation) => [operation.id, operation.operation_type as string]))
    const booked = await bookedElsewhere(supabase, companyId, needs, typeOf)
    const added = await accountsInChart(supabase, companyId, accounts)
    const underlagBooked = await underlagBookedElsewhere(supabase, companyId, underlag)
    const rowsLinked = await rowsLinkedElsewhere(supabase, companyId, links)
    const attestAnswered = await attestAnsweredElsewhere(supabase, companyId, attests)
    if (booked.length + added.length + underlagBooked.length + rowsLinked.length + attestAnswered.length === 0) return []

    const byId = new Map(operations.map((operation) => [operation.id, operation]))
    const closedIds: string[] = []
    for (const [ids, reason] of [
      [booked, HANDLED_ELSEWHERE_REASON],
      [added, ACCOUNT_EXISTS_REASON],
      [underlagBooked, UNDERLAG_BOOKED_REASON],
      [rowsLinked, ROWS_LINKED_REASON],
      [attestAnswered, ATTEST_ANSWERED_REASON],
    ] as const) {
      if (ids.length > 0) closedIds.push(...(await closeAs(supabase, companyId, ids, reason, byId)))
    }
    if (closedIds.length > 0) log.info('closed proposals whose work was done another way', { companyId, count: closedIds.length })
    return closedIds
  } catch (err) {
    log.warn('handled proposals not closed', { companyId, error: err instanceof Error ? err.message : String(err) })
    return []
  }
}
