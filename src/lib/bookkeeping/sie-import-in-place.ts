/**
 * Whether an SIE import is in place: the year's import stands in the ledger
 * as it was written. One definition for every reader that gates on it
 * (scripts/checks/one-definition/sie-import-in-place.mjs).
 *
 * sie_imports carries two lifecycles. job_state is the durable job's state
 * machine, owned by the import RPCs. status is the column from before durable
 * jobs, and on a job row it says less: it stays 'completed' while the import
 * is being undone (request_sie_import_undo leaves it), and a stopped reviewed
 * duplicate repair writes 'completed' too. A row is in place when both agree:
 *   - status is 'completed' (all a legacy row, job_state NULL, has), and
 *   - it has no job, or its job is a completed import (job_kind 'import').
 * job_state alone would read the few job rows a fiscal-year reset marked
 * status 'undone' as in place again, so status stays in the definition.
 *
 * A mailed SIE file's import (sie_imports.mailed_file, lib/import/sie-mail-proposal.ts)
 * stands in the ledger like any other, so the import's own checks (the same
 * file again, the years a replacement must resolve) count it. It is never a
 * migration: a reader that asks whether the previous system's books are here
 * (the bank sync's overlap, the migrated ledger's end, the migration wizard,
 * Hem) asks whereMigrationImportInPlace.
 */

/** The job half of the reading, as a PostgREST `or` filter. */
export const SIE_IMPORT_IN_PLACE_JOB_FILTER = 'job_state.is.null,and(job_state.eq.completed,job_kind.eq.import)'

/** The filter methods the reading uses, on any query of sie_imports. */
interface InPlaceFilter {
  eq(column: string, value: string | boolean): InPlaceFilter
  or(filters: string): InPlaceFilter
}

/** The SIE imports that are in place, as a filter on a query of sie_imports. */
export function whereSieImportInPlace<Query>(query: Query): Query {
  return (query as unknown as InPlaceFilter)
    .eq('status', 'completed')
    .or(SIE_IMPORT_IN_PLACE_JOB_FILTER) as unknown as Query
}

/**
 * The SIE imports in place that brought the previous system's books: every
 * one but a mailed file's. What a migration reader gates on.
 */
export function whereMigrationImportInPlace<Query>(query: Query): Query {
  return (whereSieImportInPlace(query) as unknown as InPlaceFilter).eq('mailed_file', false) as unknown as Query
}

/** The same reading of one row already read. */
export function isSieImportInPlace(row: { status: string | null; job_state: string | null; job_kind: string | null }): boolean {
  return row.status === 'completed' &&
    (row.job_state === null || (row.job_state === 'completed' && row.job_kind === 'import'))
}
