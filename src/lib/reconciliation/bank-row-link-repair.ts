/**
 * A one-off repair: the bank rows left open beside the verifikat that books
 * them, from before the doors met them.
 *
 * Two kinds of rows stay under Att bokföra with Bokför beside the verifikat
 * that books them, inviting the same money to be booked twice:
 *   - a row the bank feed brought in before somebody typed its verifikat (by
 *     hand, an inbox underlag booked directly, a rättelse that gave a
 *     verifikat its bank line), from before the doors ran the matcher when
 *     they post (voucher-bank-link.ts, crm#1958);
 *   - the second leg of a verifikat on two bank-fed accounts (a transfer
 *     between own accounts, a card or a payout account): the row on the
 *     first account was linked, and the matcher's candidate read dropped the
 *     verifikat for the second account's row, until it asked per account.
 *
 * Nothing here decides what a match is. Per cash account, the matcher's own
 * reads name the open rows it scopes to the account (scopeTransactionsToAccount)
 * and the posted verifikat no row of the account holds (fetchUnlinkedGLLines);
 * the run keeps the typed ones (a source type a person or an agent types the
 * lines of) and the second legs (linked_elsewhere: rows of its other bank
 * accounts hold it, none of this one does) that the matcher's own score
 * (tryReconcileTransaction) pairs with an open row inside the date rule's
 * reach at the unattended floor. Only those can link, so a verifikat that
 * could at most become a suggestion is never handed over (the run of one
 * that is handed over may still leave a suggestion on another of its
 * accounts, as a door's run would). For each it asks exactly what a rättelse
 * door asks (linkOpenBankRowsToCorrectedVoucher): the matcher over that
 * verifikat's own window, with the floor and the rival rule. A pair that nothing rivals links,
 * with its behandlingshistorik row and its event, and can be undone with
 * koppla bort (unlinkReconciliation); a verifikat somebody once unlinked from
 * a bank row is left to a person.
 *
 * One correlation id for a run: every row it links gets a
 * BankTransactionStrandedRelinked event under it, with the verifikat and the
 * previous state, so the run can be found and taken back
 * (undoBankRowLinkRepair). Idempotent: a verifikat a run linked on an account
 * is held there and is no candidate on it for the next run, so a run that
 * stopped at its budget is finished by running it again.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { DASHBOARD_VOUCHER_SOURCE_TYPES } from '@/lib/api/schemas'
import type { RunBudget } from '@/lib/api/run-budget'
import { mapWithConcurrency } from '@/lib/concurrency'
import { addDaysIso } from '@/lib/dates/iso'
import type { Logger } from '@/lib/logger'
import { appendProcessingHistoryWithClient } from '@/lib/processing-history/append'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import {
  DEFAULT_UNATTENDED_CONFIDENCE_THRESHOLD,
  fetchUnlinkedGLLines,
  MATCH_DATE_RANGE_DAYS,
  scopeTransactionsToAccount,
  tryReconcileTransaction,
  unlinkReconciliation,
  type UnlinkedGLLine,
} from './bank-reconciliation'
import type { Transaction } from '@/types'
import { linkOpenBankRowsToCorrectedVoucher } from './voucher-bank-link'

/**
 * The verifikat whose lines a person or an agent typed: the voucher form's
 * and the API's (DASHBOARD_VOUCHER_SOURCE_TYPES), an inbox underlag booked
 * directly (inbox_item) and a storno rättelse's corrected verifikat
 * (correction). A verifikat another flow posts (an invoice payment, a salary,
 * an import) is met by that flow, unless it is a second leg.
 */
export const TYPED_VOUCHER_SOURCE_TYPES: readonly string[] = [...DASHBOARD_VOUCHER_SOURCE_TYPES, 'inbox_item', 'correction']

/** What marks this repair's events among the BankTransactionStrandedRelinked ones. */
export const BANK_ROW_LINK_REPAIR = 'bank-row-link-repair'

const REPAIR_EVENT_TYPE = 'BankTransactionStrandedRelinked'

/** Companies read side by side; one company's verifikat one at a time, since they can share rows. */
const COMPANIES_IN_FLIGHT = 4

interface CashAccountRow {
  id: string
  company_id: string
  ledger_account: string
  currency: string | null
  is_primary: boolean | null
}

/** An open row as the matcher scores it (tryReconcileTransaction). */
type OpenRow = Pick<Transaction, 'id' | 'date' | 'amount' | 'currency' | 'reference'>

