/**
 * Where an employee works, as the arbetsgivardeklaration states it.
 *
 * SFL 26 kap. 19 a § första stycket 7: the individuppgift states
 * "arbetsplatsens adress, om betalningsmottagaren har haft endast en
 * arbetsplats i en och samma anställning under redovisningsperioden".
 * Skatteverket's Fältlista 1.1.18.1, fält 245 ArbetsplatsensGatuadress and
 * 246 ArbetsplatsensOrt (TEXT50): "Om betalningsmottagaren haft flera
 * tjänsteställen hos er under redovisningsperioden ska fältet utelämnas", and
 * kontroller S_186 and S_187: both or neither. Fält 060 Arbetsställenummer:
 * "Arbetsgivare som bedriver verksamhet vid fler än ett arbetsställe ska
 * fylla i arbetsställenummer."
 *
 * Which address is a remote, hybrid or travelling employee's tjänsteställe is
 * the employer's to say (employees.workplace_street, workplace_city,
 * workplace_several; migration 20261211104417): Accounted never guesses one.
 * An employee without an answer of their own takes the tjänsteställe the
 * company has stated (company_settings.agi_workplace_street and
 * agi_workplace_city; migration 20261211152913). With neither, the fields are
 * left out, as they were before, and the AGI page and the employee list name
 * the employee: a warning, never a block (Skatteverket's controls S_186 and
 * S_187 take a file without them).
 *
 * Pure: the employee doors, the employee page and the AGI generator read it.
 */

/** TEXT50 in the AGI schema (arbetsgivardeklaration_component_1.1.xsd): at most 50 characters. */
export const AGI_TEXT50_MAX = 50
/** TEXT50 allows any character but < and >, and not only spaces (the trim and min length cover those). */
export const AGI_TEXT50_PATTERN = /^[^<>]+$/

/** The stored answer, as the employees row carries it. */
export interface WorkplaceAnswer {
  workplace_street?: string | null
  workplace_city?: string | null
  workplace_several?: boolean | null
  arbetsstallenummer?: number | null
}

/**
 * Why a tjänsteställe answer cannot be stored, or null: a street needs its
 * ort and an ort its street (S_186, S_187), and several tjänsteställen take
 * no address. Null and undefined both read as empty, so a create, a patch's
 * merged row and the database CHECKs agree.
 */
export function workplaceAnswerIssue(row: WorkplaceAnswer): { path: string[]; message: string } | null {
  const street = row.workplace_street ?? null
  const city = row.workplace_city ?? null
  if ((street === null) !== (city === null)) {
    return {
      path: [street === null ? 'workplace_street' : 'workplace_city'],
      message: 'Ange både arbetsplatsens gatuadress och ort, eller inget av dem',
    }
  }
  if (row.workplace_several === true && street !== null) {
    return { path: ['workplace_street'], message: 'Med flera tjänsteställen lämnas arbetsplatsens adress tom' }
  }
  return null
}

/** A tjänsteställe's street and ort, as fält 245 and 246 state them. */
export interface WorkplaceAddress {
  street: string
  city: string
}

/**
 * The company's tjänsteställe as company_settings stores it
 * (agi_workplace_street, agi_workplace_city; migration 20261211152913): the
 * answer for an employee without one of their own, "our employees work here
 * unless their page says otherwise". Stated explicitly by the company.
 */
export interface CompanyWorkplaceSetting {
  agi_workplace_street?: string | null
  agi_workplace_city?: string | null
}

/** The company's stated tjänsteställe, or null when it has stated none: then nothing is assumed. */
export function companyWorkplaceOf(settings: CompanyWorkplaceSetting | null | undefined): WorkplaceAddress | null {
  const street = settings?.agi_workplace_street?.trim() || null
  const city = settings?.agi_workplace_city?.trim() || null
  return street && city ? { street, city } : null
}

/**
 * Where an employee's answer comes from: their own tjänsteställe, several
 * tjänsteställen, the company's tjänsteställe (they have no answer of their
 * own), or none at all. Only 'none' leaves fält 245 and 246 out for want of
 * an answer.
 */
export type WorkplaceSource = 'own' | 'several' | 'company' | 'none'

export function workplaceSourceOf(row: WorkplaceAnswer | null | undefined, company: WorkplaceAddress | null): WorkplaceSource {
  if (row?.workplace_several === true) return 'several'
  if (row?.workplace_street?.trim() && row?.workplace_city?.trim()) return 'own'
  return company ? 'company' : 'none'
}

/** What the individuppgift states: fält 245 and 246 together, and fält 060. */
export interface AgiWorkplaceFields {
  /** Fält 245 and 246; null when the employee had several tjänsteställen or nothing is answered. */
  address: WorkplaceAddress | null
  /** Fält 060; null when none is given. */
  arbetsstallenummer: number | null
}

