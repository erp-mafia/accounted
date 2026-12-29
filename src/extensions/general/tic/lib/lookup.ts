import { searchCompaniesByName, searchCompanyByOrgNumber } from './tic-client'
import { toTicCallPurpose, type TicCallContext } from '@/lib/tic-budget/budget'
import {
  isLensDocumentCeased,
  isLensDocumentInactive,
  isLensFirmRegistrationLapsed,
  lacksTaxRegistrations,
} from './lens-status'
import { currentSniCodes } from './sni-codes'
import { TICAPIError, type TICCompanyDocument } from './tic-types'
import type {
  CompanyLookupResult,
  CompanySearchHit,
  RegistryLookupOutcome,
  RegistryUnavailableReason,
} from '@/lib/company-lookup/types'
import { isLegalPersonOrgNumber, normalizeOrgNumber, registrationNumberKey } from '@/lib/invariants/org-number'

/**
 * Shared org-number → CompanyLookupResult lookup, used by both the /lookup
 * HTTP route (web onboarding) and the mcp-server extension's
 * gnubok_lookup_company tool (agent onboarding). One Lens call per lookup;
 * the 5-minute process cache in tic-client absorbs retries, and 404s are
 * cached too so a typo does not re-spend budget.
 */

// TIC financial summaries are Unix seconds. A missing summary means the
// company has never closed a fiscal period: the consumer's
// deriveFirstYearDefaults handles newly-registered companies from
// registrationDate instead.
export function deriveFiscalYearMonthDay(
  fin: { periodStart?: number; periodEnd?: number } | undefined,
): { startMonthDay: string | null; endMonthDay: string | null } | null {
  if (!fin?.periodStart || !fin?.periodEnd) return null
  const toMonthDay = (unixSeconds: number): string | null => {
    const d = new Date(unixSeconds * 1000)
    if (Number.isNaN(d.getTime())) return null
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(d.getUTCDate()).padStart(2, '0')
    return `${mm}-${dd}`
  }
  const startMonthDay = toMonthDay(fin.periodStart)
  const endMonthDay = toMonthDay(fin.periodEnd)
  if (!startMonthDay && !endMonthDay) return null
  return { startMonthDay, endMonthDay }
}

// The search doc's registrationDate is a Unix timestamp in seconds (same
// unit as periodStart/periodEnd above), but the app-facing contract
// (CompanyLookupResult / TICCompanyProfile) is a millisecond epoch:
// consumers feed it straight into `new Date()`. Skipping this conversion
// is how 2026 registrations rendered as "21 jan 1970" in onboarding.
export function registrationDateToMs(unixSeconds: number | null | undefined): number | null {
  if (unixSeconds == null || !Number.isFinite(unixSeconds)) return null
  return unixSeconds * 1000
}

/**
 * The registered legal name (firma) of a company, from the search doc's
 * `names` array; empty when it has none today.
 *
 * Lens v2 types each entry as `legalName` or `particularName` (a särskilt
 * företagsnamn, registered alongside the firma for a branch or brand) and
 * lists them newest-decided first. A company that registered a särskilt
 * företagsnamn after its firma therefore has that name at index 0, so
 * "first entry" is wrong exactly when it matters. The v1 index typed the
 * firma as `name`; kept as a fallback so an old cached shape still resolves.
 * (Support case PH#80: an AB was created under its särskilt företagsnamn.)
 * None for a sole trader struck off at Bolagsverket: Lens keeps the former
 * firm name in `names` (isLensFirmRegistrationLapsed).
 */
export function pickCompanyName(
  doc: Pick<TICCompanyDocument, 'names' | 'isCeased' | 'legalEntityType' | 'registrationNumber'>,
): string {
  return isLensFirmRegistrationLapsed(doc) ? '' : nameOnDocument(doc.names)
}

/** The firma among the names, whether or not it is still in force. */
function nameOnDocument(names: TICCompanyDocument['names']): string {
  const entry =
    names.find((n) => n.companyNamingType === 'legalName')
    ?? names.find((n) => n.companyNamingType === 'name')
    ?? names.find((n) => n.companyNamingType !== 'particularName')
    ?? names[0]
  return entry?.nameOrIdentifier ?? ''
}

export function mapDocumentToLookupResult(doc: TICCompanyDocument): CompanyLookupResult {
  const companyName = pickCompanyName(doc)

  const isCeased = isLensDocumentCeased(doc)

  const address = doc.mostRecentRegisteredAddress
    ? {
        street: doc.mostRecentRegisteredAddress.streetAddress ?? null,
        postalCode: doc.mostRecentRegisteredAddress.postalCode ?? null,
        city: doc.mostRecentRegisteredAddress.city ?? null,
      }
    : null

  const registration = {
    fTax: doc.isRegisteredForFTax ?? false,
    vat: doc.isRegisteredForVAT ?? false,
  }

  const bankAccounts = (doc.bankAccounts ?? [])
    .filter((ba) => ba.accountNumber != null && ba.bankAccountType === 'bankgiro')
    .map((ba) => ({
      type: 'bankgiro',
      accountNumber: String(ba.accountNumber),
      bic: null,
    }))

  const sniCodes = currentSniCodes(doc.sniCodes)

  const email = doc.emailAddresses?.[0]?.emailAddress ?? null

  const phone =
    doc.phoneNumbers?.[0]?.phoneNumberFormatted
      ?? doc.phoneNumbers?.[0]?.e164PhoneNumber
      ?? null

  const fiscalYear = deriveFiscalYearMonthDay(doc.mostRecentFinancialSummary)

  return {
    companyName,
    isCeased,
    lacksTaxRegistrations: lacksTaxRegistrations(doc),
    address,
    registration,
    bankAccounts,
    email,
    phone,
    sniCodes,
    fiscalYear,
    legalEntityType: doc.legalEntityType ?? null,
    registrationDate: registrationDateToMs(doc.registrationDate),
  }
}

