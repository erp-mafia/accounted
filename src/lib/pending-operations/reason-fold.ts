import { firstSentence } from '@/lib/settings/first-sentence'

/**
 * How the review of a proposal shows the stager's reason (agent_reason, one
 * or two sentences): a reason that reads as a paragraph keeps its first
 * sentence in view and folds the rest behind a disclosure, closed until
 * asked for. A short reason, or one of a single sentence, is shown whole.
 *
 * `foldOver` is the length from which a free text reads as a paragraph on
 * the review template (preview-parts' stacked text): shorter, it sits on one
 * line beside its label, and there is nothing to fold.
 */
export function foldReason(reason: string, foldOver: number): { first: string; rest: string | null } {
  const whole = reason.trim()
  if (whole.length <= foldOver) return { first: whole, rest: null }
  return firstSentence(whole)
}