/**
 * The fields an individuppgift carries for the employee: their own one
 * tjänsteställe's street and ort, or without an answer of their own the
 * company's tjänsteställe when it has stated one; never for several. The
 * arbetsställenummer when one is given.
 */
export function agiWorkplaceFields(
  row: WorkplaceAnswer | null | undefined,
  company: WorkplaceAddress | null = null,
): AgiWorkplaceFields {
  const source = workplaceSourceOf(row, company)
  const address =
    source === 'own'
      ? { street: (row?.workplace_street ?? '').trim(), city: (row?.workplace_city ?? '').trim() }
      : source === 'company'
        ? company
        : null
  const number = row?.arbetsstallenummer
  return {
    address,
    arbetsstallenummer: typeof number === 'number' && Number.isInteger(number) && number >= 0 && number <= 99999 ? number : null,
  }
}

/**
 * The employees whose individuppgift would leave fält 245 and 246 out for
 * want of an answer: no tjänsteställe of their own, not several, and no
 * company tjänsteställe. Their names, in the order given. A warning only:
 * Skatteverket's controls (S_186, S_187) take a file without the fields, and
 * Accounted never guesses an address.
 */
export function employeesWithoutWorkplace<T extends WorkplaceAnswer & { first_name?: string | null; last_name?: string | null }>(
  rows: readonly T[],
  company: WorkplaceAddress | null,
): string[] {
  return rows
    .filter((row) => workplaceSourceOf(row, company) === 'none')
    .map((row) => [row.first_name, row.last_name].filter((part) => part && part.trim()).join(' ').trim())
    .filter((name) => name.length > 0)
}

/**
 * Why the company's tjänsteställe cannot be stored, or null: the street and
 * the ort travel together (S_186, S_187), set or cleared as a pair. Read on
 * the keys a save sends, so a save that leaves both out passes.
 */
export function companyWorkplaceIssue(changes: Record<string, unknown>): { path: string[]; message: string } | null {
  const hasStreet = 'agi_workplace_street' in changes && changes.agi_workplace_street !== undefined
  const hasCity = 'agi_workplace_city' in changes && changes.agi_workplace_city !== undefined
  if (!hasStreet && !hasCity) return null
  const street = hasStreet ? changes.agi_workplace_street : undefined
  const city = hasCity ? changes.agi_workplace_city : undefined
  if (!hasStreet || !hasCity || (street === null) !== (city === null)) {
    return {
      path: [street === null || !hasStreet ? 'agi_workplace_street' : 'agi_workplace_city'],
      message: 'Ange både tjänsteställets gatuadress och ort, eller inget av dem',
    }
  }
  return null
}

/** The edit form's answer: one tjänsteställe, several, or not answered (''). */
export type WorkplaceMode = '' | 'single' | 'several'

/** The answer a stored row gives the edit form. */
export function workplaceModeOf(row: WorkplaceAnswer | null | undefined): WorkplaceMode {
  if (row?.workplace_several === true) return 'several'
  if (row?.workplace_street && row?.workplace_city) return 'single'
  return ''
}

/**
 * The employee PATCH keys for the answer the edit form leaves: only what
 * differs from the stored row, so an unrelated save never writes these
 * columns. Several tjänsteställen clear the address; not answered clears
 * everything but the arbetsställenummer, which is its own field.
 */
export function workplaceEditPatch(
  mode: WorkplaceMode,
  typed: { street: string; city: string; arbetsstallenummer: string },
  stored: WorkplaceAnswer | null | undefined,
): Record<string, string | number | boolean | null> {
  const want = {
    workplace_several: mode === 'several',
    workplace_street: mode === 'single' ? typed.street.trim() || null : null,
    workplace_city: mode === 'single' ? typed.city.trim() || null : null,
  }
  const patch: Record<string, string | number | boolean | null> = {}
  if (want.workplace_several !== (stored?.workplace_several === true)) patch.workplace_several = want.workplace_several
  if (want.workplace_street !== (stored?.workplace_street ?? null)) patch.workplace_street = want.workplace_street
  if (want.workplace_city !== (stored?.workplace_city ?? null)) patch.workplace_city = want.workplace_city
  const number = typed.arbetsstallenummer.trim()
  // A number the field cannot hold is sent as typed, for the server to refuse.
  const wantNumber = number === '' ? null : /^\d+$/.test(number) ? Number(number) : number
  if (wantNumber !== (stored?.arbetsstallenummer ?? null)) patch.arbetsstallenummer = wantNumber
  return patch
}

