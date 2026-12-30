/**
 * Customer and supplier country: ISO 3166-1 alpha-2 everywhere.
 *
 * `customers.country` and `suppliers.country` are read as ISO codes by every
 * consumer that cares (periodisk sammanställning / SKV 5740, Peppol BIS
 * Billing, the provider importers, the VAT-treatment rules). Until 2026-09
 * the customer form and the v1 API wrote English names ("Sweden", "Germany")
 * into the same column, which put GERMANY811234567 in the SKV 5740 file and
 * made the report's own EU checks fire on correct data (#2028), and let an EU
 * customer be saved with land Sverige and still get reverse charge (#2025).
 *
 * This module is the single place that knows how to turn what a user, an
 * agent or an old row says into a code, and which code goes with which
 * customer type.
 */
import { EU_COUNTRIES, isEuMemberCountry } from './eu-countries'

export interface CountryOption {
  /** ISO 3166-1 alpha-2 */
  code: string
  /** Swedish name */
  name: string
  /** English name */
  nameEn: string
}

/**
 * Non-EU countries offered in the pickers. Not the whole ISO list: the API
 * accepts any well-formed alpha-2 code, this is only what the form shows.
 */
export const NON_EU_COUNTRIES: CountryOption[] = [
  { code: 'NO', name: 'Norge', nameEn: 'Norway' },
  { code: 'GB', name: 'Storbritannien', nameEn: 'United Kingdom' },
  { code: 'CH', name: 'Schweiz', nameEn: 'Switzerland' },
  { code: 'IS', name: 'Island', nameEn: 'Iceland' },
  { code: 'LI', name: 'Liechtenstein', nameEn: 'Liechtenstein' },
  { code: 'US', name: 'USA', nameEn: 'United States' },
  { code: 'CA', name: 'Kanada', nameEn: 'Canada' },
  { code: 'MX', name: 'Mexiko', nameEn: 'Mexico' },
  { code: 'BR', name: 'Brasilien', nameEn: 'Brazil' },
  { code: 'AU', name: 'Australien', nameEn: 'Australia' },
  { code: 'NZ', name: 'Nya Zeeland', nameEn: 'New Zealand' },
  { code: 'JP', name: 'Japan', nameEn: 'Japan' },
  { code: 'CN', name: 'Kina', nameEn: 'China' },
  { code: 'HK', name: 'Hongkong', nameEn: 'Hong Kong' },
  { code: 'KR', name: 'Sydkorea', nameEn: 'South Korea' },
  { code: 'IN', name: 'Indien', nameEn: 'India' },
  { code: 'SG', name: 'Singapore', nameEn: 'Singapore' },
  { code: 'TH', name: 'Thailand', nameEn: 'Thailand' },
  { code: 'AE', name: 'Förenade Arabemiraten', nameEn: 'United Arab Emirates' },
  { code: 'IL', name: 'Israel', nameEn: 'Israel' },
  { code: 'TR', name: 'Turkiet', nameEn: 'Turkey' },
  { code: 'UA', name: 'Ukraina', nameEn: 'Ukraine' },
  { code: 'RS', name: 'Serbien', nameEn: 'Serbia' },
  { code: 'ZA', name: 'Sydafrika', nameEn: 'South Africa' },
  { code: 'CO', name: 'Colombia', nameEn: 'Colombia' },
  { code: 'CW', name: 'Curaçao', nameEn: 'Curaçao' },
  { code: 'KN', name: 'Saint Kitts och Nevis', nameEn: 'Saint Kitts and Nevis' },
]

/** Every country the pickers offer: the EU 27 first, then the non-EU list. */
export const COUNTRY_OPTIONS: CountryOption[] = [
  ...EU_COUNTRIES.map(({ code, name, nameEn }) => ({ code, name, nameEn })),
  ...NON_EU_COUNTRIES,
]

const OPTION_BY_CODE = new Map(COUNTRY_OPTIONS.map((c) => [c.code, c]))

/**
 * Spellings that are neither an ISO code nor one of the two names above but
 * that real rows and real spreadsheets carry. Keyed by folded name.
 */
