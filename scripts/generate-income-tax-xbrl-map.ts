#!/usr/bin/env npx tsx
/**
 * Generate the inkomstdeklaration XBRL maps from Skatteverket's own files.
 *
 * Skatteverket's API Inkomstdeklaration 2-4 takes the declaration as plain
 * XBRL ("Inlämning av inkomstdeklaration stöds i XBRL-format", Tjänstebeskrivning
 * Inkomstdeklaration 2-4 v1.04, 2.3). Which element a field code is filed
 * under is published in Skatteverket's workbooks only: the taxonomy no longer
 * carries the codes ("Samtliga fältkoder i taxonomin har tagits bort", Guide
 * till taxonomin för Inkomstdeklaration 2, 2026-08-31), and the workbook has
 * the column "Fältkod" "för att visa respektive elements koppling till
 * deklarationens fältkoder" (Utvecklarportalen, Inkomstdeklaration 2-4,
 * Översikt). Which taxonomy version a räkenskapsår uses is Skatteverket's
 * table of användningsperioder: "Angivna versioner av taxonomierna MÅSTE
 * användas" (Tillämpningsanvisning, Inkomstdeklarationer med bilagor i
 * XBRL-format v1.2, 2.1.1).
 *
 * Sources, byte-identical copies under docs/reference/:
 *   - inkomstdeklaration/ink2-alla-versioner---...-v11.xlsx: INK2 alla
 *     versioner, Presentation av taxonomins innehåll och utformning v1.1,
 *     one sheet per taxonomy version
 *   - inkomstdeklaration/anvndningsperioder-fr-olika-taxonomiversioner-v12.xlsx:
 *     Användningsperioder för olika taxonomiversioner v1.2
 *   - bokslut/taxonomi/taxonomi-paket-2026-08-31.zip: the taxonomy package,
 *     which holds every INK2 version from 2022-05-24
 *
 * The workbook is read, then held against the package, and a disagreement
 * stops the generator: every element is declared in the package with the
 * workbook's datatype, period type and balance; the form's presentation
 * holds exactly the workbook's elements; the workbook's Summeringsterm and
 * Operator are exactly the form's calculation arcs; and where the taxonomy
 * still carries its own Fältkod references (2024-09-12) they are the
 * workbook's. Two official sources that disagree are a question for
 * Skatteverket, not something to resolve here.
 *
 * Output: src/lib/reports/income-tax-xbrl/generated/{ink2-elements,taxonomy-periods}.json,
 * deterministic, one element per line. `--check` fails when a committed file
 * is stale; the unit test income-tax-xbrl/__tests__/element-map.test.ts makes
 * the same comparison in CI.
 *
 * Usage:
 *   npx tsx scripts/generate-income-tax-xbrl-map.ts          # write the files
 *   npx tsx scripts/generate-income-tax-xbrl-map.ts --check  # compare only
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as XLSX from 'xlsx'
import JSZip from 'jszip'
import type { FieldCodeRole } from '../src/lib/reports/income-tax-xbrl/element-map'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REFERENCE_DIR = 'docs/reference/inkomstdeklaration'
const PACKAGE_FILE = 'docs/reference/bokslut/taxonomi/taxonomi-paket-2026-08-31.zip'
const PACKAGE_ROOT = 'taxonomi-paket-2026-08-31/'
export const OUT_DIR = 'src/lib/reports/income-tax-xbrl/generated'

const PORTAL = 'https://www7.skatteverket.se/portal-wapi/open/apier-och-oppna-data/utvecklarportalen/v1/getExcelFile/'

interface SourceFile {
  title: string
  url: string
  /** Repository-relative path of the byte-identical copy. */
  file: string
  fetchedAt: string
}

const USAGE_PERIODS: SourceFile = {
  title: 'Användningsperioder för olika taxonomiversioner v1.2',
  url: `${PORTAL}anvndningsperioder-fr-olika-taxonomiversioner-v12`,
  file: `${REFERENCE_DIR}/anvndningsperioder-fr-olika-taxonomiversioner-v12.xlsx`,
  fetchedAt: '2026-12-09',
}

export interface FormSpec {
  form: 'INK2' | 'INK3'
  /** The entry point's name in the package manifest after the version, e.g. "[2026-08-31] Inkomstdeklaration 2". */
  entryPointName: string
  workbook: SourceFile
  /** The taxonomy versions Accounted files: the workbook sheets of the same names. */
  versions: readonly string[]
  outFile: string
}

export const FORMS: readonly FormSpec[] = [
  {
    form: 'INK2',
    entryPointName: 'Inkomstdeklaration 2',
    workbook: {
      title: 'INK2 alla versioner - Presentation av taxonomins innehåll och utformning v1.1',
      url: `${PORTAL}ink2-alla-versioner---presentation-av-taxonomins-innehll-och-utformning-v11`,
      file: `${REFERENCE_DIR}/ink2-alla-versioner---presentation-av-taxonomins-innehll-och-utformning-v11.xlsx`,
      fetchedAt: '2026-12-09',
    },
    // The versions of the räkenskapsår the INK2 engine's field tables
    // reach: 2024P4 to 2026P3 and 2026P4 on (Användningsperioder v1.2).
    versions: ['2024-09-12', '2026-08-31'],
    outFile: 'ink2-elements.json',
  },
  {
    form: 'INK3',
    entryPointName: 'Inkomstdeklaration 3',
    workbook: {
      title: 'INK3 alla versioner - Presentation av taxonomins innehåll och utformning v1.1',
      url: `${PORTAL}ink3-alla-versioner---presentation-av-taxonomins-innehll-och-utformning-v11`,
      file: `${REFERENCE_DIR}/ink3-alla-versioner---presentation-av-taxonomins-innehll-och-utformning-v11.xlsx`,
      fetchedAt: '2026-12-09',
    },
    // Every INK3 version there is (Användningsperioder v1.2: 2024P4 to
    // 2026P3 and 2026P4 on); the INK3 engine's field tables (2025P4, 2026P4)
    // fall in the two.
    versions: ['2024-09-12', '2026-08-31'],
    outFile: 'ink3-elements.json',
  },
]

