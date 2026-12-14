import ink2Elements from './generated/ink2-elements.json'
import ink3Elements from './generated/ink3-elements.json'

/**
 * The XBRL element each inkomstdeklaration field code is filed under, per
 * taxonomy version.
 *
 * Skatteverket's API Inkomstdeklaration 2-4 takes the declaration as XBRL, and
 * the taxonomy itself no longer names the form's field codes ("Samtliga
 * fältkoder i taxonomin har tagits bort", Guide till taxonomin för
 * Inkomstdeklaration 2, 2026-08-31). Skatteverket's workbook "INK2 alla
 * versioner - Presentation av taxonomins innehåll och utformning" does, in
 * its column Fältkod. generated/ink2-elements.json is derived from that
 * workbook, one sheet per taxonomy version, and checked against the taxonomy
 * package by scripts/generate-income-tax-xbrl-map.ts; never edit it by hand.
 * The version a räkenskapsår uses is taxonomyFor() (taxonomy.ts).
 */

export type IncomeTaxForm = 'INK2' | 'INK3'

/**
 * How a field code is filed into its element, from the workbook's Fältkod:
 *   value  "7104": the amount as it is
 *   plus   "7411 (+), 7510 (-)": one element for both boxes, the plus box's
 *          amount counted up and the minus box's counted down ("I INK2-taxonomin
 *          har vi i dessa fall bara med ett begrepp där antingen ett positivt
 *          eller negativt värde anges", Guide till taxonomin för
 *          Inkomstdeklaration 2, 2026-08-31, 2.1.3)
 *   minus  the minus box of such a pair
 *   true   "8040 (ja), 8041 (nej)": the ja box, a boolean true; also a lone
 *          ja box ("8854 (ja)")
 *   false  the nej box, a boolean false
 *   member the box of one value of an enumeration (INK3SUF's ändamål): the
 *          element's value is that domain member's QName
 */
export type FieldCodeRole = 'value' | 'plus' | 'minus' | 'true' | 'false' | 'member'

/** A box filed into an element, with its own limits where its part of the form has others. */
export interface IncomeTaxXbrlCode {
  code: string
  role: FieldCodeRole
  /** For role member: the domain member, "prefix:Name". */
  member?: string
  min?: number | null
  max?: number | null
}

export interface IncomeTaxXbrlElement {
  /** The element's name, e.g. 'Nettoomsattning'. */
  name: string
  /** The namespace prefix (the workbook's Tillhör), e.g. 'se-gen-base'. */
  prefix: string
  /** The workbook's Radrubrik: the form's wording, Swedish in every locale. */
  label: string
  /** The XBRL datatype, e.g. 'xbrli:monetaryItemType'; '' for a tuple. */
  datatype: string
  /** Null for a tuple. */
  periodType: 'duration' | 'instant' | null
  balance: 'debit' | 'credit' | null
  /** The workbook's Min värde and Max värde. */
  min: number | null
  max: number | null
  /** "(obligatoriskt fält)": Organisationsnummer and the räkenskapsår's first and last day. */
  mandatory: boolean
  /** The workbook's Fältkod as printed; 'PersOrgNr' for the organisationsnummer. */
  faltkod: string | null
  codes: readonly IncomeTaxXbrlCode[]
  /** The workbook's Regel as printed. */
  rule: string | null
  /** "Får ej förekomma om <element> finns med och den <> 0": that element. */
  excludedWhenNonZero: string | null
  /** The totals the element is a term of (Summeringsterm; Operator plus is 1, minus is -1). */
  summations: ReadonlyArray<{ total: string; weight: 1 | -1 }>
  /** The workbook rows the element is on: two for INK2's AretsResultat and for nine INK3 elements. */
  rows: readonly number[]
  /** A tuple's members, by element name. */
  members?: readonly string[]
  /** The tuple the element is a member of. */
  tuple?: string
  /** An enumeration's domain members ("prefix:Name"), each with its form label and the box that picks it. */
  enumeration?: ReadonlyArray<{ member: string; label: string; code: string | null }>
  /** The longest text the element takes (Max värde "N tecken"). */
  maxLength?: number
  /** Regel "Obligatorisk i tuple". */
  requiredInTuple?: true
}

export interface IncomeTaxXbrlTaxonomy {
  form: IncomeTaxForm
  /** The taxonomy version, e.g. '2026-08-31'. */
  version: string
  /** The instance's schemaRef: the package's entry point for the version. */
  entryPoint: string
  /** The namespace of every prefix an element of the version uses. */
  namespaces: Readonly<Record<string, string>>
  elements: readonly IncomeTaxXbrlElement[]
  /** A field code's element and how the code is filed into it. */
  byCode: ReadonlyMap<string, { element: IncomeTaxXbrlElement } & IncomeTaxXbrlCode>
  byName: ReadonlyMap<string, IncomeTaxXbrlElement>
}

interface RawElementMap {
  form: IncomeTaxForm
  versions: Record<string, { entryPoint: string; namespaces: Record<string, string>; elements: IncomeTaxXbrlElement[] }>
}

const ELEMENT_MAPS: Partial<Record<IncomeTaxForm, RawElementMap>> = {
  INK2: ink2Elements as unknown as RawElementMap,
  INK3: ink3Elements as unknown as RawElementMap,
}

const built = new Map<string, IncomeTaxXbrlTaxonomy>()

/** The taxonomy version's elements for the form, or null when the map does not hold that version. */
export function incomeTaxXbrlTaxonomy(form: IncomeTaxForm, version: string): IncomeTaxXbrlTaxonomy | null {
  const key = `${form} ${version}`
  const cached = built.get(key)
  if (cached) return cached
  const raw = ELEMENT_MAPS[form]?.versions[version]
  if (!raw) return null
  const byCode = new Map<string, { element: IncomeTaxXbrlElement } & IncomeTaxXbrlCode>()
  for (const element of raw.elements) {
    for (const code of element.codes) byCode.set(code.code, { element, ...code })
  }
  const taxonomy: IncomeTaxXbrlTaxonomy = {
    form,
    version,
    entryPoint: raw.entryPoint,
    namespaces: raw.namespaces,
    elements: raw.elements,
    byCode,
    byName: new Map(raw.elements.map((element) => [element.name, element])),
  }
  built.set(key, taxonomy)
  return taxonomy
}

/** The taxonomy versions the map holds for the form, oldest first. */
export function incomeTaxXbrlVersions(form: IncomeTaxForm): string[] {
  return Object.keys(ELEMENT_MAPS[form]?.versions ?? {}).sort()
}
