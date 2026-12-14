import { XMLParser } from 'fast-xml-parser'

/**
 * An XBRL instance read back for tests: its schemaRef, contexts, units and
 * facts, each fact named by namespace URI and local name, so two instances
 * compare whatever prefixes and context ids they use.
 */

export interface ParsedContext {
  scheme: string
  identifier: string
  period: { startDate: string; endDate: string } | { instant: string }
}

export interface ParsedFact {
  /** "{namespace URI}LocalName" */
  concept: string
  prefix: string
  name: string
  contextRef: string
  unitRef: string | null
  decimals: string | null
  value: string
}

export interface ParsedInstance {
  namespaces: Record<string, string>
  schemaRefs: string[]
  contexts: Record<string, ParsedContext>
  units: Record<string, string>
  facts: ParsedFact[]
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => ['xbrli:context', 'xbrli:unit', 'link:schemaRef'].includes(name),
})

function text(node: unknown): string {
  if (node && typeof node === 'object' && '#text' in node) return String((node as Record<string, unknown>)['#text'])
  return String(node ?? '')
}

export function parseInstance(xml: string): ParsedInstance {
  const root = (parser.parse(xml) as Record<string, Record<string, unknown>>)['xbrli:xbrl']
  if (!root) throw new Error('no xbrli:xbrl root')
  const namespaces: Record<string, string> = {}
  for (const [key, value] of Object.entries(root)) {
    if (key.startsWith('@xmlns:')) namespaces[key.slice('@xmlns:'.length)] = String(value)
  }
  const contexts: Record<string, ParsedContext> = {}
  for (const context of (root['xbrli:context'] ?? []) as Array<Record<string, Record<string, unknown>>>) {
    const identifier = context['xbrli:entity']['xbrli:identifier'] as Record<string, unknown>
    const period = context['xbrli:period']
    contexts[String(context['@id'])] = {
      scheme: String(identifier['@scheme']),
      identifier: text(identifier),
      period:
        'xbrli:instant' in period
          ? { instant: text(period['xbrli:instant']) }
          : { startDate: text(period['xbrli:startDate']), endDate: text(period['xbrli:endDate']) },
    }
  }
  const units: Record<string, string> = {}
  for (const unit of (root['xbrli:unit'] ?? []) as Array<Record<string, unknown>>) units[String(unit['@id'])] = text(unit['xbrli:measure'])
  const schemaRefs = ((root['link:schemaRef'] ?? []) as Array<Record<string, unknown>>).map((ref) => String(ref['@xlink:href']))
  const facts: ParsedFact[] = []
  for (const [key, value] of Object.entries(root)) {
    if (key.startsWith('@') || key.startsWith('xbrli:') || key.startsWith('link:') || key === '#text') continue
    const [prefix, name] = key.split(':')
    for (const node of (Array.isArray(value) ? value : [value]) as Array<Record<string, unknown>>) {
      facts.push({
        concept: `{${namespaces[prefix]}}${name}`,
        prefix,
        name,
        contextRef: String(node['@contextRef']),
        unitRef: node['@unitRef'] === undefined ? null : String(node['@unitRef']),
        decimals: node['@decimals'] === undefined ? null : String(node['@decimals']),
        value: text(node),
      })
    }
  }
  return { namespaces, schemaRefs, contexts, units, facts }
}

/**
 * The facts as comparable lines: concept, the context's period (not its id),
 * unit measure, decimals and value. Two instances that file the same figures
 * for the same company and year give the same lines.
 */
export function factLines(instance: ParsedInstance): string[] {
  return instance.facts
    .map((fact) => {
      const context = instance.contexts[fact.contextRef]
      if (!context) throw new Error(`${fact.name}: no context ${fact.contextRef}`)
      const period = 'instant' in context.period ? `@${context.period.instant}` : `${context.period.startDate}..${context.period.endDate}`
      const unit = fact.unitRef === null ? '' : ` ${instance.units[fact.unitRef]} decimals=${fact.decimals}`
      return `${fact.concept} ${period}${unit} = ${fact.value}`
    })
    .sort()
}