// ---------------------------------------------------------------------------
// Output shapes (read by src/lib/reports/income-tax-xbrl/element-map.ts)
// ---------------------------------------------------------------------------

export interface ElementOut {
  name: string
  prefix: string
  /** The workbook's Radrubrik: the form's own wording. */
  label: string
  /** The XBRL datatype; '' for a tuple, which has none. */
  datatype: string
  /** Null for a tuple, which has no context. */
  periodType: 'duration' | 'instant' | null
  balance: 'debit' | 'credit' | null
  min: number | null
  max: number | null
  mandatory: boolean
  /** The workbook's Fältkod, verbatim; null for none. */
  faltkod: string | null
  /** The boxes filed into the element; min and max on a box whose row has other limits than the element's first. */
  codes: Array<{ code: string; role: FieldCodeRole; member?: string; min?: number | null; max?: number | null }>
  /** The workbook's Regel, whitespace collapsed; null for none. */
  rule: string | null
  /** "Får ej förekomma om <element> finns med och den <> 0": that element's name. */
  excludedWhenNonZero: string | null
  /** The totals the element is a term of (Summeringsterm, Operator plus = 1, minus = -1). */
  summations: Array<{ total: string; weight: 1 | -1 }>
  /** The workbook rows (1-based) the element is on. */
  rows: number[]
  /** A tuple's members, by element name, in the workbook's order. */
  members?: string[]
  /** The tuple the element is a member of. */
  tuple?: string
  /** An enumeration's domain members ("prefix:Name"), each with its form label and the box that picks it. */
  enumeration?: Array<{ member: string; label: string; code: string | null }>
  /** Max värde "N tecken": the longest text the element takes. */
  maxLength?: number
  /** Regel "Obligatorisk i tuple". */
  requiredInTuple?: true
}

interface VersionOut {
  sheet: string
  entryPoint: string
  namespaces: Record<string, string>
  elements: ElementOut[]
}

interface UsagePeriodOut {
  blankett: string
  skvNr: string
  utgava: string
  taxonomyVersion: string
  perioder: string
  rakenskapsarSlutarFrom: string
  rakenskapsarSlutarTom: string | null
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function readSource(path: string): Buffer {
  return readFileSync(join(ROOT, path))
}

function cell(row: readonly unknown[], index: number): string {
  const value = index >= 0 ? row[index] : undefined
  if (value === null || value === undefined) return ''
  return String(value).replace(/\s+/g, ' ').trim()
}

function sheetRows(workbook: XLSX.WorkBook, sheet: string, file: string): unknown[][] {
  const ws = workbook.Sheets[sheet]
  if (!ws) throw new Error(`${file}: no sheet "${sheet}"`)
  return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '', raw: true })
}

/** The index of a header, the first one when the sheet repeats it (the reference columns do). */
function column(header: readonly unknown[], name: string, file: string): number {
  const index = header.findIndex((value) => cell([value], 0) === name)
  if (index < 0) throw new Error(`${file}: no column "${name}"`)
  return index
}

function attrOf(attrText: string, name: string): string | null {
  const m = attrText.match(new RegExp(`(?:^|\\s)${name.replace(/[:.]/g, '\\$&')}="([^"]*)"`))
  return m ? m[1] : null
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** JSON with every array of objects written one object per line, so a diff shows one element per changed line. */
export function stableJson(value: unknown, indent = ''): string {
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    if (value.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item))) {
      return `[\n${value.map((item) => `${inner}${JSON.stringify(item)}`).join(',\n')}\n${indent}]`
    }
    return JSON.stringify(value)
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length === 0) return '{}'
    return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${stableJson(item, inner)}`).join(',\n')}\n${indent}}`
  }
  return JSON.stringify(value)
}

// ---------------------------------------------------------------------------
// The workbook
// ---------------------------------------------------------------------------

/** The Fältkod column: "7104", "7411 (+), 7510 (-)", "7450/7650 (+), 7550/7750 (-)", "8040 (ja), 8041 (nej)", "PersOrgNr". */
export function parseFaltkod(text: string, where: string): Array<{ code: string; role: FieldCodeRole }> {
  if (text === '' || text === 'PersOrgNr') return []
  if (/^\d+$/.test(text)) return [{ code: text, role: 'value' }]
  const signed = text.match(/^(\d+(?:\/\d+)*) \(\+\), (\d+(?:\/\d+)*) \(-\)$/)
  if (signed) {
    return [
      ...signed[1].split('/').map((code) => ({ code, role: 'plus' as const })),
      ...signed[2].split('/').map((code) => ({ code, role: 'minus' as const })),
    ]
  }
  const lone = text.match(/^(\d+) \(ja\)$/)
  if (lone) return [{ code: lone[1], role: 'true' }]
  const boolean = text.match(/^(\d+) \(ja\), (\d+) \(nej\)$/)
  if (boolean) {
    return [
      { code: boolean[1], role: 'true' },
      { code: boolean[2], role: 'false' },
    ]
  }
  throw new Error(`${where}: Fältkod "${text}" has a form the generator does not read`)
}

