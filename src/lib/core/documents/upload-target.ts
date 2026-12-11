import type { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/invariants/uuid'

/** What an upload names that it cannot be put on: the verifikat, or the line of it. */
export type MissingUploadTarget = 'journal_entry' | 'journal_entry_line'

/**
 * An uploaded document goes onto a verifikat of its own company, and onto a
 * line of that verifikat. Answers the one the upload names that is not there,
 * or null when both are, or it names none. Throws when they cannot be read.
 * One rule for both doors: POST /api/documents and the v1 documents.upload.
 */
export async function missingUploadTarget(
  supabase: SupabaseClient,
  companyId: string,
  target: { journalEntryId?: string | null; journalEntryLineId?: string | null },
): Promise<MissingUploadTarget | null> {
  const { journalEntryId, journalEntryLineId } = target
  if (journalEntryId) {
    if (!isUuid(journalEntryId)) return 'journal_entry'
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id')
      .eq('id', journalEntryId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) throw error
    if (!data) return 'journal_entry'
  }
  if (journalEntryLineId) {
    // The line is the company's when it is on the verifikat found above.
    if (!journalEntryId || !isUuid(journalEntryLineId)) return 'journal_entry_line'
    const { data, error } = await supabase
      .from('journal_entry_lines')
      .select('id')
      .eq('id', journalEntryLineId)
      .eq('journal_entry_id', journalEntryId)
      .maybeSingle()
    if (error) throw error
    if (!data) return 'journal_entry_line'
  }
  return null
}
