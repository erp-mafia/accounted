/**
 * A person's role/position in a Swedish company, from BankID enrichment.
 * Defined in core so onboarding components can import it without
 * violating the CI constraint (no core → @/extensions/ imports).
 */
export interface EnrichmentCompanyRole {
  companyId: number
  companyRegistrationNumber: string
  legalName: string
  legalEntityType: string
  positionTypes: string[]
  positionDescriptions: string[]
  positionStart: string
  /** Absent in every payload seen so far: the register keeps positions open. */
  positionEnd: string | null
  /**
   * The company's state: absent for an active company, a TIC status code
   * such as `Deregistered` or `LiquidationDecided` otherwise. See
   * isCeasedCompanyStatus in ./engagements.
   */
  companyStatus?: string | null
  signatureDescription?: string
}

/**
 * Generic company lookup result: provider-agnostic.
 * Defined in core so onboarding components can import it without
 * violating the CI constraint (no core → @/extensions/ imports).
 *
 * `fiscalYear` carries the current fiscal-year configuration when the
 * provider reports one: used by onboarding to skip manual MM-DD entry.
 * Always optional: providers that don't return it (or that fail
 * partially) must still produce a valid result.
 */
export interface CompanyLookupResult {
  companyName: string
  /** Struck off at Bolagsverket. */
  isCeased: boolean
  /**
   * The register says the company is registered for none of F-skatt, moms and
   * employer. Not a strike-off: a dormant company still keeps books. Absent
   * when the provider does not say.
   */
  lacksTaxRegistrations?: boolean
  address: { street: string | null; postalCode: string | null; city: string | null } | null
  registration: { fTax: boolean; vat: boolean }
  bankAccounts: { type: string; accountNumber: string; bic: string | null }[]
  email: string | null
  phone: string | null
  sniCodes: { code: string; name: string }[]
  fiscalYear?: { startMonthDay: string | null; endMonthDay: string | null } | null
  /**
   * Bolagsverket legal entity type code: "AB", "EF", "HB", "KB", etc.
   * Onboarding maps the supported codes to `EntityType` ('aktiebolag',
   * 'enskild_firma') to pre-select Step 1's radio for deep-link users.
   * Optional: providers without this info or for unsupported types leave
   * it null and the user picks manually.
   */
  legalEntityType?: string | null
  /**
   * Company registration date as a millisecond epoch. TIC's search API
   * natively returns Unix seconds; the TIC extension converts to ms at the
   * boundary so consumers can feed this straight into `new Date()`.
   * Onboarding Step 3 uses this to infer `is_first_fiscal_year`: when the
   * company was registered less than 12 months ago, we pre-check the
   * first-year toggle and seed `first_year_start` from the registration
   * month. Optional: null when TIC didn't return it.
   */
  registrationDate?: number | null
}

/**
 * One hit from a free-text company search (onboarding's orgnr field also
 * accepts a name). Carries the org number the hit resolves to alongside the
 * same lookup result `/lookup` would return for it, so picking a hit costs
 * no second provider call.
 */
export interface CompanySearchHit {
  orgNumber: string
  /**
   * The struck-off firm name of a sole trader without one today
   * (registered-firm.ts), so that the hit can be told from the others. Only
   * shown, labelled as former: `result.companyName` stays empty.
   */
  formerName?: string
  result: CompanyLookupResult
}

/**
 * Shortest free-text query the search accepts. Shared by the client (which
 * shakes the field instead of calling) and the TIC route (which answers 400)
 * so the two never disagree on what is worth a provider call.
 */
export const COMPANY_SEARCH_MIN_CHARS = 3

/**
 * One row of the search-as-you-type picker on the onboarding orgnr step,
 * from SCB's företagsregister (free): enough to recognise the company and
 * to run the single TIC lookup once it is picked. `legalEntityType` uses
 * the same vocabulary as CompanyLookupResult so the reducer maps it with
 * mapSetupEntityType; null when SCB's legal form is not one we set up.
 * A sole trader's `orgNumber` is the owner's personnummer: the picker
 * names the form instead of printing it.
 */
export interface CompanySuggestion {
  orgNumber: string
  name: string
  city: string | null
  legalEntityType: string | null
  /** SCB's Företagsstatus "verksam": registered for F-skatt, moms or as an employer. False is not a strike-off. */
  active: boolean
}

/** Rows the picker shows; SCB may return more, the client keeps a picker a picker. */
export const COMPANY_SUGGEST_MAX = 6

/**
 * What the register knew when the provider lookup missed. TIC is
 * Bolagsverket-backed and does not list ideella föreningar (their org number
 * comes from Skatteverket), so the TIC route falls back to SCB's
 * företagsregister and, on a hit, answers 404 with this hint beside the
 * miss: enough for the journey to settle the legal form and the name and
 * skip the "not found" stop. Registrations (F-skatt, moms) are carried only
 * when SCB states them; null means "still ask".
 */
export interface RegistryHint {
  source: 'scb'
  companyName: string
  /** SCB's legal form label in the TIC vocabulary mapEntityType understands, or null. */
  legalEntityType: string | null
  address: { street: string | null; postalCode: string | null; city: string | null } | null
  registration: { fTax: boolean | null; vat: boolean | null }
}

/**
 * The organisationsnummer lookup an extension provides to core, by this name
 * in Extension.services (the TIC extension today): core never imports the
 * extension, so the operation that serves it (lib/operations/company-lookup.ts)
 * finds the provider through the extension registry
 * (./registry-lookup.ts).
 */
export const LOOKUP_COMPANY_SERVICE = 'lookupCompanyByOrgNumber'

/**
 * Why the register gave no answer: not_configured (no provider, or the
 * provider has no credentials), rate_limited (the provider's quota or the
 * lookup budget spent), timeout, registry_error (any other failure).
 */
export const REGISTRY_UNAVAILABLE_REASONS = ['not_configured', 'rate_limited', 'timeout', 'registry_error'] as const
export type RegistryUnavailableReason = (typeof REGISTRY_UNAVAILABLE_REASONS)[number]

/** What the provider's lookup answers: never throws for the register's own failures. */
export type RegistryLookupOutcome =
  | { status: 'found'; result: CompanyLookupResult }
  | { status: 'not_found' }
  | { status: 'unavailable'; reason: RegistryUnavailableReason }
