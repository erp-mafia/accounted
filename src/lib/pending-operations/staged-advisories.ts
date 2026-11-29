/**
 * The preview a staged proposal is stored with: the staging tool's own
 * advisories and the filed-momsperiod note (./filed-vat-note.ts) in
 * compliance_warning, as every surface reads them (the Rutin row, the review,
 * the chat's approval card), and the periods the note names as data beside
 * it (filed_vat_periods), which a company rule reads before it books a
 * proposal without a person. One call for every door that stages: the MCP
 * server, the v1 stage mode and its dry run.
 */
import { stagedFiledVatNote, type FiledVatNoteContext } from './filed-vat-note'

export async function stagedAdvisories(
  ctx: FiledVatNoteContext,
  op: { operation_type: string; params: Record<string, unknown>; preview_data: Record<string, unknown> },
  complianceNote: string | undefined,
): Promise<{ preview: Record<string, unknown>; complianceNote: string }> {
  const filedVat = await stagedFiledVatNote(ctx, op)
  const note = [complianceNote, filedVat?.text].filter((text): text is string => !!text).join(' ')
  return {
    complianceNote: note,
    preview: {
      ...op.preview_data,
      ...(note ? { compliance_warning: note } : {}),
      ...(filedVat ? { filed_vat_periods: filedVat.periods } : {}),
    },
  }
}
