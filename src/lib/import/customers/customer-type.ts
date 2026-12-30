import type { CustomerType } from '@/types'
import {
  COUNTRY_CONSISTENCY_MESSAGES,
  checkCountryConsistency,
  defaultCountryForParty,
} from '@/lib/vat/country-codes'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { isOrgNumberRefusedOnIndividual, isPersonalNumberOrgNumberDisallowed } from '@/lib/invariants/personal-number-shape'
import { swedishNumberKind } from '@/lib/invariants/org-number'
import type { AnnotatedCustomerRow } from './types'

const INDIVIDUAL_ORG_NUMBER_ERROR =
  'En privatperson har inget organisationsnummer: ange personnumret eller välj ett företag som kundtyp'

/** The shape of an org number cell, whatever the row's type. */
export const ORG_NUMBER_RE = /^[\d\s\-]{6,20}$/

/**
 * A Swedish company row whose number reads as neither a company's nor a
 * person's: a typo, or a VAT number in the org number column. Stored, it would
 * pass for an identity no filing or provider can use.
 */
function isUnreadableSwedishNumber(customerType: CustomerType, orgNumber: string): boolean {
  return customerType === 'swedish_business'
    && ORG_NUMBER_RE.test(orgNumber)
    && /^\d{10}(\d{2})?$/.test(orgNumber.replace(/[\s-]/g, ''))
    && swedishNumberKind(orgNumber) === 'none'
}

/** An org number the register cannot take, named with its column in the file when that is known. */
export function orgNumberError(orgNumber: string, column?: string): string {
  return `Ogiltigt org-/personnummer "${orgNumber}"${column ? ` i kolumnen "${column}"` : ''}`
}

/**
 * What a customer row's type decides about it: the country when the file gives
 * none, and the errors that hold for that type and may not hold for another.
 * The parser asks once for the type it reads, and the review step again for a
 * type the user picks (withPickedCustomerType).
 */
export function readAsCustomerType(
  customerType: CustomerType,
  row: {
    /** The file's country, as a code or as typed when it is not one; null when it gives none. */
    statedCountry: string | null
    vatNumber: string | null
    orgNumber: string | null
    /** The file's org number column, named in an error about it. */
    orgNumberColumn?: string
  },
): { country: string; errors: string[] } {
  // A missing country follows the type: SE for Swedish types, the VAT prefix
  // for an EU business, nothing for a non-EU business.
  const country = row.statedCountry ?? defaultCountryForParty(customerType, row.vatNumber)
  const errors: string[] = []
  if (country === null) {
    errors.push('Land saknas (ange landskod, t.ex. NO eller US)')
  } else {
    const countryIssue = checkCountryConsistency({ partyType: customerType, country, vatNumber: row.vatNumber })
    if (countryIssue) errors.push(COUNTRY_CONSISTENCY_MESSAGES[countryIssue].sv)
  }
  if (row.orgNumber && isUnreadableSwedishNumber(customerType, row.orgNumber)) {
    errors.push(orgNumberError(row.orgNumber, row.orgNumberColumn))
  }
  // A privatperson's personnummer is stored as its personnummer; any other
  // number means the row is a business or the number is wrong.
  if (isOrgNumberRefusedOnIndividual(customerType, row.orgNumber)) {
    errors.push(INDIVIDUAL_ORG_NUMBER_ERROR)
  }
  return { country: country ?? 'SE', errors }
}

/**
 * A review row after the user picked its type. The errors the earlier type
 * gave the row (type_errors) go and the picked type's own come in their place,
 * so a row the parser read as the wrong type can be put right on the page. A
 * foreign business with a personnummer as its org number is refused, as on the
 * customer form. Any other error stays.
 */
export function withPickedCustomerType(row: AnnotatedCustomerRow, customerType: CustomerType): AnnotatedCustomerRow {
  const { country, errors } = readAsCustomerType(customerType, {
    statedCountry: row.country_stated ? row.country : null,
    vatNumber: row.vat_number,
    orgNumber: row.org_number,
  })
  if (isPersonalNumberOrgNumberDisallowed(customerType, row.org_number)) {
    errors.push(getErrorEntry('CUSTOMER_ORG_NUMBER_IS_PERSONAL')?.message_sv ?? orgNumberError(row.org_number ?? ''))
  }
  const settled = new Set(row.type_errors)
  const validation_errors = [...row.validation_errors.filter((error) => !settled.has(error)), ...errors]
  return {
    ...row,
    customer_type: customerType,
    // A type picked in the review step is written onto a matched customer too.
    customer_type_stated: 'type',
    country,
    type_errors: errors,
    validation_errors,
    is_valid: validation_errors.length === 0,
  }
}
