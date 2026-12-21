import { isRegisteredFirmLapsed } from '@/lib/company-lookup/registered-firm'
import type { TICCompanyDocument } from './tic-types'

/**
 * What a Lens document says about a firm's state. Lens sends two statements
 * from two registers, and they answer different questions:
 *
 * - `isCeased`: Bolagsverket's. The company is struck off.
 * - `activityStatus`: SCB's Företagsstatus. A firm is "verksam" while it is
 *   registered for moms, for F-skatt or as an employer. 'isNoLongerActive'
 *   and 'hasNeverBeenActive' mean it has none of the three, nothing more: a
 *   dormant aktiebolag is still registered at Bolagsverket and still keeps
 *   books. (https://docs.tic.io/help/company-status-codes)
 *
 * Only the functions below read them.
 */
type LensState = Pick<TICCompanyDocument, 'isCeased' | 'activityStatus'>

/**
 * Struck off at Bolagsverket. SCB's state never makes a firm struck off; it
 * only overrules a stale strike-off: a sole trader who restarts under a
 * registration struck off years ago keeps isCeased=true in Lens next to
 * 'isActive' and live F-skatt and moms. (Support case 2026-09-24: a firm
 * struck off in 2009 hid the owner's new one, registered for moms in
 * September 2026.)
 */
export function isLensDocumentCeased(doc: LensState): boolean {
  return doc.isCeased === true && doc.activityStatus !== 'isActive'
}

/** The document's firm name, business and innehavare are former: a sole trader struck off at Bolagsverket (isRegisteredFirmLapsed). */
export function isLensFirmRegistrationLapsed(
  doc: Pick<TICCompanyDocument, 'isCeased' | 'legalEntityType' | 'registrationNumber'>,
): boolean {
  return isRegisteredFirmLapsed(doc, doc.isCeased === true)
}

/** Not trading: struck off, or no longer active at SCB. Ranks hits and tells a byrå the firm is "inte verksamt". */
export function isLensDocumentInactive(doc: LensState): boolean {
  return doc.activityStatus === 'isNoLongerActive' || isLensDocumentCeased(doc)
}

/**
 * Registered for none of F-skatt, moms and employer. Read from SCB's state,
 * because a registration flag Lens leaves out is unknown, not a no; a flag
 * that says yes wins over the state.
 */
export function lacksTaxRegistrations(
  doc: LensState & Pick<TICCompanyDocument, 'isRegisteredForFTax' | 'isRegisteredForVAT' | 'isRegisteredForPayroll'>,
): boolean {
  if (doc.activityStatus !== 'isNoLongerActive' && doc.activityStatus !== 'hasNeverBeenActive') return false
  return !doc.isRegisteredForFTax && !doc.isRegisteredForVAT && !doc.isRegisteredForPayroll
}
