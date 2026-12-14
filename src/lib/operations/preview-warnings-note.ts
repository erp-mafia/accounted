/**
 * The approval card's note from a dry run's own warnings: an operation whose
 * dry run answers preview.warnings (OperationWarning, both languages) puts
 * their Swedish sentences in the staged compliance_warning, so the person who
 * approves reads what the agent read. Pure.
 */
import type { OperationStageExtras } from './types'

export function previewWarningsNote(preview: Record<string, unknown>): OperationStageExtras {
  const notes = (Array.isArray(preview.warnings) ? preview.warnings : [])
    .map((warning: unknown) => (warning as { message_sv?: unknown } | null)?.message_sv)
    .filter((note): note is string => typeof note === 'string' && note !== '')
  return notes.length > 0 ? { complianceNote: notes.join(' ') } : {}
}
