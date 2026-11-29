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
 * Nothing here decides what a match is. The matcher's own candidate read
 * (fetchUnlinkedGLLines) names, per cash account, the posted verifikat no row
 * of that account holds; the run keeps the typed ones (a source type a person
 * or an agent types the lines of) and the second legs (linked_elsewhere: rows
 * of its other bank accounts hold it, none of this one does), dated within
 * the reach of the date rule of an open row on the account. For each it asks
 * exactly what a rättelse door asks (linkOpenBankRowsToCorrectedVoucher): the
 * matcher over that verifikat's own window, with the unattended floor and the
 * rival rule. Same amount on the same date with nothing rivalling it links,
 * with its behandlingshistorik row and its event, and can be undone with
 * koppla bort (unlinkReconciliation); a date a few days off becomes a
 * suggestion; a verifikat somebody once unlinked from a bank row is left to a
 * person.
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
import { fetchUnlinkedGLLines, MATCH_DATE_RANGE_DAYS, unlinkReconciliation, type UnlinkedGLLine } from './bank-reconciliation'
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

interface OpenRow {
  cash_account_id: string | null
  date: string
  currency: string | null
}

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
  /** Bank rows given the verifikat as a suggestion (a date a few days off). */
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
  const openRows = await fetchAllRows<OpenRow>(({ from, to }) =>
    supabase
      .from('open_bank_rows')
      .select('cash_account_id, date, currency')
      .eq('company_id', companyId)
      .order('id')
      .range(from, to),
  )
  if (openRows.length === 0) return
  summary.companies_with_open_rows++

  // The days each account has open rows on. A row with no cash account is
  // the primary account's when the currencies agree, as the matcher scopes it.
  const daysByAccount = new Map<string, Set<string>>()
  const primary = accounts.find((account) => account.is_primary)
  for (const row of openRows) {
    const account = row.cash_account_id
      ? accounts.find((a) => a.id === row.cash_account_id)
      : primary && (primary.currency ?? 'SEK') === (row.currency ?? 'SEK')
        ? primary
        : undefined
    if (!account) continue
    daysByAccount.set(account.id, (daysByAccount.get(account.id) ?? new Set()).add(row.date))
  }

  // The verifikat no row of an account holds, near enough an open row on it
  // for the matcher to reach: the matcher's own candidate read.
  const candidates = new Map<string, { secondLeg: boolean }>()
  for (const account of accounts) {
    const days = daysByAccount.get(account.id)
    if (!days) continue
    const sorted = [...days].sort()
    const lines = await fetchUnlinkedGLLines(
      supabase,
      companyId,
      account.ledger_account,
      addDaysIso(sorted[0], -MATCH_DATE_RANGE_DAYS),
      addDaysIso(sorted[sorted.length - 1], MATCH_DATE_RANGE_DAYS),
    )
    for (const line of lines) {
      if (!repairs(line) || !withinReach(line.entry_date, days)) continue
      const known = candidates.get(line.journal_entry_id)
      candidates.set(line.journal_entry_id, { secondLeg: (known?.secondLeg ?? false) || isSecondLeg(line) })
    }
  }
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
    if (met.linked === 0) continue
    summary.linked += met.linked
    await recordLinks(supabase, companyId, entry, before, correlationId, log, summary)
  }
}

/** Whether a verifikat dated `entryDate` reaches a row on one of `days` (the matcher's date rule). */
function withinReach(entryDate: string, days: ReadonlySet<string>): boolean {
  for (let offset = -MATCH_DATE_RANGE_DAYS; offset <= MATCH_DATE_RANGE_DAYS; offset++) {
    if (days.has(addDaysIso(entryDate, offset))) return true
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
  correlationId: string,
  log: Logger,
  summary: BankRowLinkRepairSummary,
): Promise<void> {
  let after: Map<string, string | null>
  try {
    after = await rowsHolding(supabase, companyId, entry.id)
  } catch (err) {
    summary.unrecorded++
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
  payload: { journal_entry_id?: string; reconciliation_method?: string | null; user_id?: string }
}

/**
 * Take back what the named repair runs linked: every row that still carries
 * the link a run recorded is unlinked through koppla bort
 * (unlinkReconciliation), with its behandlingshistorik row; a row somebody
 * changed since is left as it is. Running it twice unlinks nothing more, and
 * with no run named it reads nothing.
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
            .select('company_id, aggregate_id, correlation_id, payload')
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
