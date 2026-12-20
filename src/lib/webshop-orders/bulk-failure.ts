import { getErrorEntry } from '@/lib/errors/structured-errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'

/** Why one order of a bulk action failed, as its per-order report carries it. */
export interface BulkOrderFailure {
  code: string
  message: string
  message_en: string
  details?: Record<string, unknown>
}

/** Failure envelope for a known structured-error code. */
export function failureFromCode(code: string, details?: Record<string, unknown>): BulkOrderFailure {
  const entry = getErrorEntry(code)
  return {
    code,
    message: entry?.message_sv ?? code,
    message_en: entry?.message_en ?? code,
    ...(details ? { details } : {}),
  }
}

/** Failure envelope for a thrown error; `fallbackCode` names one that carries no code. */
export function failureFromError(err: unknown, fallbackCode: string): BulkOrderFailure {
  const code =
    (typeof err === 'object' &&
      err !== null &&
      typeof (err as { code?: unknown }).code === 'string' &&
      (err as { code: string }).code) ||
    fallbackCode
  return {
    code,
    message: getErrorMessage(err, { context: 'transaction' }),
    message_en: getErrorMessage(err, { context: 'transaction', locale: 'en' }),
  }
}