const MANDATORY_RULES = new Set([
  'NNNNNNNNNK (N=0-9,K=kontrollsiffra) (obligatoriskt fält)',
  'ÅÅÅÅ-MM-DD (obligatoriskt fält)',
])
const EXCLUSION_RULE = /^Får ej förekomma om (.+) finns med och den <> 0\.$/
const REQUIRED_IN_TUPLE = 'Obligatorisk i tuple'

function parseLimit(text: string, where: string): number | null {
  if (text === '') return null
  const plain = text.replace(/[\s,]/g, '')
  if (!/^-?\d+(\.\d+)?$/.test(plain)) throw new Error(`${where}: limit "${text}" is not a number`)
  const value = Number(plain)
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error(`${where}: limit "${text}" is out of range`)
  return value
}

interface WorkbookRow {
  row: number
  /** The Radrubrik column the label is in: deeper rows sit inside a tuple or under an enumeration. */
  level: number
  /** An element, a tuple, or an enumeration's domain member (abstract, with the box that picks it). */
  kind: 'item' | 'tuple' | 'member'
  name: string
  prefix: string
  label: string
  datatype: string
  periodType: 'duration' | 'instant' | null
  balance: 'debit' | 'credit' | null
  min: number | null
  max: number | null
  maxLength: number | null
  faltkod: string
  rule: string
  summationGroup: string
  operator: string
}

function readWorkbookSheet(workbook: XLSX.WorkBook, sheet: string, file: string): WorkbookRow[] {
  const rows = sheetRows(workbook, sheet, file)
  const header = rows[0] ?? []
  const col = {
    name: column(header, 'Elementnamn', file),
    prefix: column(header, 'Tillhör', file),
    abstract: column(header, 'Abstrakt', file),
    datatype: column(header, 'Datatyp', file),
    min: column(header, 'Min värde', file),
    max: column(header, 'Max värde', file),
    summationGroup: column(header, 'Summeringsterm', file),
    operator: column(header, 'Operator', file),
    rule: column(header, 'Regel', file),
    faltkod: column(header, 'Fältkod', file),
    balance: column(header, 'Saldo', file),
    periodType: column(header, 'Periodtyp', file),
    type: column(header, 'Typ', file),
  }
  if (cell(header, 0) !== 'Radrubrik') throw new Error(`${file} ${sheet}: the first column is not Radrubrik`)
  const out: WorkbookRow[] = []
  rows.slice(1).forEach((row, index) => {
    const name = cell(row, col.name)
    if (name === '') return
    const where = `${file} ${sheet} row ${index + 2}`
    const abstract = cell(row, col.abstract)
    if (abstract !== 'true' && abstract !== 'false') throw new Error(`${where}: Abstrakt is "${abstract}"`)
    const typ = cell(row, col.type)
    if (typ !== 'item' && typ !== 'tuple') throw new Error(`${where}: Typ "${typ}"`)
    const datatype = cell(row, col.datatype)
    // An abstract row is a heading, except an enumeration's domain member,
    // which carries the box that picks it (INK3SUF's ändamål).
    const kind = typ === 'tuple' ? 'tuple' : abstract === 'false' ? 'item' : datatype === 'nonnum:domainItemType' ? 'member' : null
    if (kind === null) return
    if (kind === 'tuple' && abstract !== 'false') throw new Error(`${where}: an abstract tuple`)
    // Radrubrik is indented over the columns before Elementnamn: the first one filled.
    let label = ''
    let level = -1
    for (let c = 0; c < col.name && label === ''; c++) {
      label = cell(row, c)
      level = c
    }
    const periodType = cell(row, col.periodType)
    if (kind === 'tuple' ? periodType !== '' : periodType !== 'duration' && periodType !== 'instant') {
      throw new Error(`${where}: Periodtyp "${periodType}"`)
    }
    const balance = cell(row, col.balance)
    if (balance !== '' && balance !== 'debit' && balance !== 'credit') throw new Error(`${where}: Saldo "${balance}"`)
    const max = cell(row, col.max)
    const maxLength = max.match(/^(\d+) tecken$/)
    out.push({
      row: index + 2,
      level,
      kind,
      name,
      prefix: cell(row, col.prefix),
      label,
      datatype,
      periodType: periodType === '' ? null : (periodType as 'duration' | 'instant'),
      balance: balance === '' ? null : balance,
      min: parseLimit(cell(row, col.min), where),
      max: maxLength ? null : parseLimit(max, where),
      maxLength: maxLength ? Number(maxLength[1]) : null,
      faltkod: cell(row, col.faltkod),
      rule: cell(row, col.rule),
      summationGroup: cell(row, col.summationGroup),
      operator: cell(row, col.operator),
    })
  })
  return out
}

/**
 * The sheet's elements, one per element name. A name on two rows says the
 * same on both, but its boxes and totals may differ by part of the form:
 * AretsResultat is INK2R 3.26/3.27 and INK2S 4.1/4.2 with the same boxes,
 * and INK3's Medlemsavgifter is 8640 on INK3SUF and 8650 on INK3R. A tuple's
 * members are the rows below it at a deeper Radrubrik level; an
 * enumeration's domain members are the abstract rows below the List item,
 * each with the box that picks it.
 */
