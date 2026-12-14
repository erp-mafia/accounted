import { toRedovisare12 } from '@/lib/invariants/org-number'
import { upplysningarBoxes } from '@/lib/reports/ink2/sru-generator'
import type { INK2Declaration } from '@/lib/reports/ink2/types'
import { sruSubmitterAddressProblem } from '@/lib/reports/sru/submitter-address'
import { escapeXml } from '@/lib/xml/escape'
import { incomeTaxXbrlTaxonomy, type IncomeTaxXbrlElement, type IncomeTaxXbrlTaxonomy } from './element-map'
import { TAXONOMY_USAGE_PERIODS, taxonomyFor } from './taxonomy'

/**
 * INK2 as the XBRL instance Skatteverket's API Inkomstdeklaration 2-4 takes:
 * "Inlämning av inkomstdeklaration stöds i XBRL-format" (Tjänstebeskrivning
 * Inkomstdeklaration 2-4 v1.04, 2.3). Plain XBRL, not iXBRL: "Till skillnad
 * mot taxonomierna för årsredovisningar har Skatteverket valt att inte nyttja
 * iXBRL-formatet" (Guide till taxonomin för Inkomstdeklaration 2, 2026-08-31,
 * 2.1.1).
 *
 * The instance carries what the SRU file carries (sru-generator.ts: amounts
 * other than 0, a confirmed figure only once confirmed, one box of each
 * upplysning pair), each field code filed under the element Skatteverket's
 * workbook gives it in the taxonomy version its table names for the
 * räkenskapsår (element-map.ts, taxonomy.ts), with the rules of the
 * Tillämpningsanvisning, Inkomstdeklarationer med bilagor i XBRL-format v1.2:
 *
 *   2.2.1  no two elements with the same name and context: AretsResultat, the
 *          one element on two rows (INK2R 3.26/3.27 and INK2S 4.1/4.2), is
 *          written once, and the two must agree
 *   2.3.1  the organisationsnummer and the räkenskapsår always
 *   2.4    whole kronor in SEK, decimals="0"
 *   2.5.1  dates as YYYY-MM-DD
 *   2.10   the unit "SEK", the räkenskapsår "period0", the balansdag
 *          "balans0", and no more than one of each
 *   2.11   only the namespaces and the schema reference the instance uses
 *
 * The figures are the engine's: already whole kronor, so nothing is rounded
 * here. A plus and minus box pair is one element with the plus box less the
 * minus box ("I INK2-taxonomin har vi i dessa fall bara med ett begrepp där
 * antingen ett positivt eller negativt värde anges", the Guide, 2.1.3), and a
 * ja or nej box is one boolean.
 *
 * Refused, with the reasons in Swedish (IncomeTaxXbrlRefusedError): the
 * declaration's blockers, the ones the SRU file stops on, except the postal
 * address INFO.SRU alone carries; an amount outside the workbook's Min värde
 * and Max värde; 1.4 and 1.5 both filled ("Får ej förekomma om ... finns med
 * och den <> 0"); both boxes of an upplysning pair. A räkenskapsår whose
 * taxonomy version the map does not hold is IncomeTaxXbrlPeriodNotSupportedError.
 * A field without an element, an amount that is not whole kronor and a
 * Summeringsterm that does not add up are bugs and throw a plain Error.
 */

/** The figures cannot be filed as they are; reasons are Swedish sentences. */
export class IncomeTaxXbrlRefusedError extends Error {
  readonly code = 'TAX_DECL_XBRL_REFUSED'
  constructor(readonly reasons: string[]) {
    super(reasons.join(' '))
    this.name = 'IncomeTaxXbrlRefusedError'
  }
}