/** Null means no company matched the org number (a clean "not found"). */
export async function lookupCompanyByOrgNumber(
  orgNumber: string,
  ctx: TicCallContext = {}
): Promise<CompanyLookupResult | null> {
  const doc = await searchCompanyByOrgNumber(orgNumber, ctx)
  if (!doc) return null
  return mapDocumentToLookupResult(doc)
}

/**
 * The org number as a log line may hold it, so a failed call can be traced to
 * its input. A sole trader's is the owner's personnummer: only a legal
 * person's number is written out.
 */
export function orgNumberForLog(orgNumber: string): string {
  return isLegalPersonOrgNumber(orgNumber) ? orgNumber.replace(/[\s-]/g, '') : 'withheld'
}

/** A TIC failure as the reason core names it (lib/company-lookup/types.ts). */
export function unavailableReason(code: string | undefined): RegistryUnavailableReason {
  if (code === 'NOT_CONFIGURED') return 'not_configured'
  if (code === 'RATE_LIMIT_EXCEEDED') return 'rate_limited'
  if (code === 'TIMEOUT') return 'timeout'
  return 'registry_error'
}

/**
 * The lookup as core asks for it (the extension's LOOKUP_COMPANY_SERVICE,
 * behind POST /api/v1/companies/{companyId}/company-lookup): the register's
 * own failures, a spent budget among them, are an `unavailable` answer with
 * the reason, never a throw. The charge's purpose and subject come from core
 * untyped, so they are read here.
 */
export async function lookupCompanyOutcome(
  orgNumber: string,
  charge: { purpose?: unknown; subject?: unknown } = {}
): Promise<RegistryLookupOutcome> {
  try {
    const result = await lookupCompanyByOrgNumber(orgNumber, {
      purpose: toTicCallPurpose(charge.purpose),
      subject: typeof charge.subject === 'string' ? charge.subject : null,
    })
    return result ? { status: 'found', result } : { status: 'not_found' }
  } catch (error) {
    if (error instanceof TICAPIError) return { status: 'unavailable', reason: unavailableReason(error.code) }
    throw error
  }
}

/** Maximum hits the onboarding chip row shows for a name search. */
export const COMPANY_SEARCH_LIMIT = 5

/**
 * Free-text name search mapped to the same shape /lookup returns, one per
 * hit, active companies first. Empty array means nothing matched. One Lens
 * call per distinct query; a picked hit reuses its result. The company made
 * from it costs one more, when the server asks for the number it is created
 * with (lib/company/registry-snapshot.ts).
 */
export async function searchCompaniesForLookup(
  query: string,
  ctx: TicCallContext = {}
): Promise<CompanySearchHit[]> {
  const found = await searchCompaniesByName(query, COMPANY_SEARCH_LIMIT, ctx)
  // Stable: inactive companies sink below active ones but keep their rank.
  const docs = [...found.filter((d) => !isLensDocumentInactive(d)), ...found.filter(isLensDocumentInactive)]
  const hits: CompanySearchHit[] = []
  for (const doc of docs) {
    const orgNumber = lensRegistrationToOrgNumber(doc.registrationNumber)
    if (!orgNumber) continue
    const formerName = isLensFirmRegistrationLapsed(doc) ? nameOnDocument(doc.names) : ''
    hits.push({ orgNumber, ...(formerName ? { formerName } : {}), result: mapDocumentToLookupResult(doc) })
  }
  return hits
}

/**
 * Lens `registrationNumber` → Accounted's 10-digit org number, or null when
 * the document cannot become a valid one.
 *
 * The typed-orgnr path never stores Lens's number (it keeps what the user
 * typed), so this is the first place a Lens identifier enters settings. Lens
 * shapes: an AB is 10 digits or 16-prefixed 12; an enskild firma is 16
 * digits, the century-prefixed personnummer plus a 4-digit serial
 * (`2002010112360001` for personnummer `0201011236`, see
 * searchCompanyByOrgNumber). createCompany refuses anything normalizeOrgNumber
 * rejects, so a hit that does not reduce to a valid number is dropped here
 * rather than dead-ending the journey at submit.
 */
export function lensRegistrationToOrgNumber(registrationNumber: string): string | null {
  const key = registrationNumberKey(registrationNumber.replace(/\D/g, ''))
  return key && normalizeOrgNumber(key) ? key : null
}
