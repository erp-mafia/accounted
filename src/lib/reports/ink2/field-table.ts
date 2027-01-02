import { sruIncomeYear, sruPeriodSuffix } from '@/lib/reports/sru/envelope'
import table2025P4 from './field-table-2025P4.json'
import table2026P4 from './field-table-2026P4.json'

/**
 * Skatteverket's INK2, INK2R and INK2S field codes, pinned per SKV269 edition.
 *
 * Each table is derived from the field-name xls files Skatteverket publishes
 * in an edition's package ("Ändringar från och med 2026P4" on Teknisk
 * information om filöverföring) and records the file names, their sha256 and
 * the package. An edition holds until the next one is published ("Om inga
 * ändringar sker på en blankett mellan två beskattningsperioder så gäller den
 * senaste blankettutgåvan i SKV269 tills vidare"); `covers` lists the
 * beskattningsperioder it is the edition of, and `coversSource` says why.
 * The next edition is one more JSON file derived the same way, plus one line
 * below.
 *
 * Unlike INK3 the declaration is not refused outside the pinned periods: an
 * INK2 for a later period follows the newest edition, which holds until a
 * new one is published, and one for an earlier period the oldest, and the
 * declaration says so (resolveInk2FieldTable's `exact`).
 *
 * Labels are Skatteverket's form labels and stay Swedish in both locales.
 */

export type Ink2Blankett = 'INK2' | 'INK2R' | 'INK2S'

export interface Ink2FieldDefinition {
  code: string
  blankett: Ink2Blankett
  /** The printed row, e.g. '1.1', '2.36', '4.3a'; null for an unnumbered box. */
  ruta: string | null
  label: string
  /** The xls attribute text, whitespace collapsed. */
  attribute: string
  /** The Vardeforrad value set, e.g. 'Numeriskt_A' (any whole krona), 'Numeriskt_B' (0 and up), 'Str_X'. */
  datatyp: string
  mandatory: boolean
  /** The printed sign: '+' adds, '-' subtracts, '*' a stated amount. */
  sign: '+' | '-' | '*' | null
  rule: string | null
}

export interface Ink2FieldTable {
  /** The edition: the beskattningsperiod the package is published from, e.g. '2026P4'. */
  beskattningsperiod: string
  /** Every beskattningsperiod the edition is the one of. */
  covers: readonly string[]
  coversSource: string
  source: {
    package: string
    packageSha256: string | null
    fetchedAt: string
    files: ReadonlyArray<{ blankett: Ink2Blankett | null; file: string; sha256: string }>
  }
  datatypes: Readonly<Record<string, string>>
  fields: readonly Ink2FieldDefinition[]
  /** The fields per blankett by code: 7011 and 7012 sit on all three. */
  byBlankett: Readonly<Record<Ink2Blankett, ReadonlyMap<string, Ink2FieldDefinition>>>
}

interface RawTable {
  beskattningsperiod: string
  covers: string[]
  coversSource: string
  source: Ink2FieldTable['source']
  datatypes: Record<string, string>
  fields: Array<Omit<Ink2FieldDefinition, 'blankett' | 'sign'> & { blankett: string; sign: string | null }>
}

function buildTable(raw: RawTable): Ink2FieldTable {
  const fields = raw.fields as unknown as Ink2FieldDefinition[]
  const on = (blankett: Ink2Blankett) =>
    new Map(fields.filter((field) => field.blankett === blankett).map((field) => [field.code, field]))
  return {
    beskattningsperiod: raw.beskattningsperiod,
    covers: raw.covers,
    coversSource: raw.coversSource,
    source: raw.source,
    datatypes: raw.datatypes,
    fields,
    byBlankett: { INK2: on('INK2'), INK2R: on('INK2R'), INK2S: on('INK2S') },
  }
}

/** Every pinned table, oldest first. Add an edition here, never a guess in code. */
export const INK2_FIELD_TABLES: Readonly<Record<string, Ink2FieldTable>> = {
  '2025P4': buildTable(table2025P4 as RawTable),
  '2026P4': buildTable(table2026P4 as RawTable),
}

/** The beskattningsperiod a räkenskapsår belongs to, from its last day: '2026P2' for 2026-06-30. */
export function ink2Beskattningsperiod(periodEnd: string): string {
  return `${sruIncomeYear(periodEnd)}${sruPeriodSuffix(periodEnd)}`
}

/** Orders '2026P2' before '2026P4' before '2027P1'. */
function periodKey(period: string): number {
  return Number(period.slice(0, 4)) * 10 + Number(period.slice(5))
}

export interface ResolvedInk2FieldTable {
  table: Ink2FieldTable
  /** The räkenskapsår's beskattningsperiod. */
  beskattningsperiod: string
  /** False when no pinned edition covers the period and the nearest one is used. */
  exact: boolean
}

/**
 * The edition for the räkenskapsår ending `periodEnd`: the one that covers its
 * beskattningsperiod, else the newest before it (it holds until a new edition
 * is published), else the oldest.
 */
export function resolveInk2FieldTable(periodEnd: string): ResolvedInk2FieldTable {
  const beskattningsperiod = ink2Beskattningsperiod(periodEnd)
  const tables = Object.values(INK2_FIELD_TABLES)
  const covering = tables.find((table) => table.covers.includes(beskattningsperiod))
  if (covering) return { table: covering, beskattningsperiod, exact: true }
  const earlier = tables.filter((table) => periodKey(table.beskattningsperiod) <= periodKey(beskattningsperiod))
  return { table: earlier.at(-1) ?? tables[0], beskattningsperiod, exact: false }
}

/** Whether the return for the räkenskapsår has 1.16 Underlag för skattereduktion gåva (1581): 2026P4 on. */
export function hasGavaField(periodEnd: string): boolean {
  return resolveInk2FieldTable(periodEnd).table.byBlankett.INK2.has('1581')
}

/** Why a declaration follows an edition that does not cover its period, as a Swedish warning. */
export function ink2FieldTableWarning(resolved: ResolvedInk2FieldTable): string | null {
  if (resolved.exact) return null
  return `Skatteverkets fältkoder för beskattningsperiod ${resolved.beskattningsperiod} är inte inlagda. SRU-filen följer utgåvan från ${resolved.table.beskattningsperiod}: kontrollera att Skatteverket inte har publicerat en ny utgåva av INK2 för perioden.`
}

/** The codes on `blankett` whose value set is "Heltal: 0 - 999999999999" (Numeriskt_B). */
export function ink2NonNegativeCodes(table: Ink2FieldTable, blankett: Ink2Blankett): ReadonlySet<string> {
  return new Set(
    [...table.byBlankett[blankett].values()].filter((field) => field.datatyp === 'Numeriskt_B').map((field) => field.code),
  )
}
