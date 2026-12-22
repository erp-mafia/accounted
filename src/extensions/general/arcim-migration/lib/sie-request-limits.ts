import { SIE_LIMITS } from '@/lib/import/sie-job-contract'

/** One bounded request can still carry a company's full recent migration history. */
export const SIE_REQUEST_LIMITS = {
  years: 32,
  bytes: 64 * 1024 * 1024,
  fileBytes: SIE_LIMITS.fileBytes,
  durationMs: 240_000,
} as const

/**
 * The optional source chart of accounts read in /sie-data (VAT codes per
 * account) has its own response quota, outside the exports' bytes: a chart is
 * a few MB at most, and over this it is skipped like any failed chart read.
 */
export const SIE_CHART_LIMITS = { response: 16 * 1024 * 1024, total: 16 * 1024 * 1024 } as const

/** An explicit refusal: never report an oversized or partial selection as a complete export. */
export class SieRequestLimitError extends Error {
  constructor(readonly field: 'years' | 'bytes' | 'duration', readonly limit: number) {
    super(`SIE request exceeds ${field} limit ${limit}`)
    this.name = 'SieRequestLimitError'
  }
}
