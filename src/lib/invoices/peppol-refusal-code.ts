/**
 * The registry code that speaks for a refused or failed Peppol registration
 * or withdrawal. One definition for the code the registration row keeps
 * (peppol_registrations.last_error_code, the settings page's status line) and
 * the sentence the refusing response carries, so the toast and the line under
 * the switch say the same thing.
 *
 * The transport code is kept only when the registry has text for it AND the
 * code is a verdict of its own: CONNECTOR_UPSTREAM_ERROR and HTTP_<n> are
 * wrappers around whatever the access point said (a permanent Qvalia refusal
 * arrives as UPSTREAM_ERROR), so their text would give retry advice for a
 * refusal. Everything else speaks with the verdict itself.
 */

// Pure module (structured-errors has no imports): safe for any bundle.
import { getErrorEntry, hasErrorEntry } from '@/lib/errors/structured-errors'

export function peppolRefusalCode(transportCode: string | null, verdict: string): string {
  if (!transportCode) return verdict
  if (transportCode === 'CONNECTOR_UPSTREAM_ERROR' || /^HTTP_\d+$/.test(transportCode)) return verdict
  return hasErrorEntry(transportCode) ? transportCode : verdict
}

const VERDICT_CODES = new Set(['PEPPOL_REGISTRATION_REJECTED', 'PEPPOL_REGISTRATION_FAILED'])

/** A transport's verdict on a registration (REJECTED: retrying cannot help; FAILED: retry later). */
export function isPeppolVerdictCode(code: string): boolean {
  return VERDICT_CODES.has(code)
}

/**
 * The sentences for a verdict response whose details name the transport's
 * code ({ reason, code }, as the settings route and peppol.register answer):
 * the registry text of peppolRefusalCode, when that is a code of its own.
 * Null for any other response, which keeps the verdict's own text.
 */
export function peppolRefusalMessages(
  code: string,
  details: unknown,
): { message_sv: string; message_en: string } | null {
  if (!isPeppolVerdictCode(code) || !details || typeof details !== 'object') return null
  const transportCode = (details as { code?: unknown }).code
  if (typeof transportCode !== 'string' || transportCode === '') return null
  const speaking = peppolRefusalCode(transportCode, code)
  if (speaking === code) return null
  const entry = getErrorEntry(speaking)
  // The registry is a plain object: a code like "constructor" finds an
  // inherited property, not an entry, and must keep the verdict's text.
  if (typeof entry?.message_sv !== 'string' || typeof entry.message_en !== 'string') return null
  return { message_sv: entry.message_sv, message_en: entry.message_en }
}
