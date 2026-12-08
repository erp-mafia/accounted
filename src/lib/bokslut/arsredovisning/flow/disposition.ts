/**
 * What Steg 5 (Resultatdisposition) shows for the dividend in the field
 * before it is saved: what is carried forward, whether the dividend is more
 * than the fritt eget kapital it is taken from, and the text the report
 * prints. Each answer comes from its one definition (dividend-equity.ts,
 * disposition-text.ts); this only reads them for an amount not saved yet.
 */
import { roundOre } from '@/lib/money'
import { dividendExceedsFreeEquity } from '../dividend-equity'
import { defaultDispositionText, isGeneratedDispositionText } from '../disposition-text'

export interface DispositionDraftInput {
  /** The sum at the årsstämma's disposal: fritt eget kapital (resultatdisposition_amounts.total). */
  total: number
  /** The dividend in the field; 0 for none. */
  dividend: number
  /** The text the report prints now: the board's own, or the sentence for the saved dividend. */
  reportText: string
}

export interface DispositionDraft {
  /** Balanseras i ny räkning: the sum less the dividend. */
  carriedForward: number
  /** The dividend is more than the fritt eget kapital (ABL 17 kap. 3 §, the beloppsspärr). */
  exceedsFreeEquity: boolean
  /** The text the report prints with this dividend. */
  text: string
  /** The board wrote the text: it stays as written when the dividend changes. */
  ownText: boolean
}

export function dispositionDraft({ total, dividend, reportText }: DispositionDraftInput): DispositionDraft {
  const ownText = !isGeneratedDispositionText(reportText)
  return {
    carriedForward: roundOre(total - dividend),
    exceedsFreeEquity: dividendExceedsFreeEquity(dividend, total),
    text: ownText ? reportText : defaultDispositionText({ proposed_dividend: dividend, total }),
    ownText,
  }
}

/**
 * The text a save stores, as the one-page view stores it: null while it is a
 * generated sentence, so the report keeps writing the sentence for whatever
 * dividend is proposed. An emptied text is the generated sentence too, never
 * an empty proposal.
 */
export function storedDispositionText(text: string): string | null {
  const trimmed = text.trim()
  return trimmed === '' || isGeneratedDispositionText(trimmed) ? null : text
}
