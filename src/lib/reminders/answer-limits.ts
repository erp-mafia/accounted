import { addDaysIso } from '@/lib/dates/iso'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import type { ReminderResponseType } from '@/types'

/** What a customer may answer to a reminder, and how long their note may be. Client-safe. */
export const REMINDER_ANSWER_ACTIONS = ['marked_paid', 'will_pay', 'disputed'] as const satisfies readonly ReminderResponseType[]

/** Matches the invoice_reminders_response_note_length CHECK (migration 20261027120000). */
export const REMINDER_ANSWER_NOTE_MAX = 1000

/**
 * How far ahead a customer may say they pay: the next reminder waits for the
 * day, so a day far off would silence the reminders. Needing longer than
 * this is something to agree with the company.
 */
export const REMINDER_PROMISE_MAX_DAYS = 30

/** The days a customer may choose between: today and REMINDER_PROMISE_MAX_DAYS ahead (Europe/Stockholm days). */
export function promiseWindow(today: string): { min: string; max: string } {
  return { min: today, max: addDaysIso(today, REMINDER_PROMISE_MAX_DAYS) }
}

/** Whether `value` is a real day (YYYY-MM-DD) inside the window. */
export function isPromiseDay(value: unknown, today: string): value is string {
  const { min, max } = promiseWindow(today)
  return typeof value === 'string' && isSaneDateString(value) && value >= min && value <= max
}