/** The räkenskapsår uses a taxonomy version Accounted does not write. */
export class IncomeTaxXbrlPeriodNotSupportedError extends Error {
  readonly code = 'TAX_DECL_XBRL_PERIOD_NOT_SUPPORTED'
  constructor(
    readonly raTom: string,
    readonly taxonomyVersion: string | null,
  ) {
    const from = TAXONOMY_USAGE_PERIODS.filter((row) => row.blankett === 'INK2' && incomeTaxXbrlTaxonomy('INK2', row.taxonomyVersion))
      .map((row) => row.rakenskapsarSlutarFrom)
      .sort()[0]
    super(
      `Räkenskapsåret slutar ${raTom}, och underlaget till Skatteverkets API skapas för räkenskapsår som slutar ${from} eller senare. Lämna deklarationen med SRU-filen i Skatteverkets e-tjänst Filöverföring i stället.`,
    )
    this.name = 'IncomeTaxXbrlPeriodNotSupportedError'
  }
}

/** The INK2 taxonomy version of the räkenskapsår ending `raTom`, or null when Accounted does not write it. */
export function ink2XbrlTaxonomyFor(raTom: string): IncomeTaxXbrlTaxonomy | null {
  const usage = taxonomyFor('INK2', raTom)
  return usage ? incomeTaxXbrlTaxonomy('INK2', usage.taxonomyVersion) : null
}

type Blankett = 'INK2' | 'INK2R' | 'INK2S'

/** A box of the declaration: a whole-krona amount or a ticked box. */
interface Box {
  blankett: Blankett
  code: string
  value: number | 'X'
}

/**
 * Every box of the declaration with its value: the amounts of INK2, INK2R
 * and INK2S (0 included), a confirmed figure once it is confirmed, and the
 * ticked box of each upplysning pair (upplysningarBoxes, the SRU file's
 * rule). The räkenskapsår dates are not boxes here: they are mandatory facts.
 */
function declarationBoxes(declaration: INK2Declaration): Box[] {
  const boxes: Box[] = []
  const blocks: Array<[Blankett, Record<string, number | string>]> = [
    ['INK2', { ...declaration.ink2 }],
    ['INK2R', { ...declaration.ink2r }],
    ['INK2S', { ...declaration.ink2s }],
  ]
  for (const [blankett, rutor] of blocks) {
    for (const [code, value] of Object.entries(rutor)) {
      if (typeof value === 'number') boxes.push({ blankett, code, value })
    }
  }
  for (const figure of declaration.confirmedFigures) {
    if (figure.confirmed !== null) boxes.push({ blankett: figure.blankett, code: figure.code, value: figure.confirmed })
  }
  for (const code of upplysningarBoxes(declaration)) boxes.push({ blankett: 'INK2S', code, value: 'X' })
  return boxes
}

interface Fact {
  element: IncomeTaxXbrlElement
  value: string
}

const PERIOD_CONTEXT = 'period0'
const BALANCE_CONTEXT = 'balans0'

/** YYYYMMDD of the SRU file as YYYY-MM-DD. */
function isoDate(sruDate: string): string {
  return `${sruDate.slice(0, 4)}-${sruDate.slice(4, 6)}-${sruDate.slice(6, 8)}`
}

/** The 10-digit organisationsnummer of the company: the one 12-digit identity a filing carries, without 16. */
function organisationsnummer(declaration: INK2Declaration): string {
  const identity12 = toRedovisare12(declaration.companyInfo.orgNumber ?? '', declaration.companyInfo.entityType)
  // INK2 is a legal person's (the engine refuses other forms): 16 and ten digits.
  if (!/^16\d{10}$/.test(identity12)) throw new Error('INK2 is filed for a legal person, and the identity is not one')
  return identity12.slice(2)
}

