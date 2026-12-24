/**
 * Core <-> Skatteverket-extension boundary for the ombud (system auth) state.
 *
 * When Accounted is a company's ombud at Skatteverket, its background reads
 * (skattekonto, kvittenser) run on Accounted's own certificate and the
 * personal BankID session stops mattering for them. Core surfaces that would
 * otherwise nag about that session (Hem, the reconnect notice, onboarding)
 * ask here. `lib/` cannot import from `@/extensions/` (CI guard), so the
 * answer comes through the extension's page services
 * (lib/extensions/_generated/page-services.ts). Not through the extension
 * registry: Hem asks on every load, and a registry read waits for lib/init
 * and every enabled extension, which added more than half to the first byte
 * of the first Hem load in each server process. With the extension absent or
 * not wired, both answers are "no": exactly today's BankID-only behaviour.
 */
import { PAGE_SERVICES } from '@/lib/extensions/_generated/page-services'
import { createLogger } from '@/lib/logger'
import type { OmbudAppointment } from './ombud-appointment'

const log = createLogger('skatteverket-ombud-access')

/** What the skatteverket extension's page services answer (extensions/general/skatteverket/page-services.ts). */
export interface SkatteverketOmbudServices {
  /** System auth is on in this deployment: companies can appoint Accounted and reads use it. */
  isOmbudEnabled: () => Promise<boolean>
  /** This company's background reads run on its verified ombud grant. Throws when that cannot be read. */
  hasOmbudReadAccess: (companyId: string) => Promise<boolean>
  /** Where the company's appointment stands (./ombud-appointment.ts). */
  getOmbudAppointment: (companyId: string) => Promise<OmbudAppointment>
  /** The same for several companies in one read (a list that shows each). */
  getOmbudAppointments: (companyIds: readonly string[]) => Promise<Map<string, OmbudAppointment>>
}

function services(): Partial<SkatteverketOmbudServices> | undefined {
  return PAGE_SERVICES.skatteverket as Partial<SkatteverketOmbudServices> | undefined
}

/** True when companies should be offered "Utse Accounted som ombud" instead of a BankID login. */
export async function isSkatteverketOmbudEnabled(): Promise<boolean> {
  const check = services()?.isOmbudEnabled
  if (!check) return false
  try {
    return await check()
  } catch (err) {
    log.warn('ombud enabled lookup failed; the BankID login is offered', {
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * True when the company's Skatteverket reads run through Accounted as ombud.
 * Best-effort: a lookup failure answers false, which only means the BankID
 * prompts behave as they did before ombud existed.
 */
export async function hasSkatteverketOmbudReadAccess(companyId: string): Promise<boolean> {
  try {
    return await skatteverketOmbudReadAccessOrThrow(companyId)
  } catch (err) {
    log.warn('ombud read access lookup failed', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/** hasSkatteverketOmbudReadAccess for a caller that must tell "no" from "could not be read": a failed lookup throws. */
export async function skatteverketOmbudReadAccessOrThrow(companyId: string): Promise<boolean> {
  const check = services()?.hasOmbudReadAccess
  return check ? check(companyId) : false
}

/**
 * Where the company's appointment of the app as ombud stands, so Hem and Kom
 * igång say "Väntar på Skatteverket" while the register has not listed a
 * fresh grant yet. Best-effort like the read-access answer: a failure reads
 * as not appointed, the state those surfaces showed before.
 */
export async function getSkatteverketOmbudAppointment(companyId: string): Promise<OmbudAppointment> {
  const check = services()?.getOmbudAppointment
  if (!check) return { state: 'none', predatesOptIn: false }
  try {
    return await check(companyId)
  } catch (err) {
    log.warn('ombud appointment lookup failed', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return { state: 'none', predatesOptIn: false }
  }
}

/**
 * Where each company's appointment stands, in one read: the byrå's client
 * list. Best-effort like the single answer: a failure, or the extension not
 * here, leaves the map empty, which the list shows as not known.
 */
export async function getSkatteverketOmbudAppointments(companyIds: readonly string[]): Promise<Map<string, OmbudAppointment>> {
  const check = services()?.getOmbudAppointments
  if (!check || companyIds.length === 0) return new Map()
  try {
    return await check(companyIds)
  } catch (err) {
    log.warn('ombud appointments lookup failed', { error: err instanceof Error ? err.message : String(err) })
    return new Map()
  }
}
