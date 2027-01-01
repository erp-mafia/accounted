/**
 * Pure aggregation helpers for the byrå cockpit client list (WL-14).
 *
 * The fetch layer (lib/clients/fetch-client-overview.ts) runs a handful of
 * grouped queries across all client companies; everything that can be
 * computed without I/O lives here so it is unit-testable: per-company
 * counting, next-deadline selection with the 14-day ACTION_NEEDED semantics
 * from lib/deadlines/status-engine.ts, and the urgency sort (overdue
 * deadlines first, then largest unbooked pile).
 */

import {
  ACTION_NEEDED_THRESHOLD_DAYS,
  daysUntilDeadline,
} from '@/lib/deadlines/status-engine'
import type { CompanySwitchState } from '@/lib/bank-feed/switch-campaign'
import { compareCustomerNumbers } from '@/lib/customers/sort'
import type { AttestQueues } from '@/lib/supplier-invoices/attest-queues'

export type DeadlineUrgency = 'overdue' | 'action_needed' | 'upcoming'

export interface ClientDeadline {
  title: string
  dueDate: string
  taxDeadlineType: string | null
  urgency: DeadlineUrgency
}

/**
 * Where a client stands in the Enable Banking to Open Payments switch, as the
 * cockpit column shows it: pending (byt senast), stopped (the deadline has
 * passed with the switch not made), uncovered (banks Open Payments does not
 * reach: file import), done (switched, or connected anew).
 */
export type ClientBankSwitchState = 'pending' | 'stopped' | 'uncovered' | 'done'

export interface ClientBankSwitch {
  state: ClientBankSwitchState
  /** The campaign deadline (ISO date). */
  deadline: string
  daysLeft: number
  /** The banks still to switch (pending, stopped) or unreachable (uncovered); empty when done. */
  banks: string[]
}

/**
 * The cockpit's view of a company's campaign state (lib/bank-feed/
 * switch-campaign.ts). Null when the company never had a bank feed to
 * switch: no Enable Banking row left and no Open Payments connection, which
 * the column shows as a dash rather than a false "done".
 */
export function clientBankSwitchFrom(state: CompanySwitchState | null | undefined): ClientBankSwitch | null {
  if (!state) return null
  if (state.pending.length > 0) {
    return { state: state.passed ? 'stopped' : 'pending', deadline: state.deadline, daysLeft: state.days_left, banks: state.pending.map((p) => p.bank_name) }
  }
  if (state.uncovered.length > 0) {
    return { state: 'uncovered', deadline: state.deadline, daysLeft: state.days_left, banks: state.uncovered.map((u) => u.bank_name) }
  }
  if (state.open_payments > 0) return { state: 'done', deadline: state.deadline, daysLeft: state.days_left, banks: [] }
  return null
}

export interface ClientOverviewRow {
  companyId: string
  name: string
  orgNumber: string | null
  /** The byrå's own customer number for the client (companies.byra_client_number); null when unset. */
  clientNumber: string | null
  /** The byrå marks the client as a year-end client, årskund (companies.byra_annual_client); null when it could not be read. */
  annualClient: boolean | null
  /** Canonical "att bokföra" count (lib/worklist book_transaction predicate). */
  unbookedCount: number
  /** Unconsumed inbox documents (lib/worklist inbox_document predicate). */
  inboxCount: number
  nextDeadline: ClientDeadline | null
  /** Latest posted verifikat date; null = nothing booked yet. */
  lastBookedDate: string | null
  /**
   * The client's state in the bank connection switch campaign. Only present
   * when the fetch layer was asked for it and the campaign is on (the byrå
   * cockpit); null for a client the campaign does not apply to or that never
   * had a bank feed.
   */
  bankSwitch?: ClientBankSwitch | null
  /**
   * The client's attest queues (lib/supplier-invoices/attest-queues.ts):
   * invoices waiting for the client's attest and the ones ready to pay.
   * Only present when the fetch layer was asked for them (the byrå client
   * list); null for a client without an attest step (no policy, policy off,
   * kontantmetoden), which the columns show as a dash.
   */
  attest?: AttestQueues | null
  /**
   * Open deadlines sorted by due date (at most DEADLINES_PER_COMPANY_CAP).
   * Only present when the fetch layer was asked for them (portfolio reads
   * filter on a deadline KIND, which nextDeadline alone cannot answer); the
   * byrå cockpit payload does not carry them.
   */
  deadlines?: ClientDeadline[]
}

/** Count rows per company_id from a flat grouped-query result. */
export function countByCompany(rows: Array<{ company_id: string }>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    counts.set(row.company_id, (counts.get(row.company_id) ?? 0) + 1)
  }
  return counts
}

export interface DeadlineRowInput {
  company_id: string
  title: string
  due_date: string
  tax_deadline_type: string | null
  status: string
}

/**
 * Deadline urgency per the status engine: `overdue` status (or a passed due
 * date the cron has not swept yet) flags overdue; within the 14-day
 * ACTION_NEEDED window flags action_needed; everything else is upcoming.
 * Computing from the due date as well as the stored status keeps the cockpit
 * honest between cron runs.
 */
export function deadlineUrgency(row: Pick<DeadlineRowInput, 'due_date' | 'status'>): DeadlineUrgency {
  const days = daysUntilDeadline(row.due_date)
  if (row.status === 'overdue' || days < 0) return 'overdue'
  if (row.status === 'action_needed' || days <= ACTION_NEEDED_THRESHOLD_DAYS) {
    return 'action_needed'
  }
  return 'upcoming'
}

