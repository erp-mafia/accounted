/**
 * A K3 note of figures in the iXBRL document (NoteEntry.figures,
 * arsredovisning/note-figures.ts): one table with each amount tagged with
 * its concept in the year's context, balans0 for an instant concept and
 * period0 for a duration one, as Bolagsverket's K3 examples tag the note on
 * operationella leasingavtal (Exempel 1a, 2 and 3 on taxonomier.se). An
 * amount the note deducts prints with a minus outside the fact, the fact
 * itself positive in the direction its label names (Tillämpningsanvisning
 * iXBRL 2.10.6). The comment under the table is one text fact of the note's
 * comment concept.
 *
 * An amount that repeats a balance sheet post (the redovisat värde) is the
 * same data in a second place: tagged there too (TA 2.7.2), and only with
 * the post's own value (TA 2.7.3). One that differs prints untagged and the
 * user is told. A row whose concept the registry does not hold prints
 * untagged.
 */
import type { NoteFigures, NoteFigureRow } from '@/lib/bokslut/arsredovisning/note-figures'
import { roundWhole as wholeKronor } from '../whole-kronor'
import { getConcept, type TaxonomyRegistry } from '../taxonomy/registry'
import type { IxbrlArsredovisningInput } from '../types'
import type { FactWriter } from './ix'
import { periodColumnLabel } from './layout'
import { textConceptContext } from './note-concepts'
import type { PrintText } from './print-model'
import { el, escapeText, formatSekAbs, paragraphList, paragraphs } from './xml'

type AmountRow = Extract<NoteFigureRow, { kind: 'amount' }>

/** The context an amount of the concept takes, null when the registry holds no monetary concept of that name. */
function amountContext(registry: TaxonomyRegistry, concept: string | null): 'balans0' | 'period0' | null {
  const definition = concept ? getConcept(registry, concept) : null
  if (!definition || definition.dataType !== 'xbrli:monetaryItemType') return null
  if (definition.periodType === 'instant') return 'balans0'
  return definition.periodType === 'duration' ? 'period0' : null
}

function amountCell(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  title: string,
  row: AmountRow,
  warnings: string[],
): string {
  const amount = wholeKronor(row.amount)
  const displayMinus = Boolean(row.deducted) && amount !== 0
  const untagged = () => {
    const text = escapeText(formatSekAbs(amount))
    return displayMinus !== amount < 0 && amount !== 0 ? `−${text}` : text
  }
  const context = amountContext(registry, row.concept)
  if (!row.concept || !context) return untagged()
  const posted = input.br[row.concept]?.current
  if (posted !== undefined && posted !== amount) {
    warnings.push(
      `${title}: ${row.label.toLowerCase()} i noten (${amount} kr) skiljer sig från balansräkningens post (${posted} kr): beloppet i noten är inte taggat. Stäm av registret mot bokföringen innan inlämning.`,
    )
    return untagged()
  }
  return writer.money(row.concept, context, amount, { displayMinus })
}

export function renderNoteFigures(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  title: string,
  figures: NoteFigures,
  warnings: string[],
  opts: { continueTexts?: boolean } = {},
): Array<string | PrintText> {
  // The column is the balansdag for amounts on it, the year for the year's.
  const firstAmount = figures.rows.find((row): row is AmountRow => row.kind === 'amount')
  const column =
    firstAmount && amountContext(registry, firstAmount.concept) === 'period0'
      ? periodColumnLabel(input.period)
      : input.period.end
  const rows: string[] = [el('tr', {}, el('th', {}, '') + el('th', { class: 'num' }, escapeText(column)))]
  let indent = false
  for (const row of figures.rows) {
    if (row.kind === 'heading') {
      rows.push(el('tr', {}, el('th', { scope: 'row' }, escapeText(row.label)) + el('td', { class: 'num' }, '')))
      indent = true
      continue
    }
    rows.push(
      el(
        'tr',
        { class: row.sum ? 'subtotal' : null },
        el('th', { scope: 'row', class: indent && !row.sum ? 'indent' : null }, escapeText(row.label)) +
          el('td', { class: 'num' }, amountCell(writer, registry, input, title, row, warnings)),
      ),
    )
  }
  const parts: Array<string | PrintText> = [el('table', {}, rows.join(''))]
  const comment = figures.comment?.trim()
  if (comment) {
    const context = figures.commentConcept ? textConceptContext(registry, figures.commentConcept) : null
    if (figures.commentConcept && context) {
      parts.push(
        opts.continueTexts
          ? writer.continuedText(figures.commentConcept, context, comment)
          : writer.textHtml(figures.commentConcept, context, paragraphs(comment)),
      )
    } else {
      parts.push(...paragraphList(comment))
    }
  }
  return parts
}