/** The INK2 of the declaration's räkenskapsår as an XBRL instance, UTF-8 text. */
export function buildInk2Xbrl(declaration: INK2Declaration): string {
  const { start, end } = declaration.fiscalYear
  const taxonomy = ink2XbrlTaxonomyFor(end)
  if (!taxonomy) throw new IncomeTaxXbrlPeriodNotSupportedError(end, taxonomyFor('INK2', end)?.taxonomyVersion ?? null)
  for (const [code, date] of [['7011', start], ['7012', end]] as const) {
    if (isoDate(declaration.ink2[code]) !== date) {
      throw new Error(`INK2 ${code} ${declaration.ink2[code]} is not the räkenskapsår's ${date}`)
    }
  }

  // The declaration's own blockers: the form does not tie to the books. The
  // postal address of INFO.SRU is the SRU file's alone; the API takes no address.
  const addressProblem = sruSubmitterAddressProblem({
    postalCode: declaration.companyInfo.postalCode,
    city: declaration.companyInfo.city,
  })
  const blockers = declaration.sruBlockers.filter((blocker) => blocker !== addressProblem)
  if (blockers.length > 0) throw new IncomeTaxXbrlRefusedError(blockers)

  const refusals: string[] = []
  const orgNumber = organisationsnummer(declaration)

  // Each element's amount from its boxes, per blankett: AretsResultat has
  // boxes on INK2R (3.26/3.27) and INK2S (4.1/4.2), and the two must agree.
  const amounts = new Map<string, Map<Blankett, number>>()
  const booleans = new Map<string, { value: boolean; code: string }>()
  for (const box of declarationBoxes(declaration)) {
    const mapped = taxonomy.byCode.get(box.code)
    if (!mapped) {
      // A box at 0 is not filed in either format; one with an amount is a bug.
      if (box.value === 0) continue
      throw new Error(`${box.blankett} ${box.code} has no element in the INK2 taxonomy ${taxonomy.version}`)
    }
    const { element, role } = mapped
    if (role === 'true' || role === 'false') {
      if (box.value !== 'X') throw new Error(`${box.blankett} ${box.code} is a box, not ${box.value}`)
      const earlier = booleans.get(element.name)
      if (earlier && earlier.value !== (role === 'true')) {
        refusals.push(`Både ${earlier.code} och ${box.code} är ikryssade för "${element.label}". Bara ett av svaren kan lämnas.`)
      }
      booleans.set(element.name, { value: role === 'true', code: box.code })
      continue
    }
    if (typeof box.value !== 'number' || !Number.isInteger(box.value)) {
      throw new Error(`${box.blankett} ${box.code} is ${box.value}, not whole kronor`)
    }
    const perBlankett = amounts.get(element.name) ?? new Map<Blankett, number>()
    perBlankett.set(box.blankett, (perBlankett.get(box.blankett) ?? 0) + (role === 'minus' ? -box.value : box.value))
    amounts.set(element.name, perBlankett)
  }

  // The facts in the workbook's order: the mandatory ones always, an amount
  // other than 0 (as the SRU file), a ticked box as its boolean.
  const facts: Fact[] = []
  const valueOf = new Map<string, number>()
  for (const element of taxonomy.elements) {
    if (element.mandatory) {
      const code = element.codes[0]?.code
      const value = element.faltkod === 'PersOrgNr' ? orgNumber : code === '7011' ? start : code === '7012' ? end : null
      if (value === null) throw new Error(`No value for the mandatory element ${element.name}`)
      facts.push({ element, value })
      continue
    }
    const box = booleans.get(element.name)
    if (box) {
      facts.push({ element, value: box.value ? 'true' : 'false' })
      continue
    }
    const perBlankett = amounts.get(element.name)
    if (!perBlankett) continue
    const values = [...new Set(perBlankett.values())]
    if (values.length > 1) {
      throw new Error(`${element.name} is ${[...perBlankett].map(([blankett, value]) => `${value} on ${blankett}`).join(' and ')}`)
    }
    const value = values[0]
    if (value === 0) continue
    const codes = element.codes.map((code) => code.code).join('/')
    if (element.min !== null && value < element.min) {
      refusals.push(`Fält ${codes} "${element.label}" blir ${value} kr, men Skatteverkets taxonomi tar inte emot under ${element.min} kr i fältet.`)
    }
    if (element.max !== null && value > element.max) {
      refusals.push(`Fält ${codes} "${element.label}" blir ${value} kr, men Skatteverkets taxonomi tar inte emot över ${element.max} kr i fältet.`)
    }
    valueOf.set(element.name, value)
    facts.push({ element, value: String(value) })
  }

  // "Får ej förekomma om <the other> finns med och den <> 0" (1.4 and 1.5): one sentence per pair.
  const excluded = new Set<string>()
  for (const element of taxonomy.elements) {
    const other = element.excludedWhenNonZero
    if (!other || !valueOf.has(element.name) || !valueOf.has(other)) continue
    const pair = [element.name, other].sort().join(' ')
    if (excluded.has(pair)) continue
    excluded.add(pair)
    refusals.push(`"${element.label}" och "${taxonomy.byName.get(other)?.label}" kan inte lämnas båda: ${element.rule}`)
  }
  if (refusals.length > 0) throw new IncomeTaxXbrlRefusedError(refusals)

  // The form's Summeringsterm, as the engine computes it: a total that does
  // not add up from its terms is a bug in the declaration, never a filing.
  const totals = new Map<string, number>()
  for (const element of taxonomy.elements) {
    for (const { total, weight } of element.summations) {
      totals.set(total, (totals.get(total) ?? 0) + weight * (valueOf.get(element.name) ?? 0))
    }
  }
  for (const [total, sum] of totals) {
    if ((valueOf.get(total) ?? 0) !== sum) {
      throw new Error(`${total} is ${valueOf.get(total) ?? 0}, and its terms add up to ${sum}`)
    }
  }

  return instance(taxonomy, orgNumber, start, end, facts)
}