const NAME_ALIASES: Record<string, string> = {
  sverige: 'SE',
  sweden: 'SE',
  deutschland: 'DE',
  holland: 'NL',
  'the netherlands': 'NL',
  nederlanderna: 'NL',
  osterrike: 'AT',
  'czech republic': 'CZ',
  czechia: 'CZ',
  tjeckien: 'CZ',
  'republic of ireland': 'IE',
  usa: 'US',
  'united states of america': 'US',
  'u.s.a.': 'US',
  uk: 'GB',
  england: 'GB',
  'great britain': 'GB',
  britain: 'GB',
  'united kingdom of great britain and northern ireland': 'GB',
  norway: 'NO',
  norge: 'NO',
  schweiz: 'CH',
  switzerland: 'CH',
  suisse: 'CH',
  'south korea': 'KR',
  'republic of korea': 'KR',
  'hong kong': 'HK',
  'hong kong sar': 'HK',
  uae: 'AE',
  turkiye: 'TR',
  'türkiye': 'TR',
  'st kitts & nevis': 'KN',
  'st kitts and nevis': 'KN',
  'st. kitts and nevis': 'KN',
  'saint kitts & nevis': 'KN',
}

/** Lowercase, trimmed, single-spaced, without trailing periods. */
function foldName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\.+$/, '')
}

const NAME_TO_CODE: Map<string, string> = (() => {
  const map = new Map<string, string>()
  for (const option of COUNTRY_OPTIONS) {
    map.set(foldName(option.name), option.code)
    map.set(foldName(option.nameEn), option.code)
  }
  for (const [alias, code] of Object.entries(NAME_ALIASES)) {
    map.set(foldName(alias), code)
  }
  return map
})()

const ALPHA2_RE = /^[A-Z]{2}$/

/**
 * The officially assigned ISO 3166-1 alpha-2 codes, plus XI (Northern
 * Ireland: EU VAT area for goods, see eu-countries) and XK (Kosovo, the
 * customary user-assigned code) because goods are really shipped there.
 *
 * Customer and supplier country deliberately accept any well-formed code
 * (normalizeCountryCode). An invoice's delivery_country cannot: it decides a
 * 0 % treatment, and every code outside the EU table reads as "outside the
 * EU", so a typo or an unassigned code would unlock export (#2906).
 */
const ASSIGNED_COUNTRY_CODES: ReadonlySet<string> = new Set(
  (
    'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
    'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
    'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
    'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT ' +
    'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
    'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
    'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW XI XK'
  ).split(' '),
)

/** True for an assigned ISO 3166-1 alpha-2 code (plus XI and XK), after normalizeCountryCode. */
export function isAssignedCountryCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && ASSIGNED_COUNTRY_CODES.has(code)
}

/**
 * Turn user, agent or legacy input into an ISO 3166-1 alpha-2 code.
 *
 * Accepts a code in any case ("de", "DE"), the Skatteverket/VIES spelling
 * of Greece ("EL"), the customary "UK", and the Swedish and English names of
 * every country in COUNTRY_OPTIONS plus the aliases above. Returns null for
 * anything else (empty input included): the caller decides whether that is
 * "unknown, keep the raw text" (reports, backfill) or a 400 (API writes).
 */
export function normalizeCountryCode(input: string | null | undefined): string | null {
  if (input == null) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  const upper = trimmed.toUpperCase()
  if (ALPHA2_RE.test(upper)) {
    if (upper === 'EL') return 'GR'
    if (upper === 'UK') return 'GB'
    return upper
  }
  return NAME_TO_CODE.get(foldName(trimmed)) ?? null
}

/** foldName without accents, so "ESPANA" finds España. */
function foldPrintedName(value: string): string {
  return foldName(value).normalize('NFD').replace(/\p{M}/gu, '')
}

let printedNames: Map<string, string> | null = null

/**
 * Every assigned code's name in English, in Swedish, in the country's own
 * main language and in the other large European ones, long and short
 * ("Saudi Arabia", "Saudiarabien", "Nederland", "España", "Belgique", "UK"),
 * from the runtime's CLDR data. Built on first use; the
 * first name taken for a spelling keeps it. A runtime without region names
 * gives none, and only normalizeCountryCode's names are read then.
 */