function elementsOfSheet(rows: readonly WorkbookRow[], where: string): ElementOut[] {
  const byName = new Map<string, ElementOut>()
  const totals = new Map<string, string>() // Summeringsterm → the element that is the total
  const terms: Array<{ name: string; group: string; weight: 1 | -1 }> = []
  let tuple: { name: string; level: number } | null = null
  let enumeration: { element: ElementOut; level: number } | null = null
  for (const row of rows) {
    const at = `${where} row ${row.row}`
    if (tuple && row.level <= tuple.level) tuple = null
    if (enumeration && row.level <= enumeration.level) enumeration = null
    if (row.kind === 'member') {
      if (!enumeration) throw new Error(`${at}: the domain member ${row.name} is under no enumeration`)
      const member = `${row.prefix}:${row.name}`
      const codes = parseFaltkod(row.faltkod, at)
      if (codes.length > 1 || codes.some((code) => code.role !== 'value')) throw new Error(`${at}: a domain member's Fältkod "${row.faltkod}"`)
      enumeration.element.enumeration!.push({ member, label: row.label, code: codes[0]?.code ?? null })
      for (const { code } of codes) enumeration.element.codes.push({ code, role: 'member', member })
      continue
    }
    if (row.rule !== '' && !MANDATORY_RULES.has(row.rule) && row.rule !== 'true/false' && row.rule !== REQUIRED_IN_TUPLE && !EXCLUSION_RULE.test(row.rule)) {
      throw new Error(`${at}: Regel "${row.rule}" has a form the generator does not read`)
    }
    const element: ElementOut = {
      name: row.name,
      prefix: row.prefix,
      label: row.label,
      datatype: row.datatype,
      periodType: row.periodType,
      balance: row.balance,
      min: row.min,
      max: row.max,
      mandatory: MANDATORY_RULES.has(row.rule),
      faltkod: row.faltkod === '' ? null : row.faltkod,
      codes: parseFaltkod(row.faltkod, at),
      rule: row.rule === '' ? null : row.rule,
      excludedWhenNonZero: null,
      summations: [],
      rows: [row.row],
      ...(row.kind === 'tuple' ? { members: [] } : {}),
      ...(tuple ? { tuple: tuple.name } : {}),
      ...(row.datatype === 'enum:enumerationItemType' ? { enumeration: [] } : {}),
      ...(row.maxLength !== null ? { maxLength: row.maxLength } : {}),
      ...(row.rule === REQUIRED_IN_TUPLE ? { requiredInTuple: true as const } : {}),
    }
    if (row.summationGroup !== '') {
      if (row.operator === '') {
        if (totals.has(row.summationGroup) && totals.get(row.summationGroup) !== row.name) {
          throw new Error(`${at}: "${row.summationGroup}" has two totals`)
        }
        totals.set(row.summationGroup, row.name)
      } else if (row.operator === 'plus' || row.operator === 'minus') {
        terms.push({ name: row.name, group: row.summationGroup, weight: row.operator === 'plus' ? 1 : -1 })
      } else {
        throw new Error(`${at}: Operator "${row.operator}"`)
      }
    } else if (row.operator !== '') {
      throw new Error(`${at}: Operator without Summeringsterm`)
    }
    if (tuple) byName.get(tuple.name)!.members!.push(row.name)
    const earlier = byName.get(row.name)
    if (!earlier) {
      byName.set(row.name, element)
    } else {
      const same = (keys: Array<keyof ElementOut>) => keys.every((key) => JSON.stringify(earlier[key]) === JSON.stringify(element[key]))
      if (row.kind !== 'item' || !same(['prefix', 'datatype', 'periodType', 'balance', 'mandatory', 'rule', 'tuple'])) {
        throw new Error(`${at}: ${row.name} is also on row ${earlier.rows[0]} and the two rows differ`)
      }
      // INK3S takes a negative outnyttjat underskott, INK3K does not: the
      // limits then go with each box, and the element keeps the widest.
      if (!same(['min', 'max'])) {
        for (const code of earlier.codes) {
          if (code.min === undefined) Object.assign(code, { min: earlier.min, max: earlier.max })
        }
        for (const code of element.codes) Object.assign(code, { min: element.min, max: element.max })
        earlier.min = earlier.min === null || element.min === null ? null : Math.min(earlier.min, element.min)
        earlier.max = earlier.max === null || element.max === null ? null : Math.max(earlier.max, element.max)
      }
      earlier.rows.push(row.row)
      if (element.faltkod !== earlier.faltkod) earlier.faltkod = [earlier.faltkod, element.faltkod].filter(Boolean).join('; ')
      for (const code of element.codes) {
        if (!earlier.codes.some((known) => known.code === code.code && known.role === code.role)) earlier.codes.push(code)
      }
    }
    if (row.kind === 'tuple') tuple = { name: row.name, level: row.level }
    if (row.datatype === 'enum:enumerationItemType') enumeration = { element: byName.get(row.name)!, level: row.level }
  }
  for (const term of terms) {
    const total = totals.get(term.group)
    if (!total) throw new Error(`${where}: Summeringsterm "${term.group}" has no total`)
    const summations = byName.get(term.name)!.summations
    if (!summations.some((sum) => sum.total === total && sum.weight === term.weight)) summations.push({ total, weight: term.weight })
  }
  // "Får ej förekomma om <Radrubrik> finns med och den <> 0": the Radrubrik
  // names exactly one element of the sheet.
  for (const row of rows) {
    const match = row.rule.match(EXCLUSION_RULE)
    if (!match) continue
    const named = [...new Set(rows.filter((other) => other.kind === 'item' && other.label === match[1]).map((other) => other.name))]
    if (named.length !== 1) throw new Error(`${where} row ${row.row}: "${match[1]}" names ${named.length} elements`)
    byName.get(row.name)!.excludedWhenNonZero = named[0]
  }
  const elements = [...byName.values()]
  const codes = new Map<string, string>()
  for (const element of elements) {
    for (const { code } of element.codes) {
      if (codes.has(code)) throw new Error(`${where}: Fältkod ${code} is on ${codes.get(code)} and ${element.name}`)
      codes.set(code, element.name)
    }
  }
  return elements
}