function instance(taxonomy: IncomeTaxXbrlTaxonomy, orgNumber: string, start: string, end: string, facts: readonly Fact[]): string {
  const prefixes = [...new Set(facts.map((fact) => fact.element.prefix))].sort()
  const namespaces: Array<[string, string]> = [
    ['xbrli', 'http://www.xbrl.org/2003/instance'],
    ['link', 'http://www.xbrl.org/2003/linkbase'],
    ['xlink', 'http://www.w3.org/1999/xlink'],
    ['iso4217', 'http://www.xbrl.org/2003/iso4217'],
    ...prefixes.map((prefix): [string, string] => [prefix, taxonomy.namespaces[prefix]]),
  ]
  const entity = [
    '    <xbrli:entity>',
    `      <xbrli:identifier scheme="http://www.skatteverket.se">${escapeXml(orgNumber)}</xbrli:identifier>`,
    '    </xbrli:entity>',
  ]
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<xbrli:xbrl ${namespaces.map(([prefix, uri]) => `xmlns:${prefix}="${escapeXml(uri)}"`).join(' ')}>`,
    `  <link:schemaRef xlink:type="simple" xlink:href="${escapeXml(taxonomy.entryPoint)}"/>`,
    `  <xbrli:context id="${PERIOD_CONTEXT}">`,
    ...entity,
    '    <xbrli:period>',
    `      <xbrli:startDate>${start}</xbrli:startDate>`,
    `      <xbrli:endDate>${end}</xbrli:endDate>`,
    '    </xbrli:period>',
    '  </xbrli:context>',
  ]
  if (facts.some((fact) => fact.element.periodType === 'instant')) {
    lines.push(
      `  <xbrli:context id="${BALANCE_CONTEXT}">`,
      ...entity,
      '    <xbrli:period>',
      `      <xbrli:instant>${end}</xbrli:instant>`,
      '    </xbrli:period>',
      '  </xbrli:context>',
    )
  }
  if (facts.some((fact) => fact.element.datatype === 'xbrli:monetaryItemType')) {
    lines.push('  <xbrli:unit id="SEK">', '    <xbrli:measure>iso4217:SEK</xbrli:measure>', '  </xbrli:unit>')
  }
  for (const { element, value } of facts) {
    const tag = `${element.prefix}:${element.name}`
    const context = element.periodType === 'instant' ? BALANCE_CONTEXT : PERIOD_CONTEXT
    switch (element.datatype) {
      case 'xbrli:monetaryItemType':
        lines.push(`  <${tag} contextRef="${context}" unitRef="SEK" decimals="0">${value}</${tag}>`)
        break
      case 'xbrli:stringItemType':
      case 'xbrli:dateItemType':
      case 'xbrli:booleanItemType':
        lines.push(`  <${tag} contextRef="${context}">${escapeXml(value)}</${tag}>`)
        break
      default:
        throw new Error(`${element.name} has the datatype ${element.datatype}, which the INK2 instance does not write`)
    }
  }
  lines.push('</xbrli:xbrl>', '')
  return lines.join('\n')
}
