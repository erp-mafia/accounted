import { orgNumberKey, registrationNumberKey } from '@/lib/invariants/org-number'
import type { EnrichmentCompanyRole } from './types'

/**
 * BankID engagements: the companies a person holds a registered position in,
 * from TIC's CompanyRoles enrichment of Bolagsverket's register. Fetched at
 * every BankID login, and when BankID is linked, and stored per user in
 * `bankid_enrichment`.
 *
 * The register keeps a position for as long as the company keeps it, and a
 * company that is struck off, merged away or dissolved keeps its last board
 * for good. So an open position (no `positionEnd`) is no sign of a live
 * company: none of the 2,788 roles stored in production on 2026-10-05 had
 * one, 788 of them in companies with a status event. The company's own
 * state is `companyStatus`: absent for a company with no registered status
 * event, a TIC status code otherwise.
 */

/**
 * Status families after which the company no longer exists, so there are no
 * books to keep in Accounted. Matched by prefix so that a sibling code is
 * covered too: Deregistered, DeregisteredNewHolder; DissolvedByMergerProcedure;
 * CompanyStruckOff, CompanyStruckOffOwnRequest,
 * CompanyStruckOffByRegistrationOffice, CompanyStruckOffTradeRegisterAct.
 */
const CEASED_STATUS_PREFIXES = ['Deregistered', 'Dissolved', 'CompanyStruckOff'] as const

/** Proceedings that end with the company dissolved. */
const CEASED_STATUSES: ReadonlySet<string> = new Set([
  'BankruptcyProceedingsTerminated',
  'LiquidationTerminated',
])

/**
 * True when a CompanyRoles `companyStatus` says the company has ceased.
 *
 * Fails open: no status (an active company), an ongoing proceeding (a
 * liquidation decided, a reorganisation, a bankruptcy just opened), an event
 * the company outlives (BankruptcyTerminatedWithSurplus, LiquidationEnds,
 * ReorganizationOfBusinessEnded, AcquisitionTerminated: companies with those
 * statuses are booked in Accounted today) and any unknown code all count as
 * live. Hiding a real company is worse than listing a dead one: a pick still
 * runs the journey's own register lookup, which stops on a ceased company.
 */
export function isCeasedCompanyStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return (
    CEASED_STATUS_PREFIXES.some((prefix) => status.startsWith(prefix)) ||
    CEASED_STATUSES.has(status)
  )
}

/**
 * An engagement as the company picker gets it: the fields it shows, searches
 * and picks by. The picker is a client component, so a page passes it these
 * and no others.
 */
export type AddableEngagement = Pick<
  EnrichmentCompanyRole,
  | 'companyId'
  | 'companyRegistrationNumber'
  | 'legalName'
  | 'legalEntityType'
  | 'positionTypes'
  | 'positionDescriptions'
>

/**
 * The person's position in an engagement as one line, the register's
 * descriptions where it has them ("Styrelseledamot · Verkställande
 * direktör"), else its position codes, else empty.
 */
export function engagementPositionLabel(role: Pick<AddableEngagement, 'positionTypes' | 'positionDescriptions'>): string {
  const descs = role.positionDescriptions?.filter(Boolean)
  if (descs && descs.length > 0) return descs.join(' · ')
  const types = role.positionTypes?.filter(Boolean)
  if (types && types.length > 0) return types.join(' · ')
  return ''
}

/**
 * An engagement as the app names it outside the picker (the company switcher,
 * the Klart step): what a row shows and picks by. No registration number: a
 * sole trader's is the owner's personnummer, and these ride along with every
 * page of the app.
 */
export type OfferedCompany = Pick<AddableEngagement, 'companyId' | 'legalName' | 'positionTypes' | 'positionDescriptions'>

/** The addable engagements as the app names them outside the picker (OfferedCompany). */
export function toOfferedCompanies(addable: readonly AddableEngagement[]): OfferedCompany[] {
  return addable.map(({ companyId, legalName, positionTypes, positionDescriptions }) => ({
    companyId,
    legalName,
    positionTypes,
    positionDescriptions,
  }))
}

/**
 * How many of the person's other companies the app names outside the picker
 * (the company switcher, the Klart step of the books journey); the rest are
 * one click away under "Lägg till företag".
 */
export const OFFERED_COMPANIES_SHOWN = 3

/** Where picking an engagement leads: the journey, prefilled from the register (one Lens lookup there). */
export function pickEngagementHref(companyId: AddableEngagement['companyId']): string {
  return `/onboarding?pick=${encodeURIComponent(String(companyId))}`
}

/**
 * The engagements worth offering under "Lägg till företag": positions still
 * held, in companies that still exist, that are not among the user's own
 * companies yet. Each comes back as the picker gets it (AddableEngagement).
 *
 * `memberOrgNumbers` are the org numbers of the user's non-archived companies
 * as stored. Both sides go through the shared key, because a sole trader's
 * CompanyRoles entry is the 16-digit TIC registration number while Accounted
 * stores the firm under the 10-digit personnummer.
 *
 * `roles` is read straight from a jsonb column, so anything that is not an
 * array is treated as no engagements.
 */
export function addableEngagements(
  roles: unknown,
  memberOrgNumbers: ReadonlyArray<string | null | undefined>,
): AddableEngagement[] {
  if (!Array.isArray(roles)) return []

  const memberKeys = new Set(
    memberOrgNumbers
      .map((orgNumber) => orgNumberKey(orgNumber))
      .filter((key): key is string => !!key),
  )

  const addable = (roles as EnrichmentCompanyRole[]).filter((role) => {
    // Loose `== null` on purpose: TIC has been observed returning
    // `undefined` for an open-ended position, which `=== null` would miss.
    if (role.positionEnd != null) return false
    if (isCeasedCompanyStatus(role.companyStatus)) return false
    const key = registrationNumberKey(role.companyRegistrationNumber)
    return !key || !memberKeys.has(key)
  })
  return addable.map((role) => ({
    companyId: role.companyId,
    companyRegistrationNumber: role.companyRegistrationNumber,
    legalName: role.legalName,
    legalEntityType: role.legalEntityType,
    positionTypes: role.positionTypes,
    positionDescriptions: role.positionDescriptions,
  }))
}

/**
 * Whether an account can have engagements stored at all. Only a BankID
 * session writes `bankid_enrichment` (the tic extension), and the same flow
 * marks the account with `bankid_pending` and then `bankid_linked`; unlinking
 * sets the flag to false but keeps the key. So an account with neither key
 * has no engagements, and callers can skip the `bankid_enrichment` read
 * (every enrichment row belongs to an account carrying one of the keys).
 */
export function mayHaveBankIdEngagements(appMetadata: Record<string, unknown> | null | undefined): boolean {
  return !!appMetadata && ('bankid_linked' in appMetadata || 'bankid_pending' in appMetadata)
}