function printedNameToCode(): Map<string, string> {
  if (printedNames) return printedNames
  const map = new Map<string, string>()
  try {
    const namers = new Map<string, Intl.DisplayNames>()
    const namer = (locale: string, style: 'long' | 'short') => {
      const key = `${locale}:${style}`
      let found = namers.get(key)
      if (!found) {
        found = new Intl.DisplayNames([locale], { type: 'region', style, fallback: 'none' })
        namers.set(key, found)
      }
      return found
    }
    const ownLanguage = (code: string) => {
      try {
        return new Intl.Locale('und', { region: code }).maximize().language
      } catch {
        // Safe to ignore: a code the runtime has no likely language for gets its English and Swedish names only.
        return null
      }
    }
    const codes = [...ASSIGNED_COUNTRY_CODES]
    // English and Swedish first, then each country's own main language, then the
    // other languages of the many countries that print more than one (Belgique, Suisse).
    for (const locale of ['en', 'sv', null, 'de', 'fr', 'it', 'es', 'nl', 'pt']) {
      for (const code of codes) {
        const language = locale ?? ownLanguage(code)
        if (!language || language === 'und') continue
        for (const style of ['long', 'short'] as const) {
          const name = namer(language, style).of(code)
          if (name && !map.has(foldPrintedName(name))) map.set(foldPrintedName(name), code)
        }
      }
    }
  } catch {
    // No region names in this runtime.
  }
  printedNames = map
  return map
}

/**
 * The country a name printed on a document names, or null. Wider than
 * normalizeCountryCode, which an API write refuses on: what that reads (a
 * code, the pickers' names, the aliases), then any assigned country's name in
 * English, Swedish or its own language (printedNameToCode). Only an assigned
 * code is answered.
 */
export function countryCodeOfPrintedName(name: string | null | undefined): string | null {
  if (!name?.trim()) return null
  const known = normalizeCountryCode(name)
  if (known && isAssignedCountryCode(known)) return known
  return printedNameToCode().get(foldPrintedName(name)) ?? null
}

/**
 * Display name for a code in the given locale; the code itself when the
 * country is not in COUNTRY_OPTIONS, and the raw value when it is not a
 * code at all (an unmapped legacy row).
 */
export function getCountryName(code: string | null | undefined, locale: 'sv' | 'en' = 'sv'): string {
  if (!code) return ''
  const normalized = normalizeCountryCode(code)
  const option = normalized ? OPTION_BY_CODE.get(normalized) : undefined
  if (!option) return normalized ?? code
  return locale === 'en' ? option.nameEn : option.name
}

/**
 * COUNTRY_OPTIONS ordered for a picker: Sweden first, the rest by name in
 * the given locale.
 */
export function getCountryOptions(locale: 'sv' | 'en' = 'sv'): CountryOption[] {
  const label = (c: CountryOption) => (locale === 'en' ? c.nameEn : c.name)
  const collator = new Intl.Collator(locale === 'en' ? 'en' : 'sv')
  return [...COUNTRY_OPTIONS].sort((a, b) => {
    if (a.code === 'SE') return -1
    if (b.code === 'SE') return 1
    return collator.compare(label(a), label(b))
  })
}

/**
 * Every assigned code, for a picker whose answer decides the VAT (where an
 * invoice's goods go): COUNTRY_OPTIONS leaves countries out, and a seller to
 * one of those could not answer truthfully. Names outside COUNTRY_OPTIONS
 * come from the runtime's CLDR data, the code itself where it has none.
 */
export function getAllCountryOptions(locale: 'sv' | 'en' = 'sv'): Array<{ code: string; name: string }> {
  const region = new Intl.DisplayNames([locale], { type: 'region' })
  const nameOf = (code: string) => {
    // XI is a VAT area, not an ISO country, so CLDR may not name it.
    if (code === 'XI') return locale === 'en' ? 'Northern Ireland' : 'Nordirland'
    const option = OPTION_BY_CODE.get(code)
    if (option) return locale === 'en' ? option.nameEn : option.name
    return region.of(code) ?? code
  }
  const collator = new Intl.Collator(locale)
  return [...ASSIGNED_COUNTRY_CODES]
    .map((code) => ({ code, name: nameOf(code) }))
    .sort((a, b) => Number(b.code === 'SE') - Number(a.code === 'SE') || collator.compare(a.name, b.name))
}

// ---------------------------------------------------------------------------
// Country vs customer type
// ---------------------------------------------------------------------------

export type CountryConsistencyIssue =
  | 'SWEDISH_BUSINESS_REQUIRES_SE'
  | 'EU_BUSINESS_COUNTRY_IS_SE'
  | 'EU_BUSINESS_REQUIRES_EU_COUNTRY'
  | 'NON_EU_BUSINESS_REQUIRES_NON_EU_COUNTRY'
  | 'VAT_PREFIX_COUNTRY_MISMATCH'

export const COUNTRY_CONSISTENCY_MESSAGES: Record<
  CountryConsistencyIssue,
  { sv: string; en: string }
