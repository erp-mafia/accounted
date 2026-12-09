/**
 * The session routes' answer to the free plan's monthly emails
 * (free-email.ts): the 409 to return before anything is read or sent, or
 * null to go on.
 */

import type { NextResponse } from 'next/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import type { Logger } from '@/lib/logger'
import { freeEmailLimitRefusal } from './free-email'

export async function freeEmailLimitResponse(
  companyId: string,
  log: Logger,
  requestId: string | undefined,
  options: { requested?: number } = {},
): Promise<NextResponse | null> {
  const refusal = await freeEmailLimitRefusal(companyId, options)
  if (!refusal) return null
  return errorResponseFromCode(refusal.code, log, { requestId, details: refusal.details, messageSv: refusal.messageSv })
}
