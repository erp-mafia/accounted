import type { NyehandelCredentials } from './api-client'
import { NyehandelApiError } from './api-error'

/**
 * A store's X-Identifier as the connection keeps it: trimmed and lower-cased,
 * since it is the store scope frozen into every external id. The admin shows a
 * UUID and the API's documentation a word ("acme-outlet"), so both are taken.
 * Null for anything but letters, digits, dot, hyphen and underscore: it is
 * sent as a header.
 */
export function normalizeIdentifier(input: unknown): string | null {
  const value = typeof input === 'string' ? input.trim().toLowerCase() : ''
  return /^[a-z0-9][a-z0-9._-]{0,99}$/.test(value) ? value : null
}

interface Refusal {
  status: number
  body: { error: string; error_en: string; code: string }
}

function refusal(status: number, code: string, error: string, errorEn: string): Refusal {
  return { status, body: { error, error_en: errorEn, code } }
}

/** What the person typed, or why it cannot be tried. */
export function readConnectBody(body: unknown): { creds: NyehandelCredentials } | { refusal: Refusal } {
  const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  const identifier = normalizeIdentifier(fields.store_identifier)
  if (!identifier) {
    return {
      refusal: refusal(
        400,
        'INVALID_IDENTIFIER',
        'Ange butikens X-Identifier som den står i Nyehandel.',
        "Enter the store's X-Identifier as shown in Nyehandel.",
      ),
    }
  }
  const clientId = typeof fields.client_id === 'string' ? fields.client_id.trim() : ''
  const clientSecret = typeof fields.client_secret === 'string' ? fields.client_secret.trim() : ''
  if (!clientId || !clientSecret) {
    return {
      refusal: refusal(
        400,
        'MISSING_CREDENTIALS',
        'Ange både klient-ID och klienthemlighet.',
        'Enter both the client ID and the client secret.',
      ),
    }
  }
  return { creds: { identifier, clientId, clientSecret } }
}

export const ALREADY_CONNECTED_HERE = refusal(
  409,
  'ALREADY_CONNECTED',
  'Butiken är redan ansluten. Koppla från den först om du vill ansluta om den.',
  'The store is already connected. Disconnect it first to connect it again.',
)

export const ALREADY_CONNECTED_ELSEWHERE = refusal(
  409,
  'ALREADY_CONNECTED',
  'Butiken är redan ansluten till ett företag.',
  'The store is already connected to a company.',
)

export const NOT_SAVED = refusal(
  500,
  'NOT_SAVED',
  'Kunde inte spara anslutningen. Försök igen.',
  'Could not save the connection. Please try again.',
)

export const NOT_CONFIGURED = refusal(
  503,
  'NOT_CONFIGURED',
  'Nyehandel-integrationen är inte konfigurerad på den här installationen.',
  'The Nyehandel integration is not configured on this installation.',
)

/** Failures that are Nyehandel's or the network's, not something the person typed. */
const UPSTREAM_FAILURES: ReadonlySet<string> = new Set(['rate_limited', 'unreachable', 'unreadable', 'rejected'])

/** The answer when the typed credentials could not be verified, with what to change. */
export function verificationRefusal(error: unknown): Refusal {
  const known = error instanceof NyehandelApiError ? error : new NyehandelApiError('unreachable', 0, String(error))
  return refusal(UPSTREAM_FAILURES.has(known.failure) ? 502 : 400, known.failure.toUpperCase(), known.message, known.messageEn)
}

/** What a failed verification leaves in the log: never a credential. */
export function verificationLogFields(error: unknown): Record<string, unknown> {
  return error instanceof NyehandelApiError
    ? { failure: error.failure, status: error.status, detail: error.detail }
    : { failure: 'unknown', detail: error instanceof Error ? error.message : String(error) }
}
