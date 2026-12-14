/**
 * The company data an AGI cannot be filed without, as every door words the
 * refusal: the key each missing field carries in details.missing_fields, the
 * sentence that says it is missing (Swedish and English), where it is filled
 * in, and the company_settings column the AGI step's form saves it to.
 *
 * WHICH fields are required is findMissingCompanyData's rule
 * (xml-generator.ts); this file only names them, and holds the limits
 * Skatteverket's schema puts on the contact fields (AGI_CONTACT_LIMITS), so
 * the words and the form say the same numbers the check applies. A field
 * whose value the schema refuses is named like a missing one, so the form
 * asks for it again, and also in details.invalid_fields, so the words say
 * what is wrong with it. The refusal carries details.reason
 * AGI_COMPANY_DATA_MISSING, which tells it apart from the other
 * AGI_INCOMPLETE_DATA refusals (an organisationsnummer that does not fit
 * the legal form, a malformed payslip row), whose details.message is the
 * generator's own Swedish sentence.
 *
 * Pure and dependency free: the error doors (lib/errors) and the browser
 * (the AGI panel) read it alike.
 */

/** details.reason of the refusal for missing company data. */
export const AGI_COMPANY_DATA_MISSING = 'company_data_missing'

/** The keys details.missing_fields carries for missing company data, in the order they are named. */
export const AGI_COMPANY_FIELDS = ['organisationsnummer', 'kontaktperson (namn)', 'telefon', 'e-post'] as const

export type AgiCompanyField = (typeof AGI_COMPANY_FIELDS)[number]

/**
 * What Skatteverket's schema takes in Kontaktperson and TekniskKontaktperson
 * (arbetsgivardeklaration_component_1.1.xsd): Namn TEXT50 and Telefon TEXT20,
 * 1 to 50 and 1 to 20 characters with no < or >; Epostadress EPOST, 5 to 254
 * characters of a-z, A-Z, 0-9 and _, with . - + ' between them in the part
 * before @ and . - in the domain. A file that breaks the schema is refused
 * whole at upload (TB 1.1.18.2, 12.5.1, on the checks made then: "Om någon
 * av de här kontrollerna slår ut laddas inte filen upp.").
 */
export const AGI_CONTACT_LIMITS = { name: 50, phone: 20, emailMin: 5, emailMax: 254 } as const

/**
 * Where a missing field is saved. The kontaktperson is the company's tax
 * contact (company_settings.tax_contact_*), which the AGI files with before
 * any fallback (readAgiCompanyIdentity in generate-declaration.ts).
 */
export type AgiCompanyFieldColumn = 'org_number' | 'tax_contact_name' | 'tax_contact_phone' | 'tax_contact_email'

interface AgiCompanyFieldWords {
  column: AgiCompanyFieldColumn
  missingSv: string
  missingEn: string
  /** A value Skatteverket's schema refuses; the organisationsnummer has its own refusal for that. */
  invalidSv?: string
  invalidEn?: string
  place: 'company' | 'tax_contact'
}

const FIELD_WORDS: Readonly<Record<AgiCompanyField, AgiCompanyFieldWords>> = {
  organisationsnummer: {
    column: 'org_number',
    missingSv: 'Organisationsnummer saknas.',
    missingEn: 'The organisation number is missing.',
    place: 'company',
  },
  'kontaktperson (namn)': {
    column: 'tax_contact_name',
    missingSv: 'Namn på kontaktpersonen saknas.',
    missingEn: "The contact person's name is missing.",
    invalidSv: `Namnet på kontaktpersonen tas inte emot av Skatteverket: det får vara högst ${AGI_CONTACT_LIMITS.name} tecken och inte innehålla < eller >.`,
    invalidEn: `Skatteverket does not accept the contact person's name: it may be at most ${AGI_CONTACT_LIMITS.name} characters and may not contain < or >.`,
    place: 'tax_contact',
  },
  telefon: {
    column: 'tax_contact_phone',
    missingSv: 'Telefonnummer till kontaktpersonen saknas.',
    missingEn: "The contact person's phone number is missing.",
    invalidSv: `Telefonnumret till kontaktpersonen tas inte emot av Skatteverket: det får vara högst ${AGI_CONTACT_LIMITS.phone} tecken och inte innehålla < eller >.`,
    invalidEn: `Skatteverket does not accept the contact person's phone number: it may be at most ${AGI_CONTACT_LIMITS.phone} characters and may not contain < or >.`,
    place: 'tax_contact',
  },
  'e-post': {
    column: 'tax_contact_email',
    missingSv: 'E-post till kontaktpersonen saknas.',
    missingEn: "The contact person's email address is missing.",
    invalidSv:
      'E-postadressen till kontaktpersonen tas inte emot av Skatteverket: den får bara innehålla bokstäverna a-z (inte å, ä eller ö), ' +
      `siffror, _, punkt och bindestreck, före @ även plus och apostrof, och vara högst ${AGI_CONTACT_LIMITS.emailMax} tecken.`,
    invalidEn:
      "Skatteverket does not accept the contact person's email address: it may only contain the letters a-z (not å, ä or ö), " +
      `digits, _, dots and hyphens, before the @ also plus and apostrophe, and be at most ${AGI_CONTACT_LIMITS.emailMax} characters.`,
    place: 'tax_contact',
  },
}

