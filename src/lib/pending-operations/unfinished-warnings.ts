/**
 * What an approval that went through left to look at, as the write said it
 * beside its answer (`data.warnings` from commitPendingOperation): the
 * duplicate check that could not be made. The write's other warnings were
 * judged when it was staged and are on the card, some of them worded for
 * before the approval, so they are not said here.
 */
import type { AnswerWarning } from '@/components/common/outcome-toast'
import type { OperationWarning } from '@/lib/operations/types'
import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'

/** Their codes. The approval card in an AI client shows the same ones (mcp-server/widgets/pending-operations.ts). */
export const UNFINISHED_WARNING_CODES: readonly string[] = [DUPLICATE_CHECK_FAILED_WARNING.code]

const isUnfinished = (warning: unknown): warning is OperationWarning => {
  const { code, message_sv, message_en } = (warning ?? {}) as Partial<Record<keyof OperationWarning, unknown>>
  return UNFINISHED_WARNING_CODES.includes(code as string) && typeof message_sv === 'string' && typeof message_en === 'string'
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