// ---------------------------------------------------------------------------
// The taxonomy package
// ---------------------------------------------------------------------------

interface ElementDecl {
  id: string | null
  type: string | null
  periodType: string | null
  balance: string | null
  abstract: boolean
  substitutionGroup: string | null
  /** An enumeration's domain and the role of its member list (enum:domain, enum:linkrole). */
  enumDomain: string | null
  enumLinkrole: string | null
  /** A tuple's content model: the element refs ("prefix:Name") of its sequence. */
  members: string[]
}

interface SchemaDoc {
  path: string
  targetNamespace: string
  /** The schema element's xmlns declarations: prefix → namespace. */
  bindings: Map<string, string>
  decls: Map<string, ElementDecl>
  linkbases: Array<{ role: string; path: string }>
}

/** A taxonomy URL or a path relative to `from`, as a path inside the package. */
function packagePath(location: string, from: string): string | null {
  const absolute = location.match(/^https?:\/\/(xbrl\.taxonomier\.se\/.*)$/)
  if (absolute) return PACKAGE_ROOT + absolute[1]
  if (/^https?:\/\//.test(location)) return null // xbrl.org and w3.org schemas: the XBRL specification, not the taxonomy
  return posix.normalize(posix.join(posix.dirname(from), location))
}

async function zipText(zip: JSZip, path: string): Promise<string> {
  const file = zip.file(path)
  if (!file) throw new Error(`${PACKAGE_FILE}: ${path} is missing`)
  return file.async('string')
}

function parseSchema(path: string, xsd: string): SchemaDoc {
  const schemaTag = xsd.match(/<xsd:schema ([^>]*)>/)
  if (!schemaTag) throw new Error(`${path}: no xsd:schema`)
  const targetNamespace = attrOf(schemaTag[1], 'targetNamespace') ?? ''
  const bindings = new Map<string, string>()
  for (const [, name, uri] of schemaTag[1].matchAll(/xmlns:([\w.-]+)="([^"]*)"/g)) bindings.set(name, uri)
  const decls = new Map<string, ElementDecl>()
  for (const match of xsd.matchAll(/<xsd:element ((?:(?!\/>)[^>])*name="[^"]+"[^>]*?)(\/>|>([\s\S]*?)<\/xsd:element>)/g)) {
    const attrs = match[1]
    const name = attrOf(attrs, 'name')
    if (!name) continue
    decls.set(name, {
      id: attrOf(attrs, 'id'),
      type: attrOf(attrs, 'type'),
      periodType: attrOf(attrs, 'xbrli:periodType'),
      balance: attrOf(attrs, 'xbrli:balance'),
      abstract: attrOf(attrs, 'abstract') === 'true',
      substitutionGroup: attrOf(attrs, 'substitutionGroup'),
      enumDomain: attrOf(attrs, 'enum:domain'),
      enumLinkrole: attrOf(attrs, 'enum:linkrole'),
      members: [...(match[3] ?? '').matchAll(/<xsd:element ([^>]*?)\/>/g)].map(([, member]) => attrOf(member, 'ref') ?? '').filter(Boolean),
    })
  }
  const linkbases: SchemaDoc['linkbases'] = []
  for (const [, attrs] of xsd.matchAll(/<link:linkbaseRef ([^>]*?)\/?>/g)) {
    const href = attrOf(attrs, 'xlink:href')
    const role = attrOf(attrs, 'xlink:role')
    const target = href ? packagePath(href, path) : null
    if (target && role) linkbases.push({ role, path: target })
  }
  return { path, targetNamespace, bindings, decls, linkbases }
}

/** Every schema of the package an entry point imports, transitively, nearest the entry point first. */
async function discoverableSchemas(zip: JSZip, entryPath: string): Promise<SchemaDoc[]> {
  const seen = new Map<string, SchemaDoc>()
  const queue = [entryPath]
  while (queue.length > 0) {
    const path = queue.shift()!
    if (seen.has(path)) continue
    const xsd = await zipText(zip, path)
    seen.set(path, parseSchema(path, xsd))
    for (const [, attrs] of xsd.matchAll(/<xsd:import ([^>]*?)\/?>/g)) {
      const location = attrOf(attrs, 'schemaLocation')
      const target = location ? packagePath(location, path) : null
      if (target && !seen.has(target)) queue.push(target)
    }
  }
  return [...seen.values()]
}

/** Locator label → concept id ("se-gen-base_Nettoomsattning") of a linkbase, checked to point into a known schema. */
function linkbaseLocators(linkbase: string, path: string, schemas: readonly SchemaDoc[]): Map<string, string> {
  const locs = new Map<string, string>()
  for (const [, attrs] of linkbase.matchAll(/<link:loc ([^>]*?)\/?>/g)) {
    const href = attrOf(attrs, 'xlink:href')
    const label = attrOf(attrs, 'xlink:label')
    if (!href || !label) continue
    const [file, id] = href.split('#')
    const target = packagePath(file, path)
    if (!schemas.some((schema) => schema.path === target)) throw new Error(`${path}: ${href} is outside the entry point's schemas`)
    locs.set(label, id)
  }
  return locs
}

function linkbaseOfRole(schemas: readonly SchemaDoc[], role: string): string[] {
  return schemas.flatMap((schema) => schema.linkbases.filter((linkbase) => linkbase.role === role).map((linkbase) => linkbase.path))
}

function sameSet(a: Iterable<string>, b: Iterable<string>, what: string): void {
  const left = new Set(a)
  const right = new Set(b)
  const onlyLeft = [...left].filter((item) => !right.has(item))
  const onlyRight = [...right].filter((item) => !left.has(item))
  if (onlyLeft.length > 0 || onlyRight.length > 0) {
    throw new Error(`${what}: only in the workbook: ${onlyLeft.join(', ') || 'none'}; only in the taxonomy: ${onlyRight.join(', ') || 'none'}`)
  }
}

/** The workbook sheet held against the package; returns the entry point and the namespaces of the prefixes used. */
export async function checkAgainstPackage(
  { zip, manifest }: TaxonomyPackage,
  spec: FormSpec,
  version: string,
  elements: readonly ElementOut[],
): Promise<{ entryPoint: string; namespaces: Record<string, string> }> {
  const where = `${spec.workbook.file} ${version}`
  const entryName = `[${version}] ${spec.entryPointName}`
  const entry = [...manifest.matchAll(/<tp:entryPoint>([\s\S]*?)<\/tp:entryPoint>/g)].find(
    ([, body]) => body.match(/<tp:name>([^<]*)<\/tp:name>/)?.[1].trim() === entryName,
  )
  const entryPoint = entry?.[1].match(/<tp:entryPointDocument\s+href="([^"]+)"/)?.[1]
  if (!entryPoint) throw new Error(`${PACKAGE_FILE}: no entry point "${entryName}"`)
  const schemas = await discoverableSchemas(zip, packagePath(entryPoint, PACKAGE_ROOT)!)
  // A prefix means what the schema nearest the entry point binds it to (the
  // form's anpassade basbegrepp bind se-cd-base, se-gen-base and
  // se-tax-base), and its concepts are declared in the schema of that
  // target namespace.
  const schemaOfPrefix = (prefix: string): SchemaDoc | undefined => {
    const uri = schemas.find((schema) => schema.bindings.has(prefix))?.bindings.get(prefix)
    return uri === undefined ? undefined : schemas.find((schema) => schema.targetNamespace === uri)
  }

  // Declarations: each element where its prefix's schema declares it, as the workbook describes it.
  const namespaces: Record<string, string> = {}
  for (const element of elements) {
    const schema = schemaOfPrefix(element.prefix)
    if (!schema) throw new Error(`${where}: no schema of the entry point declares the namespace of ${element.prefix}`)
    namespaces[element.prefix] = schema.targetNamespace
    const decl = schema.decls.get(element.name)
    if (!decl) throw new Error(`${where}: ${element.prefix}:${element.name} is not declared in ${schema.path}`)
    const found = {
      id: decl.id,
      type: decl.type,
      periodType: decl.periodType,
      balance: decl.balance,
      abstract: decl.abstract,
      tuple: decl.substitutionGroup === 'xbrli:tuple',
    }
    const expected = {
      id: `${element.prefix}_${element.name}`,
      type: element.datatype === '' ? null : element.datatype,
      periodType: element.periodType,
      balance: element.balance,
      abstract: false,
      tuple: element.members !== undefined,
    }
    if (JSON.stringify(found) !== JSON.stringify(expected)) {
      throw new Error(`${where}: ${element.name} is declared ${JSON.stringify(found)}, the workbook says ${JSON.stringify(expected)}`)
    }
  }
  // A tuple holds its workbook members (its content model may name more,
  // e.g. an enumeration's domain), and an enumeration offers exactly the
  // workbook's domain members: the definition linkbase's arcs in its role.
  const definitions = await Promise.all(
    linkbaseOfRole(schemas, 'http://www.xbrl.org/2003/role/definitionLinkbaseRef').map(async (path) => ({ path, linkbase: await zipText(zip, path) })),
  )
  for (const element of elements) {
    const decl = schemaOfPrefix(element.prefix)!.decls.get(element.name)!
    if (element.members) {
      const prefixOf = (name: string) => elements.find((candidate) => candidate.name === name)?.prefix
      const missing = element.members.filter((name) => !decl.members.includes(`${prefixOf(name)}:${name}`))
      if (missing.length > 0) throw new Error(`${where}: the tuple ${element.name} does not hold ${missing.join(', ')}`)
    }
    if (element.enumeration) {
      if (!decl.enumLinkrole) throw new Error(`${where}: ${element.name} is declared without an enum:linkrole`)
      const offered: string[] = []
      for (const { path, linkbase } of definitions) {
        const locs = linkbaseLocators(linkbase, path, schemas)
        for (const [, linkAttrs, body] of linkbase.matchAll(/<link:definitionLink ([^>]*?)>([\s\S]*?)<\/link:definitionLink>/g)) {
          if (attrOf(linkAttrs, 'xlink:role') !== decl.enumLinkrole) continue
          for (const [, arcAttrs] of body.matchAll(/<link:definitionArc ([^>]*?)\/?>/g)) {
            if (attrOf(arcAttrs, 'xlink:arcrole') !== 'http://xbrl.org/int/dim/arcrole/domain-member') continue
            const to = locs.get(attrOf(arcAttrs, 'xlink:to') ?? '')
            if (to) offered.push(to.replace('_', ':'))
          }
        }
      }
      sameSet(element.enumeration.map((value) => value.member), offered, `${where}: the members of ${element.name} against its definition linkbase`)
    }
  }

  // An enumeration's value is its member's QName, so the member's prefix is
  // one the instance declares too.
  for (const element of elements) {
    for (const { member } of element.enumeration ?? []) {
      const prefix = member.split(':')[0]
      const schema = schemaOfPrefix(prefix)
      if (!schema) throw new Error(`${where}: no schema of the entry point declares the namespace of ${prefix}`)
      namespaces[prefix] = schema.targetNamespace
    }
  }

  const ids = elements.map((element) => `${element.prefix}_${element.name}`)
  // A linkbase points at "<prefix>_<name>" ids; the id's own declaration says whether it is abstract.
  const declById = new Map<string, ElementDecl>()
  for (const schema of schemas) {
    for (const decl of schema.decls.values()) if (decl.id) declById.set(decl.id, decl)
  }

  // Presentation: the form shows exactly the workbook's elements.
  const presentation = linkbaseOfRole(schemas, 'http://www.xbrl.org/2003/role/presentationLinkbaseRef')
  if (presentation.length === 0) throw new Error(`${where}: the entry point has no presentation linkbase`)
  const presented = new Set<string>()
  for (const path of presentation) {
    for (const id of linkbaseLocators(await zipText(zip, path), path, schemas).values()) {
      const decl = declById.get(id)
      if (!decl) throw new Error(`${path}: ${id} is not declared in the entry point's schemas`)
      if (!decl.abstract) presented.add(id)
    }
  }
  sameSet(ids, presented, `${where}: elements against the presentation linkbase`)

  // Calculation: the workbook's Summeringsterm and Operator are the form's arcs.
  const calculation = linkbaseOfRole(schemas, 'http://www.xbrl.org/2003/role/calculationLinkbaseRef')
  const arcs = new Set<string>()
  for (const path of calculation) {
    const linkbase = await zipText(zip, path)
    const locs = linkbaseLocators(linkbase, path, schemas)
    for (const [, attrs] of linkbase.matchAll(/<link:calculationArc ([^>]*?)\/?>/g)) {
      const from = locs.get(attrOf(attrs, 'xlink:from') ?? '')
      const to = locs.get(attrOf(attrs, 'xlink:to') ?? '')
      const weight = Number(attrOf(attrs, 'weight'))
      if (!from || !to || (weight !== 1 && weight !== -1)) throw new Error(`${path}: a calculation arc it does not resolve`)
      arcs.add(`${from} ${weight > 0 ? '+' : '-'} ${to}`)
    }
  }
  const prefixOf = new Map(elements.map((element) => [element.name, element.prefix]))
  sameSet(
    elements.flatMap((element) =>
      element.summations.map((sum) => `${prefixOf.get(sum.total)}_${sum.total} ${sum.weight > 0 ? '+' : '-'} ${element.prefix}_${element.name}`),
    ),
    arcs,
    `${where}: Summeringsterm and Operator against the calculation linkbase`,
  )

  // Fältkod: where the taxonomy still carries its own references (up to 2024-09-12), they agree.
  const references = linkbaseOfRole(schemas, 'http://www.xbrl.org/2003/role/referenceLinkbaseRef').filter((path) => path.endsWith('-reference-faltkod.xml'))
  for (const path of references) {
    const linkbase = await zipText(zip, path)
    const locs = linkbaseLocators(linkbase, path, schemas)
    const numbers = new Map<string, string>()
    for (const [, attrs, body] of linkbase.matchAll(/<link:reference ([^>]*?)>([\s\S]*?)<\/link:reference>/g)) {
      const label = attrOf(attrs, 'xlink:label')
      const number = body.match(/<ref:Number>([^<]*)<\/ref:Number>/)?.[1]
      if (label && number !== undefined) numbers.set(label, decodeXml(number).trim())
    }
    const taxonomyCodes: string[] = []
    for (const [, attrs] of linkbase.matchAll(/<link:referenceArc ([^>]*?)\/?>/g)) {
      const id = locs.get(attrOf(attrs, 'xlink:from') ?? '')
      const number = numbers.get(attrOf(attrs, 'xlink:to') ?? '')
      if (!id || number === undefined) throw new Error(`${path}: a reference arc it does not resolve`)
      taxonomyCodes.push(`${id} ${number}`)
    }
    sameSet(
      elements.filter((element) => element.faltkod !== null).map((element) => `${element.prefix}_${element.name} ${element.faltkod}`),
      taxonomyCodes,
      `${where}: Fältkod against ${path}`,
    )
  }
  return { entryPoint, namespaces: Object.fromEntries(Object.entries(namespaces).sort(([a], [b]) => a.localeCompare(b))) }
}

// ---------------------------------------------------------------------------
// The two files
// ---------------------------------------------------------------------------

function excelDate(value: unknown, where: string): string {
  if (typeof value !== 'number') throw new Error(`${where}: "${String(value)}" is not a date`)
  const parsed = XLSX.SSF.parse_date_code(value)
  return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`
}

function buildUsagePeriods(): string {
  const bytes = readSource(USAGE_PERIODS.file)
  const workbook = XLSX.read(bytes, { type: 'buffer' })
  const rows = sheetRows(workbook, 'Användningsperioder', USAGE_PERIODS.file)
  const header = rows[0] ?? []
  const col = {
    blankett: column(header, 'Blankett', USAGE_PERIODS.file),
    skvNr: column(header, 'SKV nr', USAGE_PERIODS.file),
    utgava: column(header, 'Utgåva', USAGE_PERIODS.file),
    version: column(header, 'Taxonomiversion', USAGE_PERIODS.file),
    perioder: column(header, 'Används för period', USAGE_PERIODS.file),
    slutar: column(header, 'Räkenskapsår slutar', USAGE_PERIODS.file),
  }
  const out: UsagePeriodOut[] = []
  rows.slice(1).forEach((row, index) => {
    if (cell(row, col.blankett) === '') return
    const where = `${USAGE_PERIODS.file} row ${index + 2}`
    const slutar = cell(row, col.slutar).match(/^(\d{4}-\d{2}-\d{2}) -(?: (\d{4}-\d{2}-\d{2}))?$/)
    if (!slutar) throw new Error(`${where}: Räkenskapsår slutar "${cell(row, col.slutar)}"`)
    out.push({
      // "INK 2" in the table, INK2 everywhere else.
      blankett: cell(row, col.blankett).replace(/\s+/g, ''),
      skvNr: cell(row, col.skvNr),
      utgava: cell(row, col.utgava),
      taxonomyVersion: excelDate(row[col.version], where),
      perioder: cell(row, col.perioder),
      rakenskapsarSlutarFrom: slutar[1],
      rakenskapsarSlutarTom: slutar[2] ?? null,
    })
  })
  return (
    stableJson({
      $comment:
        "Skatteverket's table of which taxonomy version each blankett uses per räkenskapsår end, generated by scripts/generate-income-tax-xbrl-map.ts from the file under source; never edit by hand.",
      generator: 'scripts/generate-income-tax-xbrl-map.ts',
      source: { ...USAGE_PERIODS, sha256: sha256(bytes) },
      rows: out,
    }) + '\n'
  )
}

/** The elements of one workbook sheet (a taxonomy version), before they are held against the package. */
export function readFormSheet(spec: FormSpec, version: string): ElementOut[] {
  const workbook = XLSX.read(readSource(spec.workbook.file), { type: 'buffer' })
  return elementsOfSheet(readWorkbookSheet(workbook, version, spec.workbook.file), `${spec.workbook.file} ${version}`)
}

async function buildElementMap(spec: FormSpec, pkg: TaxonomyPackage): Promise<string> {
  const bytes = readSource(spec.workbook.file)
  const versions: Record<string, VersionOut> = {}
  for (const version of spec.versions) {
    const elements = readFormSheet(spec, version)
    const { entryPoint, namespaces } = await checkAgainstPackage(pkg, spec, version, elements)
    versions[version] = { sheet: version, entryPoint, namespaces, elements }
  }
  return (
    stableJson({
      $comment: `The XBRL element of every ${spec.form} field code per taxonomy version, generated by scripts/generate-income-tax-xbrl-map.ts from Skatteverket's workbook and checked against the taxonomy package (both under source); never edit by hand.`,
      form: spec.form,
      generator: 'scripts/generate-income-tax-xbrl-map.ts',
      source: {
        workbook: { ...spec.workbook, sha256: sha256(bytes) },
        taxonomyPackage: { file: PACKAGE_FILE, sha256: pkg.sha256 },
      },
      versions,
    }) + '\n'
  )
}

