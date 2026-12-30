import { getErrorMessage } from './get-error-message'

/**
 * The message after a page's own lead ("Kunde inte flytta verifikatet: ...").
 * The lead is left out when a verifikat was posted before the failure: "could
 * not be saved" contradicts it, and invites the person to do it again.
 */
export function getErrorMessageAfter(
  lead: string,
  error: unknown,
  options: Parameters<typeof getErrorMessage>[1] = {},
): string {
  const message = getErrorMessage(error, options)
  const code = (error as { error?: { code?: unknown } } | null | undefined)?.error?.code
  return code === 'VOUCHER_POSTED_THEN_FAILED' ? message : `${lead}: ${message}`
}
