import { isOwedInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import type { InvoiceDeliveryProviderStatus, ReminderResponseType } from '@/types'
import type { DeliveryEvidence } from '@/lib/collections/eligibility'
import { addDaysIso, todayIsoStockholm, isPastDue } from '@/lib/dates/iso'

/**
 * Whether one invoice gets a reminder today, and at which level (accounted#104).
 * Pure: the facts come in, a decision comes out, nothing is read or sent.
 *
 * The old sender (removed 2026-10-12) took status sent/overdue as proof that
 * an invoice was unpaid, reminded imported history and could open with the
 * final notice. Here:
 *
 * - Owed is the printed amount less what the customer paid (the collections
 *   claim), from the due date in Europe/Stockholm, never from status alone.
 *   The bank check is not here: it reads the bank, so the sender runs it
 *   after this says remind (dispatch.ts), and before every send.
 * - Only an invoice dated on or after the day the company turned reminders
 *   on, that reached the customer from Accounted, joins the ladder by
 *   itself. Anything older or imported is reminded only when a person picks
 *   it, and once one of our reminders went out it follows the ladder.
 * - Level 1 first, one level per decision, and a level waits both for its
 *   day after the due date and for the gap the schedule gives it after the
 *   previous reminder, so a picked old invoice never gets level 2 the next
 *   morning.
 * - Anything a customer or a provider told us stops the ladder: an answer to
 *   a reminder, a bounce, a send whose outcome is unknown. The one answer that
 *   only pauses it is a day the customer pays by: the next level waits until
 *   that day and PROMISE_GRACE_DAYS have passed, and is never sent earlier
 *   than the schedule gives. A send the
 *   provider refused (nothing went out) does not: its level is due again,
 *   and the sender tries the same row once more (dispatch.ts).
 * - Automatic sending sends only for an invoice issued and delivered from
 *   Accounted (sendsAutomatically): a picked imported or undelivered invoice
 *   follows the ladder, but each later level waits for a person.
 */

export const REMINDER_LEVELS = [1, 2, 3] as const
export type ReminderLevel = (typeof REMINDER_LEVELS)[number]

/** Days after the due date for level 1, 2 and 3 (the company_settings defaults). */
export const DEFAULT_REMINDER_DAYS = [15, 30, 45] as const

/**
 * Days after the day a customer said they pay by before the next level may
 * go: a payment made that day reaches the payee's bank the next banking day,
 * over a weekend three days later, and is in the books once it has synced.
 */
export const PROMISE_GRACE_DAYS = 3

export interface ReminderSchedule {
  /** Days after the due date for level 1, 2 and 3; strictly increasing, 1 to 365. */
  days: readonly [number, number, number]
}

/**
 * The company's schedule, or the defaults when the stored days are not a
 * strictly increasing 1 to 365 (the table refuses that too; rows written
 * before the constraint, or a partial read, fall back rather than misfire).
 */
export function reminderSchedule(settings: {
  reminder_days_level_1?: number | null
  reminder_days_level_2?: number | null
  reminder_days_level_3?: number | null
}): ReminderSchedule {
  const days = [settings.reminder_days_level_1, settings.reminder_days_level_2, settings.reminder_days_level_3]
  const valid =
    days.every((d) => typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 365) &&
    (days[0] as number) < (days[1] as number) &&
    (days[1] as number) < (days[2] as number)
  return { days: valid ? (days as [number, number, number]) : [...DEFAULT_REMINDER_DAYS] }
}

/** One reminder already on record for the invoice (invoice_reminders). */
export interface ReminderHistoryEntry {
  level: ReminderLevel
  status: 'reserved' | 'sent' | 'failed'
  /** Day it was sent in Europe/Stockholm (YYYY-MM-DD), null unless sent. */
  sentOn: string | null
  providerStatus: InvoiceDeliveryProviderStatus | null
  responseType: ReminderResponseType | null
  /** The day the customer said they pay by (YYYY-MM-DD), with responseType will_pay. */
  promisedOn?: string | null
  /** Written by the old sender (no mode): history, never a step of this ladder. */
  legacy: boolean
  /**
   * Failed rows: the reminder may have gone out (a provider without an
   * answer, a send interrupted before it was recorded). false: the provider
   * refused it and nothing went out. Absent on a failed row reads as unknown.
   */
  outcomeUnknown?: boolean
}

/** What the decision needs to know about the invoice and its customer. */
export interface ReminderInvoiceFacts {
  /** invoice for a customer invoice of our own; credit notes, quotes and the like are 'other'. */
  kind: 'invoice' | 'other'
  status: string
  /** YYYY-MM-DD */
  invoiceDate: string
  /** YYYY-MM-DD */
  dueDate: string
  /** What the customer still owes of the printed amount (collectionClaim().remaining). */
  remaining: number
  /** A credit note against it that is not cancelled. */
  credited: boolean
  /** A credit note is issued against it and it is still owed: credited in part. */
  partlyCredited?: boolean
  /** Skatteverket refused a part of its ROT/RUT deduction (deductionRefused). */
  deductionRefused?: boolean
  delivery: DeliveryEvidence
  /** Came from another system (migration_source_records). */
  imported: boolean
  /** Bankgirot debits it (autogiro payer number on the invoice). */
  autogiro: boolean
  /** The customer's invoice email, or null when there is none to remind. */
  recipient: string | null
  /** customers.reminders_excluded: "Skicka aldrig påminnelser". */
  customerExcluded: boolean
  /** The collections provider pursues it, or the company is connected (reminder-guard.ts). */
  withCollections: boolean
}

export interface ReminderDecisionInput {
  /** Today in Europe/Stockholm (YYYY-MM-DD). */
  today: string
  schedule: ReminderSchedule
  /** company_settings.reminders_enabled_at (ISO timestamp), null while reminders are off. */
  enabledAt: string | null
  invoice: ReminderInvoiceFacts
  history: readonly ReminderHistoryEntry[]
  /** A person picked this invoice for a reminder now (the invoice page), not the daily run. */
  picked?: boolean
}

/** Why an invoice gets no reminder today. Each is a sentence in the batch view (reminders.skip_*). */
export const REMINDER_SKIP_REASONS = [
  'not_invoice',
  'credited',
  'partly_credited',
  'not_sent',
  'deduction_refused',
  'paid',
  'not_overdue',
  'collections',
  'customer_excluded',
  'autogiro',
  'no_email',
  'response',
  'promised',
  'in_flight',
  'send_failed',
  'undelivered',
  'earlier_reminders',
  'imported',
  'not_delivered',
  'before_enabled',
  'not_due',
  'complete',
] as const
export type ReminderSkipReason = (typeof REMINDER_SKIP_REASONS)[number]

export type ReminderDecision =
  | { kind: 'remind'; level: ReminderLevel }
  /** `nextOn` (YYYY-MM-DD) for not_due and promised: the day the next level falls due. */
  | { kind: 'skip'; reason: ReminderSkipReason; nextOn?: string }

/** Provider outcomes that mean the reminder did not reach the customer. */
const UNDELIVERED = new Set<InvoiceDeliveryProviderStatus>(['bounced', 'complained', 'failed', 'suppressed'])

/**
 * Whether automatic sending may send this invoice's reminder: issued in
 * Accounted (not imported) and delivered from it, the invoices that join the
 * ladder by themselves. Any other invoice is reminded only with a person's
 * approval, whatever level it is on.
 */
export function sendsAutomatically(invoice: Pick<ReminderInvoiceFacts, 'imported' | 'delivery'>): boolean {
  return !invoice.imported && invoice.delivery === 'delivered'
}

function skip(reason: ReminderSkipReason, nextOn?: string): ReminderDecision {
  return nextOn ? { kind: 'skip', reason, nextOn } : { kind: 'skip', reason }
}

export function decideReminder(input: ReminderDecisionInput): ReminderDecision {
  const { invoice, history, today, schedule } = input

  // Owed, issued and overdue.
  if (invoice.kind !== 'invoice') return skip('not_invoice')
  // A partly credited invoice: the reminder's amount (the printed amount less
  // what was paid) would not count the credit, so none is sent yet.
  if (invoice.credited) return skip(invoice.partlyCredited ? 'partly_credited' : 'credited')
  if (!isOwedInvoiceStatus(invoice.status)) return skip(invoice.status === 'paid' ? 'paid' : 'not_sent')
  // A refused deduction is the customer's to pay, but the reminder's amount
  // does not count it (nothing is left of the printed amount once the customer
  // paid it), so none is sent yet. Debt collection stops on the same.
  if (invoice.deductionRefused) return skip('deduction_refused')
  if (invoice.remaining <= 0) return skip('paid')
  if (!isPastDue(invoice.dueDate, today)) return skip('not_overdue')

  // Someone else reminds, or nobody may.
  if (invoice.withCollections) return skip('collections')
  if (invoice.customerExcluded) return skip('customer_excluded')
  if (invoice.autogiro) return skip('autogiro')
  if (!invoice.recipient) return skip('no_email')

  // What the customer and the provider told us.
  // A day to pay by only pauses the ladder (below); without the day it stops it like any answer.
  if (history.some((h) => h.responseType !== null && !(h.responseType === 'will_pay' && h.promisedOn))) return skip('response')
  if (history.some((h) => h.status === 'reserved')) return skip('in_flight')
  if (history.some((h) => h.status === 'failed' && h.outcomeUnknown !== false)) return skip('send_failed')
  if (history.some((h) => h.providerStatus !== null && UNDELIVERED.has(h.providerStatus))) return skip('undelivered')

  const sent = history.filter((h) => h.status === 'sent')
  // The old sender's reminders hold the levels they used (one row per
  // invoice and level): a person decides what such an invoice gets next.
  if (sent.some((h) => h.legacy)) return skip('earlier_reminders')

  // Joining the ladder: by itself only when dated after the company turned
  // reminders on and delivered from Accounted; otherwise a person picks it.
  const inLadder = sent.length > 0
  if (!inLadder && !input.picked) {
    if (invoice.imported || invoice.delivery === 'no_history') return skip('imported')
    if (invoice.delivery === 'not_delivered') return skip('not_delivered')
    const enabledOn = input.enabledAt ? todayIsoStockholm(new Date(input.enabledAt)) : null
    if (!enabledOn || invoice.invoiceDate < enabledOn) return skip('before_enabled')
  }

  const highest = sent.reduce((max, h) => Math.max(max, h.level), 0)
  if (highest >= REMINDER_LEVELS.length) return skip('complete')
  const next = (highest + 1) as ReminderLevel

  // A picked invoice gets level 1 now; every later level waits as usual.
  if (input.picked && next === 1) return { kind: 'remind', level: 1 }

  let nextOn = addDaysIso(invoice.dueDate, schedule.days[next - 1])
  const lastSentOn = sent.map((h) => h.sentOn).filter((d): d is string => d !== null).sort().at(-1)
  if (next > 1 && lastSentOn) {
    const afterGap = addDaysIso(lastSentOn, schedule.days[next - 1] - schedule.days[next - 2])
    if (afterGap > nextOn) nextOn = afterGap
  }
  const promisedOn = history.map((h) => h.promisedOn).filter((d): d is string => !!d).sort().at(-1)
  const afterPromise = promisedOn ? addDaysIso(promisedOn, PROMISE_GRACE_DAYS) : null
  if (afterPromise && afterPromise > nextOn && today < afterPromise) return skip('promised', afterPromise)
  if (today < nextOn) return skip('not_due', nextOn)
  return { kind: 'remind', level: next }
}