> = {
  SWEDISH_BUSINESS_REQUIRES_SE: {
    sv: 'Ett svenskt företag måste ha landet Sverige. Välj kundtypen EU-företag eller Företag utanför EU för en utländsk kund.',
    en: 'A Swedish business must have country SE. Choose EU business or Non-EU business for a foreign customer.',
  },
  EU_BUSINESS_COUNTRY_IS_SE: {
    sv: 'Ett EU-företag kan inte ha landet Sverige. Välj kundens land, eller kundtypen Svenskt företag om kunden är svensk.',
    en: 'An EU business cannot have country SE. Pick the customer\'s country, or choose Swedish business if the customer is Swedish.',
  },
  EU_BUSINESS_REQUIRES_EU_COUNTRY: {
    sv: 'Ett EU-företag måste ha ett land inom EU, eller ett VAT-nummer registrerat i ett annat EU-land. Välj annars kundtypen Företag utanför EU.',
    en: 'An EU business must have an EU country, or a VAT number registered in another EU country. Otherwise choose Non-EU business.',
  },
  NON_EU_BUSINESS_REQUIRES_NON_EU_COUNTRY: {
    sv: 'Ett företag utanför EU kan inte ha ett EU-land. Välj kundtypen EU-företag, eller Svenskt företag för Sverige.',
    en: 'A non-EU business cannot have an EU country. Choose EU business, or Swedish business for Sweden.',
  },
  VAT_PREFIX_COUNTRY_MISMATCH: {
    sv: 'VAT-numrets landsprefix stämmer inte med kundens land.',
    en: 'The VAT number\'s country prefix does not match the customer\'s country.',
  },
}

/**
 * VIES prefixes that name an EU VAT registration: the 27 members (EL for
 * Greece) plus XI, Northern Ireland, which stays in the EU goods VAT area
 * under the Protocol and appears with that prefix in VIES and SKV 5740.
 */
const EU_TRADE_VAT_PREFIXES = new Set([...EU_COUNTRIES.map((c) => c.vatPrefix), 'XI'])

/**
 * Territories inside another member's VAT area: a customer there carries
 * that member's prefix (Monaco is French for VAT, Article 7 of the VAT
 * Directive) and is an EU customer for reverse charge and SKV 5740.
 */
const VAT_TERRITORY_OF: Record<string, string> = { MC: 'FR' }

/** The VIES/Skatteverket prefix for an ISO code (Greece is EL, Monaco is FR). */
export function vatPrefixForCountry(code: string): string {
  const member = VAT_TERRITORY_OF[code] ?? code
  return member === 'GR' ? 'EL' : member
}

/**
 * The country whose VAT area the country is a part of, or null when it has
 * its own: Monaco is FR. Outside the EU the Isle of Man is GB: goods sent
 * there from Great Britain are a sale within it (HMRC, VAT notice 703, 2.7).
 */
export function vatTerritoryOf(code: string): string | null {
  return code === 'IM' ? 'GB' : VAT_TERRITORY_OF[code] ?? null
}

/**
 * Whether goods sent from one of the countries to the other never leave its
 * VAT area. Northern Ireland (XI) has the VAT of the rest of the United
 * Kingdom, though goods between it and the EU follow the EU's rules.
 */
export function sameVatArea(a: string, b: string): boolean {
  const areaOf = (code: string) => (code === 'XI' ? 'GB' : vatTerritoryOf(code) ?? code)
  return areaOf(a) === areaOf(b)
}

/** True when the prefix names a VAT registration in an EU country other than Sweden. */
export function isEuTradeVatPrefix(prefix: string | null | undefined): boolean {
  return !!prefix && prefix !== 'SE' && EU_TRADE_VAT_PREFIXES.has(prefix)
}

/** True when the country is in the EU VAT area: a member, or a territory of one. */
export function isEuVatAreaCountry(code: string): boolean {
  return isEuMemberCountry(code) || code in VAT_TERRITORY_OF
}

/**
 * True when goods delivered to this country stay inside the EU goods VAT
 * area: the EU VAT area above, plus Northern Ireland (XI), which stays in it
 * for goods under the Protocol. Goods transported anywhere else leave the EU
 * (an export). Sweden is included: callers that need "another member state"
 * test SE first.
 */
export function isEuGoodsDestination(code: string): boolean {
  return isEuVatAreaCountry(code) || code === 'XI'
}

/**
 * The two-letter prefix a VAT number starts with, when it starts with one.
 * Whitespace and dots are ignored; "811234567" (no prefix) gives null.
 */