/**
 * Pick each company's next deadline (earliest due date) from a flat list of
 * open deadlines. Input does not need to be pre-sorted.
 */
export function pickNextDeadlines(rows: DeadlineRowInput[]): Map<string, ClientDeadline> {
  const next = new Map<string, { dueDate: string; row: DeadlineRowInput }>()
  for (const row of rows) {
    const current = next.get(row.company_id)
    if (!current || row.due_date < current.dueDate) {
      next.set(row.company_id, { dueDate: row.due_date, row })
    }
  }
  const result = new Map<string, ClientDeadline>()
  for (const [companyId, { row }] of next) {
    result.set(companyId, toClientDeadline(row))
  }
  return result
}

function toClientDeadline(row: DeadlineRowInput): ClientDeadline {
  return {
    title: row.title,
    dueDate: row.due_date,
    taxDeadlineType: row.tax_deadline_type,
    urgency: deadlineUrgency(row),
  }
}

/** Open deadlines kept per company on a portfolio row (earliest first). */
export const DEADLINES_PER_COMPANY_CAP = 10

/**
 * Group a flat list of open deadlines per company, earliest due date first
 * (title breaks ties so the order is stable), capped per company. Input does
 * not need to be pre-sorted. Feeds the portfolio deadline-kind filter, which
 * needs more than the single earliest deadline pickNextDeadlines returns.
 */
export function groupDeadlinesByCompany(
  rows: DeadlineRowInput[],
  cap: number = DEADLINES_PER_COMPANY_CAP,
): Map<string, ClientDeadline[]> {
  const grouped = new Map<string, DeadlineRowInput[]>()
  for (const row of rows) {
    const list = grouped.get(row.company_id)
    if (list) list.push(row)
    else grouped.set(row.company_id, [row])
  }
  const result = new Map<string, ClientDeadline[]>()
  for (const [companyId, list] of grouped) {
    const sorted = [...list].sort(
      (a, b) => a.due_date.localeCompare(b.due_date) || a.title.localeCompare(b.title, 'sv'),
    )
    result.set(companyId, sorted.slice(0, cap).map(toClientDeadline))
  }
  return result
}

/**
 * Urgency sort per the WL-14 resolution: companies with an OVERDUE deadline
 * first (earliest due date wins within the band), then everyone else by
 * unbooked count descending. Name is the stable tie-break so the list does
 * not jitter between renders.
 */
export function sortClientRows(rows: ClientOverviewRow[]): ClientOverviewRow[] {
  return [...rows].sort((a, b) => {
    const aOverdue = a.nextDeadline?.urgency === 'overdue'
    const bOverdue = b.nextDeadline?.urgency === 'overdue'
    if (aOverdue !== bOverdue) return aOverdue ? -1 : 1
    if (aOverdue && bOverdue) {
      const byDue = a.nextDeadline!.dueDate.localeCompare(b.nextDeadline!.dueDate)
      if (byDue !== 0) return byDue
    }
    if (a.unbookedCount !== b.unbookedCount) return b.unbookedCount - a.unbookedCount
    return byName(a, b)
  })
}

function byName(a: ClientOverviewRow, b: ClientOverviewRow): number {
  return a.name.localeCompare(b.name, 'sv')
}

/**
 * The orders the client list offers above the table: urgency (the default,
 * sortClientRows), the byrå's own customer number, or name. The choice is the
 * person's, kept in ui_state.client_sort.
 */
export const CLIENT_SORTS = ['urgent', 'client_number', 'name'] as const
export type ClientSort = (typeof CLIENT_SORTS)[number]
export const DEFAULT_CLIENT_SORT: ClientSort = 'urgent'

/** A stored choice this build knows, else the default. */
export function readClientSort(value: unknown): ClientSort {
  return (CLIENT_SORTS as readonly unknown[]).includes(value) ? (value as ClientSort) : DEFAULT_CLIENT_SORT
}

/**
 * The client list in the chosen order. By customer number the numbers collate
 * as numbers ('2' before '10', '01' before '10'), the way the customer register
 * reads its Kundnr (compareCustomerNumbers), so a byrå that numbers its clients
 * in groups sees the groups together; clients without a number come last.
 * Name breaks every tie, so the list does not jitter between renders.
 */
export function sortClientRowsBy(rows: ClientOverviewRow[], sort: ClientSort): ClientOverviewRow[] {
  if (sort === 'urgent') return sortClientRows(rows)
  if (sort === 'name') return [...rows].sort(byName)
  return [...rows].sort((a, b) => compareCustomerNumbers(a.clientNumber, b.clientNumber) || byName(a, b))
}

/** Case-insensitive free-text filter on name, the byrå's customer number and org number. */
export function filterClientRows(rows: ClientOverviewRow[], query: string): ClientOverviewRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return rows
  const qDigits = q.replace(/[^0-9]/g, '')
  return rows.filter((row) => {
    if (row.name.toLowerCase().includes(q)) return true
    if (row.clientNumber?.toLowerCase().includes(q)) return true
    const org = row.orgNumber ?? ''
    if (org.toLowerCase().includes(q)) return true
    // "5560-1257" should match "5560125790": compare digits to digits.
    return qDigits.length > 0 && org.replace(/[^0-9]/g, '').includes(qDigits)
  })
}
