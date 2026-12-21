/**
 * Whether an årsredovisning holds information left untagged: the value of
 * ArsredovisningEjTaggadInformation (se-misc-base 2017-09-30, the "race"
 * taxonomy), documented as "Årsredovisningen innehåller information som
 * inte har taggats så en visuell granskning av handlingen kan vara
 * nödvändig" (Tillämpningsanvisning iXBRL §2.22).
 *
 * Read off the pages as rendered, so the answer follows whatever any section
 * tags or leaves untagged. It reads this generator's markup, where every
 * heading is an h element and every row and column label a th:
 *   - text inside a fact (ix:nonNumeric, ix:nonFraction, ix:continuation,
 *     ix:footnote) is tagged;
 *   - headings and table headers (h1 to h6, th, caption) are labels, except
 *     a row header of the class `untagged`: what the row is about is data the
 *     taxonomy has a concept for, given in words only (note-figures.ts);
 *   - an untagged figure, a digit outside a fact and a label, is information;
 *   - so is untagged text in a paragraph, list item or table cell that holds
 *     no fact: the words around a fact are its own wording.
 * A sign or punctuation alone (the − before an amount) is not information.
 * In doubt the answer is true: it only asks for a visual review, while a
 * false one would hide untagged information. Bolagsverket's K3 examples 1
 * and 3 set the flag to false with only labels, note references, page
 * headers, the title page, the signatures and fixed sentences untagged; the
 * caller leaves out the title page and the signatures.
 */
import { hasClass, isElement, parse, type Element as MarkupElement, type Node as MarkupNode } from './print-model'

const FACT_TAGS = new Set(['ix:nonNumeric', 'ix:nonFraction', 'ix:continuation', 'ix:footnote'])
const LABEL_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'th', 'caption'])
const CONTENT_TAGS = new Set(['p', 'li', 'td', 'dd'])

const holdsFact = (node: MarkupNode): boolean =>
  isElement(node) && (FACT_TAGS.has(node.tag) || node.children.some(holdsFact))

/** The words of a text node, its character references read as spaces. */
const wordsOf = (text: string): string => text.replace(/&#?\w+;/g, ' ')

function untagged(node: MarkupNode, content: MarkupElement | null): boolean {
  if (!isElement(node)) {
    const words = wordsOf(node)
    if (/\p{N}/u.test(words)) return true
    return /\p{L}/u.test(words) && !(content && holdsFact(content))
  }
  if (node.tag === 'th' && hasClass(node, 'untagged')) return true
  if (FACT_TAGS.has(node.tag) || LABEL_TAGS.has(node.tag)) return false
  const next = CONTENT_TAGS.has(node.tag) ? node : content
  return node.children.some((child) => untagged(child, next))
}

/** True when any of the pages holds information outside a fact. */
export function carriesUntaggedInformation(pages: ReadonlyArray<string | { html: string }>): boolean {
  return pages.some((page) => parse(typeof page === 'string' ? page : page.html).some((node) => untagged(node, null)))
}
