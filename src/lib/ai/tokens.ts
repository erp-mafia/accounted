import type { AiUsage } from './types'

/**
 * Room for thinking on top of a caller's maxTokens, on a model that thinks
 * before it answers. Thinking counts toward max_tokens, and a caller's number
 * is the size of the answer: 700 for an account choice would be spent before
 * the answer began. Only what is used is billed.
 */
export const THINKING_ROOM_TOKENS = 8_000

/** Sum usage across the model calls behind one answer so the reported cost is truthful. */
export function addUsage(a: AiUsage, b: AiUsage): AiUsage {
  const s = (x: number | null, y: number | null) => (x ?? 0) + (y ?? 0)
  return {
    inputTokens: s(a.inputTokens, b.inputTokens),
    outputTokens: s(a.outputTokens, b.outputTokens),
    cacheCreationInputTokens: s(a.cacheCreationInputTokens, b.cacheCreationInputTokens),
    cacheReadInputTokens: s(a.cacheReadInputTokens, b.cacheReadInputTokens),
  }
}
