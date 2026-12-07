/**
 * How a row of arsredovisning_submissions (core schema, written by the
 * bolagsverket extension) is read: which handlings are the årsredovisning,
 * and which statuses mean Bolagsverket still holds the filing open. The
 * extension's guard against a second filing and the årsredovisning status
 * read (status-service.ts) read them from here, so both agree.
 */

/**
 * The two handling types an årsredovisning goes up as (API 2.1 Handling.typ).
 * The revisionsberättelse filed on its own afterwards is the third,
 * 'revisionsberattelse'.
 */
export const ARSREDOVISNING_HANDLING_TYPES = ['arsredovisning_komplett', 'arsredovisning_kompletteras'] as const

/** Statuses that mean "Bolagsverket currently holds an open filing for this period". */
export const ACTIVE_SUBMISSION_STATUSES = ['sending', 'uploaded', 'unknown', 'inkommen', 'forelagd', 'komplettering'] as const
