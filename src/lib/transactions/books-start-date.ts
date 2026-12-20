/**
 * The Inkorg's start step, its pure half (the reads and the write are in
 * lib/transactions/books-start-rows.ts).
 *
 * A company that connects its bank before it has booked anything here meets
 * months of bank history in the Inkorg. Instead of that list it is asked
 * once where its books here begin: the books from the previous system
 * (an SIE import), a day from which everything is booked here (the rows
 * before it are set aside), or all of it here.
 */
import { addDaysIso } from '@/lib/dates/iso'
import { isSaneDateString } from '@/lib/invariants/iso-date'

/** What the step's read answers (GET /api/transactions/books-start). */
export interface StartStep {
  show: boolean
  /** The open bank rows that wait (feed rows left out); 0 when the step does not show. */
  count: number
  first_date: string | null
  last_date: string | null
}

/** How far back the oldest open bank row must reach for the step to ask. */
export const START_STEP_HISTORY_DAYS = 60

export interface StartStepFacts {
  /** This person answered the step for this company (user_preferences.ui_state). */
  answered: boolean
  /** The company has a verifikat of its own (lib/bookkeeping/own-entries.ts). */
  ownVerifikat: boolean
  /** The previous system's books are imported (sie-import-in-place.ts whereMigrationImportInPlace). */
  previousSystemBooks: boolean
  /** The date of the oldest open bank row that is not a feed row; null without one. */
  firstOpenDate: string | null
}

/**
 * Whether the step shows: unanswered, nothing booked here, no imported books,
 * and an open bank row dated more than START_STEP_HISTORY_DAYS days back.
 */
export function startStepShows(facts: StartStepFacts, today: string): boolean {
  if (facts.answered || facts.ownVerifikat || facts.previousSystemBooks || !facts.firstOpenDate) return false
  return facts.firstOpenDate < addDaysIso(today, -START_STEP_HISTORY_DAYS)
}

/** The start the step proposes: the first day of today's month. */
export function defaultBooksStart(today: string): string {
  return `${today.slice(0, 7)}-01`
}

/** What is wrong with a start date: not a real date, or later than today. Null when it can be used. */
export function booksStartDateIssue(date: string, today: string): 'invalid' | 'after_today' | null {
  if (!isSaneDateString(date)) return 'invalid'
  return date > today ? 'after_today' : null
}

/** The last day whose rows are set aside for a start: the day before it. */
export function lastDayBeforeStart(startDate: string): string {
  return addDaysIso(startDate, -1)
}
