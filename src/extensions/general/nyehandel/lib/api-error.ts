/**
 * Why a call to Nyehandel failed, and the one sentence a person gets for it.
 *
 * The error's message IS the Swedish sentence: the connect route answers it,
 * and the nightly run writes it on the connection (userFacingFailure keeps a
 * message that reads as Swedish). What Nyehandel answered goes in `detail`,
 * for the log only.
 */
export type NyehandelFailure =
  /** The token endpoint refused the client id or secret: revoked, replaced or mistyped. */
  | 'credentials_rejected'
  /** The integration was not approved for a scope we ask for. */
  | 'scope_missing'
  /** A fresh token is refused for the store: the identifier is another store's, or unknown. */
  | 'identifier_mismatch'
  /** The token may not do this read. */
  | 'forbidden'
  | 'rate_limited'
  /** Network error, timeout or a 5xx that outlived the retries. */
  | 'unreachable'
  /** A 2xx whose body is not the documented one. */
  | 'unreadable'
  /** Any other refusal, such as a filter the API no longer takes. */
  | 'rejected'

const COPY: Record<NyehandelFailure, { sv: string; en: string }> = {
  credentials_rejected: {
    sv: 'Nyehandel godtog inte klient-ID och klienthemlighet. Kopiera båda från samma integration i Nyehandel och försök igen.',
    en: 'Nyehandel did not accept the client ID and client secret. Copy both from the same integration in Nyehandel and try again.',
  },
  scope_missing: {
    sv: 'Integrationen saknar en rättighet. Kryssa i Hämta för Ordrar och för Betalsätt på integrationen i Nyehandel och försök igen.',
    en: 'The integration lacks a permission. Tick Hämta for Ordrar and for Betalsätt on the integration in Nyehandel and try again.',
  },
  identifier_mismatch: {
    sv: 'Integrationen hör inte till den butiken. Kontrollera att X-Identifier är kopierad från samma butik i Nyehandel som integrationen.',
    en: 'The integration does not belong to that store. Check that the X-Identifier is copied from the same store in Nyehandel as the integration.',
  },
  forbidden: {
    sv: 'Integrationen får inte läsa butikens ordrar. Kryssa i Hämta för Ordrar och för Betalsätt på integrationen i Nyehandel och försök igen.',
    en: "The integration may not read the store's orders. Tick Hämta for Ordrar and for Betalsätt on the integration in Nyehandel and try again.",
  },
  rate_limited: {
    sv: 'Nyehandel tar inte emot fler anrop just nu. Försök igen om en minut.',
    en: 'Nyehandel takes no more requests right now. Try again in a minute.',
  },
  unreachable: {
    sv: 'Nyehandel svarade inte. Försök igen om en stund.',
    en: 'Nyehandel did not respond. Try again in a while.',
  },
  unreadable: {
    sv: 'Svaret från Nyehandel gick inte att läsa. Försök igen, och kontakta supporten om det händer igen.',
    en: 'The answer from Nyehandel could not be read. Try again, and contact support if it happens again.',
  },
  rejected: {
    sv: 'Nyehandel avvisade anropet. Försök igen, och kontakta supporten om det händer igen.',
    en: 'Nyehandel rejected the request. Try again, and contact support if it happens again.',
  },
}

export class NyehandelApiError extends Error {
  constructor(
    readonly failure: NyehandelFailure,
    /** HTTP status, or 0 when there was no answer. */
    readonly status: number,
    /** What was answered, for the log. Never a credential or a customer's data. */
    readonly detail: string,
  ) {
    super(COPY[failure].sv)
    this.name = 'NyehandelApiError'
  }

  get messageEn(): string {
    return COPY[this.failure].en
  }
}

/**
 * Whether the credentials themselves are dead, so the connection is closed and
 * its copy of them wiped. Only the token endpoint's refusal says so: the store
 * shows the secret once, so a missing permission or a refusal of one read must
 * never cost the person a new integration.
 */
export function isRevokedCredentialsError(error: unknown): boolean {
  return error instanceof NyehandelApiError && error.failure === 'credentials_rejected'
}

export function isRateLimitedError(error: unknown): boolean {
  return error instanceof NyehandelApiError && error.failure === 'rate_limited'
}
