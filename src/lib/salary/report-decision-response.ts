import type { NextResponse } from 'next/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { registerRefusalMessageSv } from './register-locks'

/** The register refusals whose details name runs and dates, not database text. */
const REGISTER_REFUSALS = new Set(['SALARY_REGISTER_DATES_LOCKED_BY_RUN', 'SALARY_REGISTER_LATE_DAY_REFUSED'])

/**
 * The answer to a refused decision on what an employee reported (absence or
 * worked hours): a register refusal names the run and the dates that hold
 * them, in the dashboard's words; anything else is its registry code alone,
 * never database text.
 */
export function reportDecisionErrorResponse(
  failure: { code: string; details?: Record<string, unknown> },
  log: Parameters<typeof errorResponseFromCode>[1],
  requestId: string,
): NextResponse {
  if (REGISTER_REFUSALS.has(failure.code) && failure.details) {
    const messageSv = registerRefusalMessageSv(failure.code, failure.details, 'dashboard')
    const messageEn = getErrorEntry(failure.code)?.message_en
    return errorResponseFromCode(failure.code, log, {
      requestId,
      details: failure.details,
      ...(messageSv && messageEn ? { messageSv, messageEn } : {}),
    })
  }
  return errorResponseFromCode(failure.code, log, { requestId })
}
