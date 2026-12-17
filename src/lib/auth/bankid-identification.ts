/**
 * Core <-> TIC boundary for a BankID identification without an account: a
 * person on a page opened from a link (the client connect link, /anslut)
 * shows who they are, and TIC reads their roles in Bolagsverket's register
 * for that BankID (the CompanyRoles enrichment the BankID login reads too).
 *
 * `lib/` cannot import from `@/extensions/` (CI guard), so the TIC extension
 * offers these on its registry `services`, the seam lib/signing/
 * bankid-provider.ts uses for signing. The services never throw across the
 * seam: a provider failure is a result. Nothing here makes an account, links
 * an identity to one or stores anything: the caller decides what to keep.
 *
 * BankID is hosted-only: with the flag off or the TIC extension not
 * registered, resolveBankIdIdentification answers null.
 */
import { isBankIdEnabled } from '@/lib/auth/bankid-flags'
import { extensionRegistry } from '@/lib/extensions/registry'

export interface BankIdIdentifyStartInput {
  /** The person's IP as the proxy forwarded it; BankID requires it. */
  endUserIp: string
  userAgent?: string
}

export interface BankIdIdentifyStarted {
  /** A bearer credential for the person's identity: keep it server-side (HttpOnly), never in a response body or a log. */
  sessionId: string
  autoStartToken: string
  qrStartToken: string
  qrStartSecret: string
}

/** A completed identification. Carries a full personnummer: never log it. */
export interface BankIdIdentified {
  personalNumber: string
  givenName: string
  surname: string
  /**
   * The person's roles in the register as TIC sent them, or null when TIC
   * could not read them (not known, which is not the same as none).
   */
  companyRoles: unknown[] | null
}

export type BankIdIdentifyPoll =
  | { status: 'pending'; hintCode: string | null; qrStartToken: string | null; qrStartSecret: string | null }
  | { status: 'complete'; identity: BankIdIdentified }
  | { status: 'failed'; hintCode: string | null }
  | { status: 'cancelled' }
  /** The session is unknown or expired, or TIC already handed its result out. */
  | { status: 'gone' }

export type BankIdIdentifyFailureCode = 'NOT_CONFIGURED' | 'RATE_LIMITED' | 'TIMEOUT' | 'PROVIDER_ERROR'

export type BankIdIdentifyResult<T> = { ok: true; data: T } | { ok: false; code: BankIdIdentifyFailureCode }

/** What the TIC extension exposes on `services` for an identification without an account. */
export interface BankIdIdentificationServices {
  startBankIdIdentification: (input: BankIdIdentifyStartInput) => Promise<BankIdIdentifyResult<BankIdIdentifyStarted>>
  pollBankIdIdentification: (sessionId: string) => Promise<BankIdIdentifyResult<BankIdIdentifyPoll>>
  cancelBankIdIdentification: (sessionId: string) => Promise<BankIdIdentifyResult<null>>
}

const SERVICE_KEYS = ['startBankIdIdentification', 'pollBankIdIdentification', 'cancelBankIdIdentification'] as const

/** The wired identification provider, or null when BankID is unavailable here. */
export async function resolveBankIdIdentification(): Promise<BankIdIdentificationServices | null> {
  if (!isBankIdEnabled()) return null
  const wired = (await extensionRegistry.get('tic'))?.services as Partial<BankIdIdentificationServices> | undefined
  if (!wired || SERVICE_KEYS.some((key) => typeof wired[key] !== 'function')) return null
  return wired as BankIdIdentificationServices
}