export interface BankRowLinkRepairSummary {
  correlation_id: string
  /** False when the budget ran out: run it again, it starts over on what is left. */
  complete: boolean
  companies_with_open_rows: number
  /** Verifikat handed to the matcher. */
  candidates: number
  /** Of them, a second leg on at least one account. */
  second_legs: number
  /** Bank rows linked to the verifikat that books them. */
  linked: number
  /**
   * Candidates the matcher linked nothing for: a rival, a verifikat somebody
   * once unlinked or one settled against another, or a run that failed
   * (logged under the run's id). A rerun hands them over again.
   */
  left: number
  /** Bank rows given a verifikat as a suggestion by the matcher's run. */
  suggested: number
  /** Rows linked whose event could not be written: linked, but outside the undo. */
  unrecorded: number
  /** Companies whose reads failed: tried again by the next run. */
  failed_companies: number
}

/**
 * Whether the run hands the matcher this candidate line: a typed verifikat
 * or a second leg, and not one that bank slices settle in part (the matcher
 * lists those for a person). The matcher's read carries linked_elsewhere once
 * it asks per account (20261129103517); before that, no line is a second leg.
 */
function repairs(line: UnlinkedGLLine): boolean {
  if (line.remaining_amount != null) return false
  return isSecondLeg(line) || TYPED_VOUCHER_SOURCE_TYPES.includes(line.source_type)
}

function isSecondLeg(line: UnlinkedGLLine): boolean {
  return (line as { linked_elsewhere?: boolean | null }).linked_elsewhere === true
}

/**
 * Link the open bank rows left beside the verifikat that books them, through
 * the doors' own matcher, under one correlation id. Starts no company and no
 * verifikat after the budget. `companyIds` limits the run to those companies
 * (one company first, or a test); without it every company is repaired.
 */
export async function repairBankRowLinks(
  supabase: SupabaseClient,
  options: { correlationId: string; budget: RunBudget; log: Logger; companyIds?: readonly string[] },
): Promise<BankRowLinkRepairSummary> {
  const { correlationId, budget, log, companyIds } = options
  const summary: BankRowLinkRepairSummary = {
    correlation_id: correlationId,
    complete: true,
    companies_with_open_rows: 0,
    candidates: 0,
    second_legs: 0,
    linked: 0,
    left: 0,
    suggested: 0,
    unrecorded: 0,
    failed_companies: 0,
  }

  const accounts = await fetchAllRows<CashAccountRow>(({ from, to }) => {
    const query = supabase
      .from('cash_accounts')
      .select('id, company_id, ledger_account, currency, is_primary')
      .eq('enabled', true)
    return (companyIds ? query.in('company_id', [...companyIds]) : query).order('id').range(from, to)
  })
  const byCompany = new Map<string, CashAccountRow[]>()
  for (const account of accounts) byCompany.set(account.company_id, [...(byCompany.get(account.company_id) ?? []), account])

  await mapWithConcurrency([...byCompany], COMPANIES_IN_FLIGHT, async ([companyId, companyAccounts]) => {
    if (!budget.allows()) {
      summary.complete = false
      return
    }
    try {
      await repairCompany(supabase, companyId, companyAccounts, { correlationId, budget, log, summary })
    } catch (err) {
      summary.failed_companies++
      log.error('bank row link repair: a company failed; the next run tries it again', err as Error, { companyId })
    }
  })
  return summary
}

