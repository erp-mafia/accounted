/**
 * The note on finansiella anläggningstillgångar in the iXBRL document, K2
 * and K3: the text of ledger-fixed-asset-notes.ts, one paragraph per balance
 * sheet post. Its rows print untagged: the taxonomy splits the movements in
 * ways the ledger does not tell apart, and the opening and closing balances
 * stand with them. The redovisat värde is the balance sheet post, the same
 * data in a second place, so it is tagged there too (Tillämpningsanvisning
 * iXBRL 2.7.2) and only with the post's own value (2.7.1). One that differs
 * prints untagged and the user is told.
 */
import {
  FINANCIAL_CARRYING_LABEL,
  FINANCIAL_POST_LABELS,
} from '@/lib/bokslut/arsredovisning/ledger-fixed-asset-notes'
import { formatNoteKronor } from '@/lib/bokslut/arsredovisning/pdf-format'
import { roundWhole as wholeKronor } from '../whole-kronor'
import { getConcept, type TaxonomyRegistry } from '../taxonomy/registry'
import type { IxbrlArsredovisningInput, IxbrlNote } from '../types'
import type { FactWriter } from './ix'
import { escapeText, formatSekAbs, paragraphList } from './xml'

export function renderFinancialAssetNote(
  writer: FactWriter,
  registry: TaxonomyRegistry,
  input: IxbrlArsredovisningInput,
  note: Pick<IxbrlNote, 'body'> & { posts: readonly string[] },
  warnings: string[],
): string[] {
  const before = `${escapeText(FINANCIAL_CARRYING_LABEL)}: `
  return paragraphList(note.body).map((paragraph) => {
    // By the paragraph's own heading: the user may have replaced the text.
    const post = note.posts.find((concept) =>
      paragraph.startsWith(`<p>${escapeText(FINANCIAL_POST_LABELS[concept] ?? concept)}<br/>`),
    )
    const at = paragraph.indexOf(before)
    if (!post || at < 0 || getConcept(registry, post)?.dataType !== 'xbrli:monetaryItemType') return paragraph
    const start = at + before.length
    const balanceSheet = wholeKronor(input.br[post]?.current ?? 0)
    const amount = `${escapeText(formatNoteKronor(balanceSheet))} kr`
    const rest = paragraph.slice(start)
    if (!rest.startsWith(amount)) {
      warnings.push(
        `Noten Finansiella anläggningstillgångar: utgående redovisat värde för ${FINANCIAL_POST_LABELS[post]} skiljer sig från balansräkningens post (${balanceSheet < 0 ? '−' : ''}${formatSekAbs(balanceSheet)} kr): beloppet i noten är inte taggat. Stäm av noten mot bokföringen innan inlämning.`,
      )
      return paragraph
    }
    return `${paragraph.slice(0, start)}${writer.money(post, 'balans0', balanceSheet)} kr${rest.slice(amount.length)}`
  })
}
