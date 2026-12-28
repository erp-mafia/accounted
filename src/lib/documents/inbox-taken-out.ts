import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Whether an inbox item for the document was taken out of the Inkorg and not
 * put back: a person's "Ta bort från Inkorgen", or the system's for a copy of a
 * booked purchase, a private purchase or a mail with nothing to book
 * (deleteInboxItem). Each removal keeps the item on its decision row
 * (suggestion_log.removed_item); a put-back item is an inbox item again, so a
 * caller that asks this has found none for the document. A background job
 * does not queue such a document again: only a person puts it back, from
 * Senast borttagna (restoreInboxItem, lib/operations/inbox-restore.ts) or by
 * its type in Dokument. A read that fails throws, so the caller files
 * nothing rather than undo a removal.
 */
export async function wasTakenOutOfInbox(supabase: SupabaseClient, companyId: string, documentId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('suggestion_log')
    .select('id')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .not('removed_item', 'is', null)
    .limit(1)
  if (error) throw new Error(`removed inbox item read failed: ${error.message}`)
  return ((data as Array<{ id: string }> | null) ?? []).length > 0
}
