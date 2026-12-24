/**
 * Core <-> Skatteverket-extension boundary for appointing the app as ombud
 * from a page without a session: the client connect link (/anslut), where the
 * company's representative opens Skatteverket's e-service and signs there with
 * BankID. The link acts as the person who sent it, as the bank signatory link
 * does, so the extension asks the same gates of that person and company as
 * its deeplink and verify routes ask of a session.
 *
 * `lib/` cannot import from `@/extensions/` (CI guard): the extension offers
 * these on its registry `services`. They never throw across the seam. With the
 * extension absent the resolver answers null and the step is not offered.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { extensionRegistry } from '@/lib/extensions/registry'
import type { OmbudAppointment } from './ombud-appointment'

/**
 * Why no link or check: the company cannot use the appointment here (a
 * sandbox, no Skatteverket capability, the sender may not act for it, system
 * auth off), no org number, the org number is claimed by another company, or
 * Skatteverket's ombud service did not answer.
 */
export type OmbudLinkRefusalCode =
  | 'NOT_AVAILABLE'
  | 'SKV_ORG_NUMBER_MISSING'
  | 'ORG_NUMBER_PROVEN_TWICE'
  | 'ORG_NUMBER_CONTESTED'
  | 'SKATTEVERKET_OMBUD_UNAVAILABLE'

export type OmbudLinkResult<T> = { ok: true; data: T } | { ok: false; code: OmbudLinkRefusalCode }

export interface OmbudLinkRequest {
  /** A service-role client: the page has no session. */
  service: SupabaseClient
  companyId: string
  /** The person the link acts as (who sent it). */
  userId: string
}

export type OmbudLinkMinted = { alreadyAppointed: true } | { alreadyAppointed: false; url: string; expiresOn: string | null }

export interface OmbudLinkServices {
  /** The deep link into Skatteverket's e-service, or that the app is appointed already. */
  ombudLinkForCompany: (request: OmbudLinkRequest) => Promise<OmbudLinkResult<OmbudLinkMinted>>
  /** Where the appointment stands now: the register asked at most once a minute per company. */
  checkOmbudForCompany: (request: OmbudLinkRequest) => Promise<OmbudLinkResult<OmbudAppointment>>
}

const SERVICE_KEYS = ['ombudLinkForCompany', 'checkOmbudForCompany'] as const

/** The wired services, or null when the Skatteverket extension is not here. */
export async function resolveOmbudLinkServices(): Promise<OmbudLinkServices | null> {
  const wired = (await extensionRegistry.get('skatteverket'))?.services as Partial<OmbudLinkServices> | undefined
  if (!wired || SERVICE_KEYS.some((key) => typeof wired[key] !== 'function')) return null
  return wired as OmbudLinkServices
}