/** Every generated file by name, as the committed sources give it. */
export interface TaxonomyPackage {
  zip: JSZip
  /** META-INF/taxonomyPackage.xml: the entry points by name. */
  manifest: string
  sha256: string
}

export async function loadTaxonomyPackage(): Promise<TaxonomyPackage> {
  const bytes = readSource(PACKAGE_FILE)
  const zip = await JSZip.loadAsync(bytes)
  return { zip, manifest: await zipText(zip, `${PACKAGE_ROOT}META-INF/taxonomyPackage.xml`), sha256: sha256(bytes) }
}

export async function buildIncomeTaxXbrlFiles(pkg?: TaxonomyPackage): Promise<Record<string, string>> {
  const taxonomyPackage = pkg ?? (await loadTaxonomyPackage())
  const files: Record<string, string> = { 'taxonomy-periods.json': buildUsagePeriods() }
  for (const spec of FORMS) files[spec.outFile] = await buildElementMap(spec, taxonomyPackage)
  return files
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check')
  const files = await buildIncomeTaxXbrlFiles()
  let stale = false
  for (const [name, json] of Object.entries(files)) {
    const path = join(ROOT, OUT_DIR, name)
    if (checkOnly) {
      if (!existsSync(path) || readFileSync(path, 'utf8') !== json) {
        console.error(`${OUT_DIR}/${name} is stale. Run: npx tsx scripts/generate-income-tax-xbrl-map.ts`)
        stale = true
      }
      continue
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, json, 'utf8')
    console.log(`Wrote ${OUT_DIR}/${name}`)
  }
  if (stale) process.exit(1)
  if (checkOnly) console.log('The income tax XBRL maps are up to date.')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
