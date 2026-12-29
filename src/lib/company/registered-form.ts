import type { SupabaseClient } from '@supabase/supabase-js'
import type { EntityType } from '@/types'
import { ENTITY_TYPE_LABELS_SV, filesIncomeReturn, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { mapEntityType, mapPlannedLegalForm } from '@/lib/company-lookup/entity-type-map'
import { isLegalPersonOrgNumber, registrationNumberKey, swedishNumberKind } from '@/lib/invariants/org-number'

/**
 * What the register says about the company's legal form, when it names
 * another form than the one the company is set up as and that form files
 * another income return or is one Accounted does not book for yet.
 *
 * Such a company was set up as the nearest supported form: the onboarding
 * journey lets a handelsbolag go on as an aktiebolag ("Välj företagsform
 * ändå"), and companies set up before the journey knew a form kept the form
 * they picked. Its INK2, INK3 or NE is then built by the rules of the form it
 * is set up as.
 *
 * The return stops only where the forms' own profiles settle it: both forms
 * have a profile here, each files its own return, and the returns differ (an
 * ideell förening set up as an aktiebolag files INK3, not INK2; an aktiebolag
 * set up as an enskild firma files INK2, not an NE). A form Accounted does not
 * book for yet (a handelsbolag, a stiftelse: lib/company/forms
 * PLANNED_LEGAL_FORMS) or that has no return here (a bostadsrättsförening)
 * only gets the text, first among the warnings that follow the reasons: the
 * journey tells a handelsbolag going on as an aktiebolag that its return
 * becomes INK2, and what such a company files is not read here. The text
 * points at support for a form with a profile, which support can set (the
 * column takes it whatever a deployment's creation flag says), and says a
 * planned form is not supported yet. A form with the same return (an ekonomisk förening set up as an
 * aktiebolag: both INK2) and a form the mapping does not know name nothing.
 *
 * The register's form is read from the cached snapshot (companies.tic_snapshot),
 * only when the snapshot is of the company ({@link snapshotIsOfCompany}) and
 * the form fits the company's number: an enskild firma's number is a
 * personnummer, every other form's an organisationsnummer.
 */
export interface RegisteredFormRow {
  /** companies.tic_snapshot->>legalEntityType */
  legalEntityType: string | null
  /** companies.tic_snapshot->>orgNumber: the number the snapshot describes. */
  snapshotOrgNumber: string | null
}

export interface RegisteredFormNotice {
  /** The Swedish text, first in the warnings. */
  text: string
  /** Whether the return stops on it (an sruBlocker, an INK3 blocker): only when both forms' profiles settle the return. */
  stops: boolean
}

/**
 * Whether the snapshot describes the company. A snapshot that names its number
 * does when the number is the company's: older ones came from a fuzzy search
 * and can hold another entity's profile (lib/company/snapshot-bank.ts). The
 * register writes an enskild firma's number as its 16-digit registration, so
 * the two are compared by registrationNumberKey; an empty number matches
 * nothing. One without a number is the registry lookup stored when the
 * company was created (create-company.ts keeps it as the lookup gave it,
 * without the number). It is read for a legal person's organisationsnummer,
 * which the register resolves exactly, and not for a personnummer, whose ten
 * digits matched other entities before (lib/company/tic-refresh.ts).
 */
export function snapshotIsOfCompany(snapshotOrgNumber: string | null | undefined, companyOrgNumber: string | null | undefined): boolean {
  if (snapshotOrgNumber == null) return isLegalPersonOrgNumber(companyOrgNumber)
  const key = registrationNumberKey(snapshotOrgNumber)
  return key !== null && key === registrationNumberKey(companyOrgNumber)
}

/** "Deklarationen" or "NE-bilagan", and what a stop on it holds back. */
function returnWording(entityType: EntityType): { subject: string; stopped: string } {
  const income = filesIncomeReturn(entityType)
  if (income === 'NE') return { subject: 'NE-bilagan', stopped: 'så SRU-filen kan inte laddas ner' }
  if (income === 'INK2') {
    return { subject: 'Deklarationen', stopped: 'så SRU-filen skapas inte och deklarationen kan inte skickas till Skatteverket' }
  }
  return { subject: 'Deklarationen', stopped: 'så deklarationen kan inte skickas till Skatteverket' }
}

/** The register's form when it is not the company's, or null when it agrees or cannot be tied to the company. */
export function registeredFormNotice(
  registered: RegisteredFormRow | null,
  companyOrgNumber: string | null | undefined,
  entityType: EntityType,
): RegisteredFormNotice | null {
  const legalEntityType = registered?.legalEntityType
  if (!legalEntityType || !snapshotIsOfCompany(registered?.snapshotOrgNumber, companyOrgNumber)) return null
  const supported = mapEntityType(legalEntityType)
  const planned = supported ? null : mapPlannedLegalForm(legalEntityType)
  if (!supported && !planned) return null
  // A form that does not fit the number is not the company's entry: an enskild
  // firma's number is a personnummer, every other form's an organisationsnummer.
  const numberKind = swedishNumberKind(companyOrgNumber)
  if (numberKind !== (supported && usesPersonnummerAsOrgNumber(supported) ? 'person' : 'legal_person')) return null
  const ownReturn = filesIncomeReturn(entityType)
  const registeredReturn = supported ? filesIncomeReturn(supported) : null
  if (supported && registeredReturn === ownReturn) return null

  const stops = supported !== null && registeredReturn !== null && ownReturn !== null
  const named = (supported ? ENTITY_TYPE_LABELS_SV[supported] : planned!.label).toLowerCase()
  const setAs = ENTITY_TYPE_LABELS_SV[entityType].toLowerCase()
  const { subject, stopped } = returnWording(entityType)
  const text =
    `Registret anger företagsformen ${named} för organisationsnumret, men företaget är upplagt som ${setAs} i Accounted.` +
    (supported ? '' : ` Accounted stöder inte ${named} ännu.`) +
    ` ${subject} här följer reglerna för ${setAs}, inte för ${named}${stops ? `, ${stopped}` : ''}.` +
    // The form cannot be changed in the app (Inställningar: entity_form_help); support can set a form with a profile.
    (supported ? ' Kontakta supporten om företagsformen behöver ändras.' : '')
  return { text, stops }
}

/**
 * {@link registeredFormNotice} for the company, read from the database.
 * `orgNumber` is the number the return is filed under; the company row's
 * stands in when it is null. A failed read throws: not knowing is not "the
 * register agrees".
 */
export async function readRegisteredFormNotice(
  supabase: SupabaseClient,
  companyId: string,
  orgNumber: string | null | undefined,
  entityType: EntityType,
): Promise<RegisteredFormNotice | null> {
  const { data, error } = await supabase
    .from('companies')
    .select('org_number, legal_entity_type:tic_snapshot->>legalEntityType, snapshot_org_number:tic_snapshot->>orgNumber')
    .eq('id', companyId)
    .maybeSingle()
  if (error) throw new Error(`companies read failed: ${error.message}`)
  const row = data as { org_number?: string | null; legal_entity_type?: string | null; snapshot_org_number?: string | null } | null
  return registeredFormNotice(
    { legalEntityType: row?.legal_entity_type ?? null, snapshotOrgNumber: row?.snapshot_org_number ?? null },
    effectiveOrgNumber(orgNumber, row?.org_number),
    entityType,
  )
}
