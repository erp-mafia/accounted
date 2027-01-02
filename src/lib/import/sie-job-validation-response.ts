import type { NextResponse } from 'next/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { userFacingCode } from '@/lib/errors/user-facing'
import { SIEJobValidationError } from './sie-jobs'

type RouteLogger = Parameters<typeof errorResponseFromCode>[1]

/**
 * The 4xx for a SIEJobValidationError, carrying the validator's own sentence.
 *
 * validateSIEJobInput names exactly what refused the file ("SIE-verifikation
 * LESSLIE2 (2025-01-02) ligger utanför räkenskapsåret."), but the generic
 * VALIDATION_ERROR code it throws under maps to the registry's "Förfrågan
 * innehåller ogiltiga uppgifter." in errorResponse, and the migration
 * wizard's route wrapped it as SIE_IMPORT_UNEXPECTED (500) on top. Both
 * surfaces then showed a sentence that named nothing; the reason lived only
 * in details.reason and the logs. A code with its own registry entry
 * (SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS) keeps that bilingual text and its
 * details: the entry already is the specific reason, unless the thrower
 * marked its own sentence user-facing (an append refusal naming the
 * vouchers, sie-append.ts): then that Swedish sentence is the message, and
 * the English is the thrower's own where it has one, else the entry's.
 */
export function sieJobValidationResponse(
  error: SIEJobValidationError,
  log: RouteLogger,
  requestId?: string,
): NextResponse {
  const specificEntry = error.code !== 'VALIDATION_ERROR'
  const ownSentence = specificEntry && userFacingCode(error) !== null
  return errorResponseFromCode(error.code, log, {
    requestId,
    // A code with its own entry keeps that entry's status: 409 for the
    // org-number confirmation gate, 400 for the account-class refusal.
    ...(specificEntry ? {} : { status: 400 }),
    reason: error.message,
    ...(error.details ? { details: error.details } : {}),
    // The sv/en pair is overridden together (the context's contract). The
    // validator writes Swedish only, and that sentence beats "Validation
    // error." for an English client too: it names the voucher.
    ...(specificEntry ? (ownSentence ? { messageSv: error.message, ...(error.messageEn ? { messageEn: error.messageEn } : {}) } : {}) : { messageSv: error.message, messageEn: error.message }),
  })
}
