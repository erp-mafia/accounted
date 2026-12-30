/**
 * What an approval that went through left to look at, as the write said it
 * beside its answer (`data.warnings` from commitPendingOperation): a step
 * whose code ends in _FAILED, such as a duplicate check that could not be
 * made. The write's other warnings were on the card the person approved, and
 * are not said again.
 */
import type { AnswerWarning } from '@/components/common/outcome-toast'
import type { OperationWarning } from '@/lib/operations/types'

const isUnfinished = (warning: unknown): warning is OperationWarning => {
  const { code, message_sv, message_en } = (warning ?? {}) as Partial<Record<keyof OperationWarning, unknown>>
  return typeof code === 'string' && code.endsWith('_FAILED') && typeof message_sv === 'string' && typeof message_en === 'string'
}

/** Each thing once: several approvals of one run can leave the same thing undone. */
export function oncePerText(warnings: readonly AnswerWarning[]): AnswerWarning[] {
  return [...new Map(warnings.map((warning) => [warning.message, warning])).values()]
}

export function unfinishedWarningsOf(data: unknown): AnswerWarning[] {
  const warnings = (data as { warnings?: unknown } | null | undefined)?.warnings
  if (!Array.isArray(warnings)) return []
  return oncePerText(warnings.filter(isUnfinished).map(({ code, message_sv, message_en }) => ({ code, message: message_sv, message_en })))
}