/** Where each group of fields is filled in, by the labels the settings pages show. */
const PLACE_WORDS: Readonly<Record<AgiCompanyFieldWords['place'], { sv: string; en: string }>> = {
  company: {
    sv: 'Organisationsnumret fylls i under Inställningar → Företagsuppgifter.',
    en: 'The organisation number is filled in under Settings → Company details.',
  },
  tax_contact: {
    sv: 'Kontaktpersonen fylls i under Inställningar → Moms och skatt → Kontaktperson för skatteärenden.',
    en: 'The contact person is filled in under Settings → VAT and tax → Tax matters contact.',
  },
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** The company_settings column a missing field is saved to. */
export function agiCompanyFieldColumn(field: AgiCompanyField): AgiCompanyFieldColumn {
  return FIELD_WORDS[field].column
}

/**
 * The refusal's sentences for these fields: one per field, saying it is
 * missing or, for one in `invalid`, what Skatteverket's schema refuses in
 * it; then where each group is filled in. Only the fields named, in a fixed
 * order.
 */
export function agiCompanyDataMessages(
  fields: readonly string[],
  invalid: readonly string[] = [],
): { message_sv: string; message_en: string } {
  const named = AGI_COMPANY_FIELDS.filter((field) => fields.includes(field))
  const places = [...new Set(named.map((field) => FIELD_WORDS[field].place))]
  const words = (field: AgiCompanyField) => {
    const w = FIELD_WORDS[field]
    return invalid.includes(field) && w.invalidSv && w.invalidEn
      ? { sv: w.invalidSv, en: w.invalidEn }
      : { sv: w.missingSv, en: w.missingEn }
  }
  return {
    message_sv: [...named.map((field) => words(field).sv), ...places.map((p) => PLACE_WORDS[p].sv)].join(' '),
    message_en: [...named.map((field) => words(field).en), ...places.map((p) => PLACE_WORDS[p].en)].join(' '),
  }
}

/** The missing company fields an AGI_INCOMPLETE_DATA refusal's details name; empty for any other refusal. */
export function agiCompanyFieldsOf(details: unknown): AgiCompanyField[] {
  const d = asRecord(details)
  if (!d || d.reason !== AGI_COMPANY_DATA_MISSING || !Array.isArray(d.missing_fields)) return []
  return AGI_COMPANY_FIELDS.filter((field) => (d.missing_fields as unknown[]).includes(field))
}

/**
 * The sentences an AGI_INCOMPLETE_DATA refusal answers with, from its
 * details: for missing company data only the fields that are missing (not
 * every field the AGI needs), for any other refusal the generator's own
 * Swedish sentence in both languages (AGI text stays Swedish, like the form
 * it belongs to). Null when the details name nothing.
 */
export function agiIncompleteDataMessages(details: unknown): { message_sv: string; message_en: string } | null {
  const fields = agiCompanyFieldsOf(details)
  if (fields.length > 0) {
    const invalid = asRecord(details)?.invalid_fields
    return agiCompanyDataMessages(fields, Array.isArray(invalid) ? invalid.filter((f): f is string => typeof f === 'string') : [])
  }
  const message = asRecord(details)?.message
  if (typeof message === 'string' && message.trim()) return { message_sv: message, message_en: message }
  return null
}

/**
 * The missing company fields a refused AGI step answered with, read from the
 * dashboard's envelope ({ error: { code, details } }) or the Skatteverket
 * routes' flat one ({ error, code, details }). Empty for any other answer.
 */
export function agiMissingCompanyFields(body: unknown): AgiCompanyField[] {
  const b = asRecord(body)
  if (!b) return []
  const inner = asRecord(b.error)
  const code = inner ? inner.code : b.code
  if (code !== 'AGI_INCOMPLETE_DATA') return []
  return agiCompanyFieldsOf(inner ? inner.details : b.details)
}
