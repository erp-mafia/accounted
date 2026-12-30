import { addDaysIso } from '@/lib/dates/iso'

/**
 * How long the booking of an affärshändelse may wait: 50 days after the end of
 * its month (BFNAR 2013:2 p. 3.6). A small company may have longer (p. 3.7 to
 * 3.9), which the books cannot tell.
 */
export const BOOKING_DEADLINE_DAYS_AFTER_MONTH = 50

/** The last day an affärshändelse dated `date` may be booked. */
export function bookingDeadline(date: string): string {
  const nextMonthFirst = addDaysIso(`${date.slice(0, 7)}-28`, 4).slice(0, 7) + '-01'
  return addDaysIso(addDaysIso(nextMonthFirst, -1), BOOKING_DEADLINE_DAYS_AFTER_MONTH)
}
