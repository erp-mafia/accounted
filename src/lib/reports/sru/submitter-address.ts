import { isSwedishPostalCode } from '@/lib/invariants/postal-code'
/**
 * The submitter's postal address in INFO.SRU, shared by every SRU file
 * (INK2, NE-bilaga). Skatteverket, "Teknisk information om filöverföring":
 * #POSTNR (Postnummer, obligatorisk) and #POSTORT (Postort, obligatorisk,
 * "Får ej vara blank"); "Namn och adressuppgifterna för uppgiftslämnaren
 * används i kvittenser, det är därför viktigt att dessa är korrekta", and
 * "Om filen eller obligatoriska uppgifter saknas, avvisas samtliga
 * uppgifter". A Swedish postnummer is five digits, the form of the file
 * example "#POSTNR 12345".
 *
 * So a missing or malformed postnummer, or a missing postort, refuses the
 * file instead of writing a placeholder. Pure, so the declaration views can
 * ask the same question to show the way to the company settings.
 */

/** Where the company's address is entered. */
export const SRU_SUBMITTER_ADDRESS_SETTINGS_HREF = '/settings/company'

export interface SruSubmitterAddress {
  postalCode?: string | null
  city?: string | null
}

/** The postnummer as #POSTNR writes it: the digits without spaces ("111 22" is 11122). */
export function sruPostalCode(postalCode: string | null | undefined): string {
  return (postalCode ?? '').replace(/\s/g, '')
}

/**
 * What is wrong with the submitter's address for INFO.SRU, as Swedish
 * sentences, or null when it can be filed. The postnummer rule is the
 * product's one (isSwedishPostalCode: five digits, optionally "123 45").
 */
export function sruSubmitterAddressGap(address: SruSubmitterAddress): string | null {
  const postalCode = (address.postalCode ?? '').trim()
  const city = (address.city ?? '').trim()
  const missing: string[] = []
  if (postalCode === '') missing.push('postnummer')
  if (city === '') missing.push('postort')

  const parts: string[] = []
  if (missing.length > 0) parts.push(`Företagsuppgifterna saknar ${missing.join(' och ')}.`)
  if (postalCode !== '' && !isSwedishPostalCode(postalCode)) {
    parts.push(`Postnumret ${postalCode} i företagsuppgifterna är inte fem siffror.`)
  }
  return parts.length === 0 ? null : parts.join(' ')
}

/**
 * Why INFO.SRU cannot carry the submitter's address, as one Swedish sentence
 * for the declaration's sruBlockers, or null when the address can be filed.
 */
export function sruSubmitterAddressProblem(address: SruSubmitterAddress): string | null {
  const gap = sruSubmitterAddressGap(address)
  if (gap === null) return null
  return `${gap} Skatteverket kräver postnummer och postort i SRU-filen och skriver dem i kvittensen, så filen skapas först när de är rätt ifyllda under Inställningar → Företaget → Företagsuppgifter.`
}

/** Thrown by buildInfoSru when the address cannot be filed: a placeholder is never written. */
export class SruSubmitterAddressError extends Error {
  constructor(problem: string) {
    super(problem)
    this.name = 'SruSubmitterAddressError'
  }
}
