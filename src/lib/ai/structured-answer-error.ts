import type { AiUsage } from './types'

/**
 * The model was called and billed but gave no structured answer: it refused,
 * or its answer was cut off at max_tokens. The stop reason tells the two
 * apart, and the usage is what the call cost.
 */
export class StructuredAnswerError extends Error {
  constructor(
    what: string,
    readonly model: string,
    readonly usage: AiUsage,
    readonly stopReason: string | null,
  ) {
    super(`${what} (stop_reason: ${stopReason ?? 'unknown'})`)
    this.name = 'StructuredAnswerError'
  }
}
