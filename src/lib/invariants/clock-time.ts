/**
 * A time on the clock: `HH:MM`, or `HH:MM:SS` where the source has seconds.
 *
 * ## The rule
 *
 * 00:00 to 24:00, two digits each. 24:00 is the end of the day, as in a shift
 * from 16:00 to 24:00, and is stored as written.
 *
 * ## Why it is centralised
 *
 * `/^\d{2}:\d{2}(:\d{2})?$/` was written at two doors to the same column and
 * let 25:00 and 12:60 through. A dry run then answered that the day would be
 * stored, and the real call failed in Postgres (22008) as a server error.
 */

/** `HH:MM` or `HH:MM:SS`, from 00:00 to 24:00. */
export const CLOCK_TIME_RE = /^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?|24:00(?::00)?)$/

/** Canonical validation error message. */
export const CLOCK_TIME_MESSAGE = 'Expected a time as HH:MM or HH:MM:SS, from 00:00 to 24:00'

/** True when the input is a time on the clock. */
export function isClockTime(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && CLOCK_TIME_RE.test(raw)
}
