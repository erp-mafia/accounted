/**
 * The stored VAT submission state of one period (extension_data
 * `submission_<YYYYMM>`), as the lock step writes it: the one-click chain
 * (vat-submit.ts, also behind an approved submit_vat_declaration in
 * /pending) and the step-by-step lock route. The kvittens cron flips it to
 * 'signed' once Skatteverket has the filing, or to 'draft_expired' once
 * Skatteverket has deleted the unsigned draft.
 *
 * Read back for the Moms page: a declaration locked for signing elsewhere
 * (approved in /pending, or before a reload) showed nothing there, so nobody
 * was prompted to sign and the filing never reached Skatteverket (crm#1478).
 */
import { skvInstant } from '@/lib/skatteverket/inlamnat'

export interface AwaitingSignature {
  /** Skatteverket's BankID signing page for the locked declaration. */
  signeringsLank: string
  /** When the declaration was locked, ISO 8601. */
  updatedAt: string | null
}

/**
 * A locked declaration Skatteverket deleted unsigned: it keeps a draft nobody
 * signs or works on for 30 days (Tjänstebeskrivning 2.2), and the kvittens
 * cron stores 'draft_expired' once Skatteverket answers GET /utkast with 404.
 * Its signing link leads nowhere; the declaration has to be sent again.
 */
export interface ExpiredLock {
  /** When the declaration was locked, ISO 8601, when the state says. */
  lockedAt: string | null
  /** When the deletion was seen, ISO 8601. */
  expiredAt: string | null
}

function readState(raw: unknown): Record<string, unknown> | null {
  let state: unknown = raw
  if (typeof raw === 'string') {
    try {
      state = JSON.parse(raw)
    } catch {
      // Safe to ignore: an unreadable state only means no signing prompt;
      // the page shows what it showed before and nothing is written.
      return null
    }
  }
  if (state == null || typeof state !== 'object') return null
  return state as Record<string, unknown>
}

const isoOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/**
 * The filing of a signed declaration, as the kvittens cron stored it, else
 * null. Both facts can be missing on a state stored before they were read.
 */
export function signedFilingOf(raw: unknown): { kvittensnummer: string | null; filedAt: string | null } | null {
  const state = readState(raw)
  if (!state || state.status !== 'signed') return null
  const { kvittensnummer, filedAt } = state
  return {
    kvittensnummer: typeof kvittensnummer === 'string' && kvittensnummer ? kvittensnummer : null,
    filedAt: skvInstant(filedAt),
  }
}

/** The period's signing link while its declaration waits for a signature, else null. */
export function awaitingSignatureOf(raw: unknown): AwaitingSignature | null {
  const state = readState(raw)
  if (!state) return null
  const { status, signeringsLank, updatedAt } = state
  if (status !== 'draft_locked') return null
  // Rendered as a link: only Skatteverket's https address, never a stored
  // value that could carry another scheme.
  if (typeof signeringsLank !== 'string' || !signeringsLank.startsWith('https://')) return null
  return { signeringsLank, updatedAt: typeof updatedAt === 'string' ? updatedAt : null }
}

/** The period's locked declaration that Skatteverket deleted unsigned, else null. */
export function expiredLockOf(raw: unknown): ExpiredLock | null {
  const state = readState(raw)
  if (!state || state.status !== 'draft_expired') return null
  return { lockedAt: isoOrNull(state.lockedAt), expiredAt: isoOrNull(state.expiredAt) }
}
