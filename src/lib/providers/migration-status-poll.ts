/**
 * How often the migration progress view (ProviderMigrationProgress) asks for
 * a job's status. Each answer counts the job's records, so it is a read that
 * competes with the import it reports on; the cron drives the job and the
 * view only reports. Quick while a person watches the first records land,
 * slower after that. The view also reads nothing while its tab is hidden, and
 * reads at once when the tab is shown again.
 */

/** The wait between reads during the first minute. */
export const MIGRATION_STATUS_FAST_POLL_MS = 2_500
/** The wait between reads after the first minute. */
export const MIGRATION_STATUS_SLOW_POLL_MS = 10_000
/** How long the quick reads last. */
export const MIGRATION_STATUS_FAST_WINDOW_MS = 60_000

/** The reads that fit in the quick minute: 24 at 2.5 s. */
const FAST_POLLS = Math.ceil(MIGRATION_STATUS_FAST_WINDOW_MS / MIGRATION_STATUS_FAST_POLL_MS)

/**
 * The wait before the next status read, after `pollCount` reads have been
 * made (1 after the first). The count, not the clock, so a hidden tab that
 * read nothing does not use up the quick minute.
 */
export function migrationStatusPollDelay(pollCount: number): number {
  return pollCount < FAST_POLLS ? MIGRATION_STATUS_FAST_POLL_MS : MIGRATION_STATUS_SLOW_POLL_MS
}
