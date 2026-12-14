import { escapeXml } from '@/lib/xml/escape'
import type { IncomeTaxXbrlElement, IncomeTaxXbrlTaxonomy } from './element-map'

/**
 * The XBRL instance of an inkomstdeklaration, written from its facts by the
 * Tillämpningsanvisning, Inkomstdeklarationer med bilagor i XBRL-format v1.2:
 * the räkenskapsår "period0" and the balansdag "balans0", no more than one of
 * each (2.10.2, 2.10.3, 2.10.8); kronor in the unit "SEK" with decimals="0"
 * (2.4, 2.10.1); procent as xbrli:pure in the unit "procent", written as a
 * decimal fraction ("75,00 % som ”0.7500”", 2.6, 2.10.4); area in the unit
 * "kvm" (2.9, 2.10.7); dates as YYYY-MM-DD (2.5.1); and only the namespaces
 * the facts use (2.11). The company is the identifier, ten digits under the
 * scheme http://www.skatteverket.se, as Skatteverket's examples write it.
 *
 * A tuple wraps its members' facts and carries no context of its own; an
 * enumeration's value is its domain member's QName, so the member's prefix
 * is declared with the rest.
 */

export interface InstanceFact {
  element: IncomeTaxXbrlElement
  /** The text of the fact; for a tuple, empty. */
  value: string
  /** A tuple's member facts, in the order its content model lists them. */
  members?: InstanceFact[]
}

export const PERIOD_CONTEXT = 'period0'
export const BALANCE_CONTEXT = 'balans0'

/** Units by the datatype of the element they measure: id, measure and decimals. */
const UNITS: Readonly<Record<string, { id: string; measure: string; decimals: string }>> = {
  'xbrli:monetaryItemType': { id: 'SEK', measure: 'iso4217:SEK', decimals: '0' },
  'xbrli:pureItemType': { id: 'procent', measure: 'xbrli:pure', decimals: '4' },
  // The unit of Skatteverket's INK3 example for "Kvadratmeter".
  'num:areaItemType': { id: 'kvm', measure: 'utr:sqm', decimals: '0' },
}

const PLAIN_TYPES = new Set(['xbrli:stringItemType', 'xbrli:dateItemType', 'xbrli:booleanItemType', 'enum:enumerationItemType'])

/**
 * Characters XML 1.0 allows nowhere in a document (2.2 Characters: the C0
 * controls other than tab, newline and carriage return, and U+FFFE and
 * U+FFFF). One pasted into a text would leave the instance not well-formed.
 * They are invisible, so a text is written without them, as the
 * årsredovisning's iXBRL writer does (bokslut/ixbrl/document/xml.ts).
 */
const XML_ILLEGAL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g

/** A text as the instance writes it: without the characters XML 1.0 cannot carry. */
export function xmlText(value: string): string {
  return value.replace(XML_ILLEGAL_CHARACTERS, '')
}

const BASE_NAMESPACES: ReadonlyArray<[string, string]> = [
  ['xbrli', 'http://www.xbrl.org/2003/instance'],
  ['link', 'http://www.xbrl.org/2003/linkbase'],
  ['xlink', 'http://www.w3.org/1999/xlink'],
  ['iso4217', 'http://www.xbrl.org/2003/iso4217'],
]
const UTR_NAMESPACE: [string, string] = ['utr', 'http://www.xbrl.org/2009/utr']

function flatten(facts: readonly InstanceFact[]): InstanceFact[] {
  return facts.flatMap((fact) => [fact, ...flatten(fact.members ?? [])])
}

export function writeInstance(
  taxonomy: IncomeTaxXbrlTaxonomy,
  orgNumber: string,
  start: string,
  end: string,
  facts: readonly InstanceFact[],
): string {
  const all = flatten(facts)
  const prefixes = new Set(all.map((fact) => fact.element.prefix))
  for (const fact of all) {
    if (fact.element.datatype === 'enum:enumerationItemType') prefixes.add(fact.value.split(':')[0])
  }
  const units = [...new Set(all.map((fact) => UNITS[fact.element.datatype]).filter(Boolean))]
  const namespaces: Array<[string, string]> = [
    ...BASE_NAMESPACES,
    ...(units.some((unit) => unit.measure.startsWith('utr:')) ? [UTR_NAMESPACE] : []),
    ...[...prefixes].sort().map((prefix): [string, string] => {
      const uri = taxonomy.namespaces[prefix]
      if (!uri) throw new Error(`The ${taxonomy.form} taxonomy ${taxonomy.version} binds no namespace to ${prefix}`)
      return [prefix, uri]
    }),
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
  if (all.some((fact) => fact.element.periodType === 'instant')) {
    lines.push(
      `  <xbrli:context id="${BALANCE_CONTEXT}">`,
      ...entity,
      '    <xbrli:period>',
      `      <xbrli:instant>${end}</xbrli:instant>`,
      '    </xbrli:period>',
      '  </xbrli:context>',
    )
  }
  for (const unit of units) {
    lines.push(`  <xbrli:unit id="${unit.id}">`, `    <xbrli:measure>${unit.measure}</xbrli:measure>`, '  </xbrli:unit>')
  }
  const write = (fact: InstanceFact, indent: string) => {
    const { element, value } = fact
    const tag = `${element.prefix}:${element.name}`
    if (fact.members) {
      lines.push(`${indent}<${tag}>`)
      for (const member of fact.members) write(member, `${indent}  `)
      lines.push(`${indent}</${tag}>`)
      return
    }
    const context = element.periodType === 'instant' ? BALANCE_CONTEXT : PERIOD_CONTEXT
    const unit = UNITS[element.datatype]
    if (unit) {
      lines.push(`${indent}<${tag} contextRef="${context}" unitRef="${unit.id}" decimals="${unit.decimals}">${escapeXml(value)}</${tag}>`)
    } else if (PLAIN_TYPES.has(element.datatype)) {
      lines.push(`${indent}<${tag} contextRef="${context}">${escapeXml(xmlText(value))}</${tag}>`)
    } else {
      throw new Error(`${element.name} has the datatype ${element.datatype}, which the instance does not write`)
    }
  }
  for (const fact of facts) write(fact, '  ')
  lines.push('</xbrli:xbrl>', '')
  return lines.join('\n')
}
