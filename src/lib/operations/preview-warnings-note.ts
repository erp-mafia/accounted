/**
 * The approval card's note from a dry run's own warnings: an operation whose
 * dry run answers preview.warnings (OperationWarning, both languages) puts
 * their Swedish sentences in the staged compliance_warning, so the person who
 * approves reads what the agent read. Pure.
 */
import { voucherDatedAheadWarning } from '@/lib/bookkeeping/voucher-dated-ahead'
import type { OperationStageExtras, OperationWarning } from './types'

function isOperationWarning(value: unknown): value is OperationWarning {
  const warning = (value ?? {}) as Partial<OperationWarning>
  return [warning.code, warning.message_sv, warning.message_en].every((text) => typeof text === 'string' && text !== '')
}

/** The warnings of a dry run's preview, for the v1 door to answer in meta.warnings as the write does. Pure. */
export function previewWarnings(preview: Record<string, unknown>): OperationWarning[] {
  return Array.isArray(preview.warnings) ? preview.warnings.filter(isOperationWarning) : []
}

export function previewWarningsNote(preview: Record<string, unknown>): OperationStageExtras {
  const notes = (Array.isArray(preview.warnings) ? preview.warnings : [])
    .map((warning: unknown) => (warning as { message_sv?: unknown } | null)?.message_sv)
    .filter((note): note is string => typeof note === 'string' && note !== '')
  return notes.length > 0 ? { complianceNote: notes.join(' ') } : {}
}

/**
 * The approval card's note when a staged booking or rättelse dates a
 * verifikat after today (lib/bookkeeping/voucher-dated-ahead.ts): the
 * dashboard's doors ask the person, and on a proposal the approval is the
 * click past it. `replacesEntryDate` is the date a rättelse moves the
 * verifikat from: unchanged, nothing is said. Pure.
 */
export function datedAheadNote(entryDate: unknown, replacesEntryDate?: unknown): OperationStageExtras {
  if (typeof entryDate !== 'string') return {}
  const warning = voucherDatedAheadWarning(entryDate, {
    replacesEntryDate: typeof replacesEntryDate === 'string' ? replacesEntryDate : null,
  })
  return warning ? { complianceNote: warning.message_sv } : {}
}