export function vatNumberCountryPrefix(vatNumber: string | null | undefined): string | null {
  if (!vatNumber) return null
  const cleaned = vatNumber.replace(/[\s.\-]/g, '').toUpperCase()
  const match = cleaned.match(/^([A-Z]{2})/)
  return match ? match[1] : null
}

/**
 * The country a NEW row gets when the caller did not supply one.
 *
 * Swedish business and individual: SE (the column default). EU business: the
 * country the VAT number's prefix names, when it names an EU member other
 * than Sweden; without a usable prefix there is nothing to derive from and
 * the caller has to say. Non-EU business: always the caller's to say. Null
 * means "required, not supplied".
 */
export function defaultCountryForParty(
  partyType: string,
  vatNumber?: string | null,
): string | null {
  if (partyType === 'eu_business') {
    const prefix = vatNumberCountryPrefix(vatNumber)
    if (!prefix) return null
    const code = prefix === 'EL' ? 'GR' : prefix
    return code !== 'SE' && isEuMemberCountry(code) ? code : null
  }
  if (partyType === 'non_eu_business') return null
  return 'SE'
}

/**
 * Whether the buyer is in Sweden. One with no country stated is when it is a
 * private person or a Swedish business; a country stated but not recognised
 * is not read as Sweden.
 */
export function buyerInSweden(customer: { customer_type?: string | null; country?: string | null }): boolean {
  if (customer.country?.trim()) return normalizeCountryCode(customer.country) === 'SE'
  return customer.customer_type === 'individual' || customer.customer_type === 'swedish_business'
}

/**
 * Does the country agree with the party type (and the VAT number's prefix)?
 *
 * - swedish_business: country must be SE.
 * - eu_business: country must not be SE. Inside the EU VAT area (a member,
 *   or Monaco) a VAT number that carries a prefix must carry that country's
 *   prefix. Outside it the customer counts as EU only through an EU VAT
 *   registration: a Swiss company registered in Germany, or Northern
 *   Ireland with its XI prefix.
 * - non_eu_business: country must not be an EU member (SE included).
 * - individual: no rule. A private person abroad is still a customer taxed
 *   with Swedish VAT (or OSS), so the country is free.
 *
 * A country that is missing or not recognisable as a code gives null: there
 * is nothing to compare. Callers that require a code check that first.
 */
export function checkCountryConsistency(input: {
  partyType: string
  country: string | null | undefined
  vatNumber?: string | null
}): CountryConsistencyIssue | null {
  const code = normalizeCountryCode(input.country)
  if (!code) return null

  switch (input.partyType) {
    case 'swedish_business':
      return code === 'SE' ? null : 'SWEDISH_BUSINESS_REQUIRES_SE'

    case 'eu_business': {
      if (code === 'SE') return 'EU_BUSINESS_COUNTRY_IS_SE'
      const prefix = vatNumberCountryPrefix(input.vatNumber)
      if (isEuVatAreaCountry(code)) {
        if (prefix && prefix !== vatPrefixForCountry(code)) return 'VAT_PREFIX_COUNTRY_MISMATCH'
        return null
      }
      return isEuTradeVatPrefix(prefix) ? null : 'EU_BUSINESS_REQUIRES_EU_COUNTRY'
    }

    case 'non_eu_business':
      return isEuMemberCountry(code) ? 'NON_EU_BUSINESS_REQUIRES_NON_EU_COUNTRY' : null

    default:
      return null
  }
}

/**
 * Does this country allow the reverse-charge (0%, ruta 39) treatment an
 * EU-business customer with a validated VAT number gets?
 *
 * Only Sweden refuses it: a buyer established here owes Swedish VAT
 * whatever foreign number it also holds (#2025). Any other country keeps
 * it, because the VIES-validated number is the stronger evidence of an EU
 * registration than the address (a Swiss company registered in Germany,
 * Monaco with a French number, Northern Ireland with XI). An unknown or
 * unmapped country (null, or legacy text that is not a code) does not block
 * either: refusing reverse charge on a genuine German customer whose row
 * still says "Deutschland" would put Swedish VAT on a correct invoice, which
 * is the worse error. The consistency check above stops new contradictory
 * rows from being saved, and migration 20260903173000 repairs the old ones
 * whose country was only ever the writer default.
 */
export function countryPermitsReverseCharge(country: string | null | undefined): boolean {
  return normalizeCountryCode(country) !== 'SE'
}