async function repairCompany(
  supabase: SupabaseClient,
  companyId: string,
  accounts: CashAccountRow[],
  run: { correlationId: string; budget: RunBudget; log: Logger; summary: BankRowLinkRepairSummary },
): Promise<void> {
  const { correlationId, budget, log, summary } = run
  // Per account: its open rows as the matcher scopes them, and the verifikat
  // no row of it holds over their span. A candidate is one the matcher's own
  // score pairs with an open row at the unattended floor.
  const candidates = new Map<string, { secondLeg: boolean }>()
  let withOpenRows = false
  for (const account of accounts) {
    const currency = account.currency ?? 'SEK'
    const rows = await fetchAllRows<OpenRow>(({ from, to }) => {
      let query = supabase
        .from('open_bank_rows')
        .select('id, date, amount, currency, reference')
        .eq('company_id', companyId)
        .is('journal_entry_id', null)
      query = scopeTransactionsToAccount(query, account.id, currency, Boolean(account.is_primary))
      return query.order('id').range(from, to)
    })
    if (rows.length === 0) continue
    withOpenRows = true
    const byDate = new Map<string, OpenRow[]>()
    for (const row of rows) byDate.set(row.date, [...(byDate.get(row.date) ?? []), row])
    const dates = [...byDate.keys()].sort()
    const lines = await fetchUnlinkedGLLines(
      supabase,
      companyId,
      account.ledger_account,
      addDaysIso(dates[0], -MATCH_DATE_RANGE_DAYS),
      addDaysIso(dates[dates.length - 1], MATCH_DATE_RANGE_DAYS),
    )
    for (const line of lines) {
      if (!repairs(line) || !canLink(line, byDate, currency)) continue
      const known = candidates.get(line.journal_entry_id)
      candidates.set(line.journal_entry_id, { secondLeg: (known?.secondLeg ?? false) || isSecondLeg(line) })
    }
  }
  if (withOpenRows) summary.companies_with_open_rows++
  if (candidates.size === 0) return

  // Who posted each one: the matcher runs as that person, as the door would have.
  const entries = await readInSlices<{ id: string; user_id: string }>([...candidates.keys()], (slice) =>
    supabase.from('journal_entries').select('id, user_id').eq('company_id', companyId).in('id', slice),
  )
  if (entries.error) throw new Error(entries.error.message)

  for (const entry of entries.data) {
    if (!budget.allows()) {
      summary.complete = false
      return
    }
    summary.candidates++
    if (candidates.get(entry.id)?.secondLeg) summary.second_legs++
    // A second leg is held by its first leg's row already: only the rows this
    // run links are its to record.
    const before = await rowsHolding(supabase, companyId, entry.id)
    const met = await linkOpenBankRowsToCorrectedVoucher(supabase, companyId, entry.user_id, entry.id, log)
    summary.suggested += met.suggested
    if (met.linked === 0) {
      summary.left++
      continue
    }
    summary.linked += met.linked
    await recordLinks(supabase, companyId, entry, before, met.linked, correlationId, log, summary)
  }
}

/**
 * Whether the matcher's own score pairs the line with an open row of its
 * account inside the date rule's reach at the unattended floor: the only
 * pairs a run can link. Rivals are the matcher's run to judge.
 */
function canLink(line: UnlinkedGLLine, byDate: ReadonlyMap<string, OpenRow[]>, currency: string): boolean {
  for (let offset = -MATCH_DATE_RANGE_DAYS; offset <= MATCH_DATE_RANGE_DAYS; offset++) {
    for (const row of byDate.get(addDaysIso(line.entry_date, offset)) ?? []) {
      const match = tryReconcileTransaction(row as Transaction, [line], currency)
      if (match && match.confidence >= DEFAULT_UNATTENDED_CONFIDENCE_THRESHOLD) return true
    }
  }
  return false
}

/** The bank rows whose pointer names the verifikat, and how each was linked. */
async function rowsHolding(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
): Promise<Map<string, string | null>> {
  const { data, error } = await supabase
    .from('transactions')
    .select('id, reconciliation_method')
    .eq('company_id', companyId)
    .eq('journal_entry_id', journalEntryId)
  if (error) throw new Error(error.message)
  return new Map((data ?? []).map((row: { id: string; reconciliation_method: string | null }) => [row.id, row.reconciliation_method]))
}

/** One event per row this run linked to the verifikat, under the run's correlation id. */
async function recordLinks(
  supabase: SupabaseClient,
  companyId: string,
  entry: { id: string; user_id: string },
  before: ReadonlyMap<string, string | null>,
  linked: number,
  correlationId: string,
  log: Logger,
  summary: BankRowLinkRepairSummary,
): Promise<void> {
  let after: Map<string, string | null>
  try {
    after = await rowsHolding(supabase, companyId, entry.id)
  } catch (err) {
    summary.unrecorded += linked
    log.error('bank row link repair: linked, but the rows could not be read for the record', err as Error, {
      companyId,
      journalEntryId: entry.id,
    })
    return
  }
  for (const [rowId, method] of after) {
    if (before.has(rowId)) continue
    try {
      await appendProcessingHistoryWithClient(supabase, {
        companyId,
        correlationId,
        aggregateType: 'BankTransaction',
        aggregateId: rowId,
        eventType: REPAIR_EVENT_TYPE,
        payload: {
          repair: BANK_ROW_LINK_REPAIR,
          journal_entry_id: entry.id,
          reconciliation_method: method,
          user_id: entry.user_id,
          previous: { journal_entry_id: null, reconciliation_method: null },
        },
        actor: { type: 'cron', id: correlationId, label: BANK_ROW_LINK_REPAIR },
        occurredAt: new Date(),
      })
    } catch (err) {
      summary.unrecorded++
      log.error('bank row link repair: linked, but its event was not written', err as Error, {
        companyId,
        transactionId: rowId,
        journalEntryId: entry.id,
      })
    }
  }
}

