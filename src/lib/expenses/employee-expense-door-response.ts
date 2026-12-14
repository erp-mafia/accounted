import type { NextResponse } from 'next/server'
import { MAX_DOCUMENT_SIZE } from '@/lib/core/documents/document-service'
import { documentTooLargeMessage, formatMegabytes } from '@/lib/documents/upload-size'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

type Log = Parameters<typeof errorResponseFromCode>[1]

/**
 * The answer to a refusal of one of the employee's expense doors
 * (./employee-expense-reports.ts): its registry code, with what the code
 * alone does not say. The login's upload limit
 * (./employee-receipt-rate-limit.ts) answers 429 with when to come back and
 * which of its two windows was reached.
 */
export function employeeExpenseRefusalResponse(
  failure: { code: string; details?: Record<string, unknown> },
  log: Log,
): NextResponse {
  if (failure.code !== 'RATE_LIMITED') {
    return errorResponseFromCode(failure.code, log, failure.details ? { details: failure.details } : {})
  }
  const day = failure.details?.scope === 'day'
  const retryAfter = Number(failure.details?.retry_after_sec) > 0 ? Number(failure.details?.retry_after_sec) : 60
  const response = errorResponseFromCode('RATE_LIMITED', log, {
    messageSv: day
      ? 'Dagsgränsen för uppladdningar är nådd. Försök igen imorgon.'
      : 'För många uppladdningar på kort tid. Försök igen om en stund.',
    messageEn: day
      ? 'The daily upload limit has been reached. Try again tomorrow.'
      : 'Too many uploads in a short time. Try again in a moment.',
    details: { retry_after: retryAfter },
  })
  response.headers.set('Retry-After', String(retryAfter))
  return response
}

/**
 * The answer to a file that is not taken as a receipt (receiptRefusalCode):
 * one over the size limit is told its own size and the limit.
 */
export function receiptRefusalResponse(code: string, sizeBytes: number, log: Log): NextResponse {
  if (code !== 'DOC_UPLOAD_TOO_LARGE') return errorResponseFromCode(code, log)
  const megabytes = (bytes: number) => formatMegabytes(bytes).replace(',', '.')
  return errorResponseFromCode(code, log, {
    messageSv: documentTooLargeMessage(sizeBytes),
    messageEn: `The file is ${megabytes(sizeBytes)} and the limit is ${megabytes(MAX_DOCUMENT_SIZE)}. Compress the PDF, or split it, and try again.`,
  })
}
