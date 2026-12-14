import ink2Elements from './generated/ink2-elements.json'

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
 *   true   "8040 (ja), 8041 (nej)": the ja box, a boolean true
 *   false  the nej box, a boolean false
 */
export type FieldCodeRole = 'value' | 'plus' | 'minus' | 'true' | 'false'

export interface IncomeTaxXbrlElement {
  /** The element's name, e.g. 'Nettoomsattning'. */
  name: string
  /** The namespace prefix (the workbook's Tillhör), e.g. 'se-gen-base'. */
  prefix: string
  /** The workbook's Radrubrik: the form's wording, Swedish in every locale. */
  label: string
  /** The XBRL datatype, e.g. 'xbrli:monetaryItemType'. */
  datatype: string
  periodType: 'duration' | 'instant'
  balance: 'debit' | 'credit' | null
  /** The workbook's Min värde and Max värde. */
  min: number | null
  max: number | null
  /** "(obligatoriskt fält)": Organisationsnummer and the räkenskapsår's first and last day. */
  mandatory: boolean
  /** The workbook's Fältkod as printed; 'PersOrgNr' for the organisationsnummer. */
  faltkod: string | null
  codes: ReadonlyArray<{ code: string; role: FieldCodeRole }>
  /** The workbook's Regel as printed. */
  rule: string | null
  /** "Får ej förekomma om <element> finns med och den <> 0": that element. */
  excludedWhenNonZero: string | null
  /** The totals the element is a term of (Summeringsterm; Operator plus is 1, minus is -1). */
  summations: ReadonlyArray<{ total: string; weight: 1 | -1 }>
  /** The workbook rows the element is on: two for AretsResultat, the form's only repeat. */
  rows: readonly number[]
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
  byCode: ReadonlyMap<string, { element: IncomeTaxXbrlElement; role: FieldCodeRole }>
  byName: ReadonlyMap<string, IncomeTaxXbrlElement>
}

interface RawElementMap {
  form: IncomeTaxForm
  versions: Record<string, { entryPoint: string; namespaces: Record<string, string>; elements: IncomeTaxXbrlElement[] }>
}

const ELEMENT_MAPS: Partial<Record<IncomeTaxForm, RawElementMap>> = {
  INK2: ink2Elements as unknown as RawElementMap,
}

const built = new Map<string, IncomeTaxXbrlTaxonomy>()

/** The taxonomy version's elements for the form, or null when the map does not hold that version. */
export function incomeTaxXbrlTaxonomy(form: IncomeTaxForm, version: string): IncomeTaxXbrlTaxonomy | null {
  const key = `${form} ${version}`
  const cached = built.get(key)
  if (cached) return cached
  const raw = ELEMENT_MAPS[form]?.versions[version]
  if (!raw) return null
  const byCode = new Map<string, { element: IncomeTaxXbrlElement; role: FieldCodeRole }>()
  for (const element of raw.elements) {
    for (const { code, role } of element.codes) byCode.set(code, { element, role })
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