export interface BankRowLinkRepairUndoSummary {
  correlation_ids: string[]
  /** Links the runs recorded. */
  recorded: number
  /** Rows unlinked again (koppla bort). */
  unlinked: number
  /** Rows that no longer carry the run's link (somebody changed them since): left as they are. */
  changed_since: number
  failed: number
  complete: boolean
}

interface RepairEvent {
  company_id: string
  aggregate_id: string
  correlation_id: string
  occurred_at: string
  payload: { journal_entry_id?: string; reconciliation_method?: string | null; user_id?: string }
}

/**
 * Take back what the named repair runs linked: every row that still carries
 * the link a run recorded is unlinked through koppla bort
 * (unlinkReconciliation), with its behandlingshistorik row. A row somebody
 * changed since is left as it is, and so is a row unlinked since the run: if
 * it carries the same link again, a person or a later run made it. Running
 * it twice unlinks nothing more, and with no run named it reads nothing.
 *
 * What it does not take back: what a link set off (the bank texts it taught,
 * the transaction.reconciled event already sent), and the koppla-bort row it
 * writes stays, as every koppla bort's does, so those verifikat are left to a
 * person from then on.
 */
export async function undoBankRowLinkRepair(
  supabase: SupabaseClient,
  options: { correlationIds: readonly string[]; budget: RunBudget; log: Logger },
): Promise<BankRowLinkRepairUndoSummary> {
  const { correlationIds, budget, log } = options
  const events =
    correlationIds.length === 0
      ? []
      : await fetchAllRows<RepairEvent>(({ from, to }) =>
          supabase
            .from('processing_history')
            .select('company_id, aggregate_id, correlation_id, occurred_at, payload')
            .eq('event_type', REPAIR_EVENT_TYPE)
            .eq('payload->>repair', BANK_ROW_LINK_REPAIR)
            .in('correlation_id', [...correlationIds])
            .order('seq')
            .range(from, to),
        )
  const summary: BankRowLinkRepairUndoSummary = {
    correlation_ids: [...correlationIds],
    recorded: events.length,
    unlinked: 0,
    changed_since: 0,
    failed: 0,
    complete: true,
  }
  for (const event of events) {
    if (!budget.allows()) {
      summary.complete = false
      break
    }
    const { journal_entry_id: entryId, reconciliation_method: method, user_id: userId } = event.payload
    const { data: row, error } = await supabase
      .from('transactions')
      .select('id, journal_entry_id, reconciliation_method')
      .eq('company_id', event.company_id)
      .eq('id', event.aggregate_id)
      .maybeSingle()
    if (error) {
      summary.failed++
      log.error('bank row link repair undo: a row could not be read', new Error(error.message), {
        companyId: event.company_id,
        transactionId: event.aggregate_id,
      })
      continue
    }
    if (!row || !entryId || !userId || row.journal_entry_id !== entryId || row.reconciliation_method !== method) {
      summary.changed_since++
      continue
    }
    // Unlinked since the run: the same link now is somebody else's.
    const { data: unlinkedSince, error: historyError } = await supabase
      .from('payment_match_log')
      .select('id')
      .eq('transaction_id', event.aggregate_id)
      .eq('action', 'unmatched')
      .gt('created_at', event.occurred_at)
      .limit(1)
    if (historyError) {
      summary.failed++
      log.error('bank row link repair undo: the row\'s history could not be read', new Error(historyError.message), {
        companyId: event.company_id,
        transactionId: event.aggregate_id,
      })
      continue
    }
    if ((unlinkedSince ?? []).length > 0) {
      summary.changed_since++
      continue
    }
    const undone = await unlinkReconciliation(supabase, event.company_id, event.aggregate_id, userId)
    if (undone.success) summary.unlinked++
    else {
      summary.failed++
      log.error('bank row link repair undo: koppla bort refused', new Error(undone.error ?? 'unlink failed'), {
        companyId: event.company_id,
        transactionId: event.aggregate_id,
        code: undone.code,
      })
    }
  }
  return summary
}
