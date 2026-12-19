import { mapEntityType } from '@/lib/company-lookup/entity-type-map'
import { ENTITY_TYPE_LABELS_SV, isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { formatOrgNumberDisplay, isLegalPersonOrgNumber } from '@/lib/invariants/org-number'

/**
 * The one line the onboarding journey identifies an organisation with:
 * "Björkdalens Jaktklubb · Ideell förening · 802400-0000 · Sorsele".
 *
 * Every place the journey names an organisation reads it from here: the rows
 * of the search-as-you-type list, the chips of a name search, the preview
 * under a typed number, and the question whose answer creates the company.
 * Two organisations with similar names differ in exactly these parts, so the
 * line carries all of them wherever a pick or a write depends on which one
 * it is.
 *
 * The number is printed only for a legal person, and both the form and the
 * number have to say so. A sole trader's org number is the owner's
 * personnummer: the form alone misses a form the registers spell in a way
 * the map does not know, and the number alone misses a firm registered under
 * a number that does not read as a person's. Either doubt leaves the number
 * out; the form and the town still tell the organisations apart.
 */
export interface CompanyLineInput {
  /** Left out where the name stands on its own line (a row, a chip). */
  name?: string | null
  /**
   * The legal form, as a register names it ("AB", "Ideell förening") or as
   * the journey settled it (an EntityType). Anything else prints no form.
   */
  legalEntityType?: string | null
  orgNumber?: string | null
  city?: string | null
  /** What else the register says that the pick should show, last on the line. */
  note?: string | null
}

export function companyLine({ name, legalEntityType, orgNumber, city, note }: CompanyLineInput): string {
  const form = isEntityType(legalEntityType) ? legalEntityType : mapEntityType(legalEntityType)
  const personOwned = form !== null && usesPersonnummerAsOrgNumber(form)
  const number = !personOwned && isLegalPersonOrgNumber(orgNumber) ? formatOrgNumberDisplay(orgNumber) : null
  return [name?.trim(), form ? ENTITY_TYPE_LABELS_SV[form] : null, number, city?.trim(), note]
    .filter(Boolean)
    .join(' · ')
}
