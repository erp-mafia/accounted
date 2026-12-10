/**
 * K3 notes tagged with the concept they carry (NoteEntry.concept and
 * conceptTexts): the disclosure matrix's notes and the parts of note 1, each
 * with the most detailed concept the taxonomy has for it
 * (Tillämpningsanvisning iXBRL §2.3.2), as in Bolagsverket's K3 example 3,
 * where every principle is a fact of its own.
 */
import type { NoteConceptText } from '@/lib/bokslut/arsredovisning/types'
import { getConcept, type TaxonomyRegistry } from '../taxonomy/registry'
import type { FactWriter } from './ix'
import type { PrintText } from './print-model'
import { paragraphList, paragraphs } from './xml'

/**
 * The context a text fact of the concept takes (the year for a duration
 * concept, the balance date for an instant one), or null when the registry
 * holds no text concept of that name.
 */
export function textConceptContext(registry: TaxonomyRegistry, concept: string): 'period0' | 'balans0' | null {
  const definition = getConcept(registry, concept)
  if (!definition || definition.kind !== 'item' || definition.abstract) return null
  if (definition.dataType !== 'xbrli:stringItemType') return null
  if (definition.periodType === 'duration') return 'period0'
  return definition.periodType === 'instant' ? 'balans0' : null
}

/**
 * A note made of parts, each tagged with its concept: consecutive parts of
 * one concept are one fact. A part prints untagged when the registry holds
 * no such text concept, or when an earlier part of the note already used
 * its concept: a second fact of a concept in a context with another text is
 * an inconsistent duplicate (Tillämpningsanvisning iXBRL §2.7). With
 * `continueTexts` a fact is a text the page model may divide between pages
 * (FactWriter.continuedText).
 */
export function renderConceptTexts(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  parts: readonly NoteConceptText[],
  opts: { continueTexts?: boolean } = {},
): Array<string | PrintText> {
  const out: Array<string | PrintText> = []
  const used = new Set<string>()
  let start = 0
  while (start < parts.length) {
    const concept = parts[start].concept
    let end = start + 1
    while (end < parts.length && parts[end].concept === concept) end += 1
    const text = parts
      .slice(start, end)
      .map((part) => part.text)
      .join('\n\n')
    const context = concept && !used.has(concept) ? textConceptContext(registry, concept) : null
    if (concept && context) {
      used.add(concept)
      out.push(
        opts.continueTexts ? writer.continuedText(concept, context, text) : writer.textHtml(concept, context, paragraphs(text)),
      )
    } else {
      out.push(...paragraphList(text))
    }
    start = end
  }
  return out
}
