/**
 * What the extension's entry (index.ts) needs of the submission flow when it
 * is loaded: the error it throws and maps, and the size limit its request
 * schema checks. Kept apart from submission-service.ts so that loading the
 * extension, which lib/init does for every route that emits an event or
 * reads a registry, does not load the filing pipeline (iXBRL generation, the
 * taxonomies); index.ts loads that on the first call that files or reads.
 */

/**
 * Domain error carrying a structured-error registry code
 * (lib/errors/structured-errors.ts). index.ts maps it through
 * errorResponseFromCode for the canonical envelope.
 */
export class BolagsverketSubmissionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'BolagsverketSubmissionError'
  }
}

/** Bolagsverket's maximum document size (felkod 5006). */
export const MAX_HANDLING_BYTES = 5 * 1024 * 1024
