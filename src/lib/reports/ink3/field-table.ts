import { sruIncomeYear, sruPeriodSuffix } from '@/lib/reports/sru/envelope'
import table2025P4 from './field-table-2025P4.json'
import table2026P4 from './field-table-2026P4.json'

/**
 * Skatteverket's INK3 field codes, pinned per SKV269 edition.
 *
 * Each table is derived from the field-name xls files Skatteverket publishes
 * in an edition's SKV269 package (INK3R, INK3S, INK3SUF) and records the
 * file names, their sha256 and the package it came from. An edition holds
 * until the next one is published, and its package lists the
 * beskattningsperioder it covers (for 2025P4: 2025P4 and 2026P1 to 2026P3;
 * for 2026P4: 2026P4 and 2027P1 to 2027P3); the table records that list as
 * `covers`. A räkenskapsår files with the edition that covers its own
 * period, not the newest one: one ending 2026-06-30 (2026P2) takes the
 * 2025P4 codes, without 2026P4's new INK3S 8037. The engine never guesses a code:
 * a räkenskapsår whose beskattningsperiod no table covers is refused with
 * TAX_DECL_INK3_PERIOD_NOT_SUPPORTED, and the next edition is one more JSON
 * file derived the same way, plus one line below.
 *
 * Labels are Skatteverket's form labels and stay Swedish in both locales.
 */

export type Ink3Blankett = 'INK3R' | 'INK3S' | 'INK3SUF'

/** INK3R's income statement has two columns: what the books say, and the taxable part. */
export type Ink3Column = 'bokforing' | 'skattepliktig'

/**
 * Value sets from the package's Vardeforrad file: Numeriskt_A is any whole
 * krona amount, Numeriskt_B a non-negative one, Numeriskt_N 0 to 100 and
 * Numeriskt_G 1 to 100 (INK3SUF 8614, the share of a fastighet let out:
 * Numeriskt_G in 2025P4, Numeriskt_N from 2026P4), Str_X a ticked box ("X")
 * and Str_36 at most 36 characters of text.
 */
export type Ink3Datatyp = 'Numeriskt_A' | 'Numeriskt_B' | 'Numeriskt_N' | 'Numeriskt_G' | 'Str_X' | 'Str_36'

export interface Ink3FieldDefinition {
  code: string
  blankett: Ink3Blankett
  /** The printed row, e.g. '5.1', '6.2', '7.3a', '4.12'; null for an unnumbered box. */
  ruta: string | null
  label: string
  /** The xls attribute text, whitespace collapsed. */
  attribute: string
  datatyp: Ink3Datatyp
  mandatory: boolean
  /** The printed sign: '+' adds, '-' subtracts, '*' a stated amount. */
  sign: '+' | '-' | '*' | null
  rule: string | null
  column: Ink3Column | null
}

export interface Ink3FieldTable {
  /** The edition: the beskattningsperiod the SKV269 package is published from, e.g. '2026P4'. */
  beskattningsperiod: string
  /** Every beskattningsperiod the edition's package lists as covered, the edition's own first. */
  covers: readonly string[]
  source: {
    package: string
    packageSha256: string | null
    fetchedAt: string
    files: ReadonlyArray<{ blankett: Ink3Blankett | null; file: string; sha256: string }>
  }
  datatypes: Readonly<Record<string, string>>
  notes: Readonly<Record<string, string>>
  fields: readonly Ink3FieldDefinition[]
  byCode: ReadonlyMap<string, Ink3FieldDefinition>
}

interface RawTable {
  beskattningsperiod: string
  source: Ink3FieldTable['source']
  covers: string[]
  datatypes: Record<string, string>
  notes: Record<string, string>
  fields: Array<Omit<Ink3FieldDefinition, 'blankett' | 'datatyp' | 'sign' | 'column'> & {
    blankett: string
    datatyp: string
    sign: string | null
    column: string | null
  }>
}

function buildTable(raw: RawTable): Ink3FieldTable {
  const fields = raw.fields as unknown as Ink3FieldDefinition[]
  return {
    beskattningsperiod: raw.beskattningsperiod,
    covers: raw.covers,
    source: raw.source,
    datatypes: raw.datatypes,
    notes: raw.notes,
    fields,
    byCode: new Map(fields.map((field) => [field.code, field])),
  }
}

/** Every pinned table, keyed by edition. Add an edition here, never a guess in code. */
export const INK3_FIELD_TABLES: Readonly<Record<string, Ink3FieldTable>> = {
  '2025P4': buildTable(table2025P4 as RawTable),
  '2026P4': buildTable(table2026P4 as RawTable),
}

/** The beskattningsperiod a räkenskapsår belongs to, from its last day: '2026P4' for 2026-12-31. */
export function ink3Beskattningsperiod(periodEnd: string): string {
  return `${sruIncomeYear(periodEnd)}${sruPeriodSuffix(periodEnd)}`
}

export class Ink3PeriodNotSupportedError extends Error {
  readonly code = 'TAX_DECL_INK3_PERIOD_NOT_SUPPORTED'
  constructor(
    readonly beskattningsperiod: string,
    readonly supported: readonly string[],
  ) {
    super(
      `INK3-underlaget finns för beskattningsperiod ${supported.join(', ')}. Räkenskapsåret hör till ${beskattningsperiod}, och Skatteverkets fältkoder för den perioden är inte inlagda.`,
    )
    this.name = 'Ink3PeriodNotSupportedError'
  }
}

/** The pinned table whose edition covers the räkenskapsår ending `periodEnd`; throws when none does. */
export function resolveInk3FieldTable(periodEnd: string): Ink3FieldTable {
  const period = ink3Beskattningsperiod(periodEnd)
  const tables = Object.values(INK3_FIELD_TABLES)
  const table = tables.find((candidate) => candidate.covers.includes(period))
  if (!table) throw new Ink3PeriodNotSupportedError(period, tables.flatMap((candidate) => candidate.covers))
  return table
}
