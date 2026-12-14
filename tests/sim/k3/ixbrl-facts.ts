/**
 * The amounts an iXBRL document states, read from its own tags: no product
 * code, so a figure the generator tagged wrong is read as it stands. Keyed as
 * ./answer-key.ts keys them (fact): the concept, then the year a duration
 * ends in or the day a balance is stated for.
 */
import { fact } from './answer-key'

const CONTEXT = /<xbrli:context\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/xbrli:context>/g
const NUMBER = /<ix:nonFraction\b([^>]*)>([^<]*)<\/ix:nonFraction>/g
const within = (xml: string, element: string) => new RegExp(`<xbrli:${element}>([^<]+)</xbrli:${element}>`).exec(xml)?.[1]
const attribute = (tag: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1]

export function readFacts(xhtml: string): Map<string, number[]> {
  const contexts = new Map<string, number | string>()
  for (const [, id, body] of xhtml.matchAll(CONTEXT)) {
    const day = within(body, 'instant')
    const end = within(body, 'endDate')
    if (day) contexts.set(id, day)
    else if (end) contexts.set(id, Number(end.slice(0, 4)))
  }
  const facts = new Map<string, number[]>()
  for (const [, tag, text] of xhtml.matchAll(NUMBER)) {
    const when = contexts.get(attribute(tag, 'contextRef') ?? '')
    const concept = attribute(tag, 'name')?.split(':').pop()
    if (when === undefined || !concept) throw new Error(`a figure without a concept or a known context: ${tag}`)
    const shown = Number(text.replace(/[^\d,]/g, '').replace(',', '.'))
    const signed = attribute(tag, 'sign') === '-' ? -shown : shown
    // Decimal shift, rounded: 35,5 at scale -2 is 0.355, not a binary neighbour of it.
    const amount = Math.round(signed * 10 ** Number(attribute(tag, 'scale') ?? 0) * 1e6) / 1e6
    const name = fact(concept, when)
    facts.set(name, [...(facts.get(name) ?? []), amount])
  }
  return facts
}
