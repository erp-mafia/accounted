/**
 * What a TIC auth or sign session's poll comes to while it is not complete,
 * and what a failed call to TIC comes to: the parts the signing services
 * (./bankid-signing.ts) and the identification services
 * (./bankid-identification.ts) answer alike. The completed session is each
 * caller's own: a signature for one, the person and their roles for the other.
 */
import type { BankIdPollResponse } from './bankid-types'
import { TICAPIError } from './tic-types'

export type TicFailureCode = 'NOT_CONFIGURED' | 'RATE_LIMITED' | 'TIMEOUT' | 'PROVIDER_ERROR'

/** A failed call as a result, never a throw across the seam. */
export function ticFailure(error: unknown): { ok: false; code: TicFailureCode; httpStatus?: number } {
  if (error instanceof TICAPIError) {
    if (error.code === 'NOT_CONFIGURED') return { ok: false, code: 'NOT_CONFIGURED' }
    if (error.code === 'RATE_LIMIT_EXCEEDED') return { ok: false, code: 'RATE_LIMITED', httpStatus: 429 }
    if (error.code === 'TIMEOUT') return { ok: false, code: 'TIMEOUT' }
    return { ok: false, code: 'PROVIDER_ERROR', ...(error.statusCode ? { httpStatus: error.statusCode } : {}) }
  }
  return { ok: false, code: 'PROVIDER_ERROR' }
}

/** A 404 or 410 from TIC: the session no longer exists there. */
export function isGoneError(error: unknown): boolean {
  return error instanceof TICAPIError && (error.statusCode === 404 || error.statusCode === 410)
}

export type OpenPollAnswer =
  | { status: 'pending'; hintCode: string | null; qrStartToken: string | null; qrStartSecret: string | null }
  | { status: 'failed'; hintCode: string | null }
  | { status: 'cancelled' }
  | { status: 'gone' }

/**
 * A poll that did not complete: still pending (with the QR tokens TIC
 * regenerated), failed, cancelled, or gone (collected already, or a status
 * TIC added). Null for a completed one, which the caller collects.
 */
export function openPollAnswer(poll: BankIdPollResponse): OpenPollAnswer | null {
  switch (poll.status) {
    case 'complete':
      return null
    case 'pending':
      return { status: 'pending', hintCode: poll.hintCode ?? null, qrStartToken: poll.qrStartToken ?? null, qrStartSecret: poll.qrStartSecret ?? null }
    case 'failed':
      return { status: 'failed', hintCode: poll.hintCode ?? null }
    case 'cancelled':
      return { status: 'cancelled' }
    default:
      return { status: 'gone' }
  }
}
