import type { SupabaseClient } from '@supabase/supabase-js'
import { renderChannelContextNotes } from '@/lib/documents/channel-context-notes'
import { createLogger } from '@/lib/logger'
import type { InboxChannelContext } from '@/types'

const log = createLogger('documents/channel-context-notes-read')

/**
 * What the sender told the chat intake about a document (who took part, the
 * purpose, their note), as text for a field a person reads and can change
 * before booking: the photo's caption is included for that reason (see
 * ChannelContextNotesOptions.includeCaption), so never use this on a path
 * that books unseen. Null when nothing was said, and when the read fails: the
 * person books as before, with the text to write themselves.
 */
export async function readEditableChannelNotes(
  supabase: SupabaseClient,
  companyId: string,
  documentId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('channel_context')
    .eq('company_id', companyId)
    .eq('document_id', documentId)
    .not('channel_context', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    log.warn('chat notes of a document not read', { documentId, error: error.message })
    return null
  }
  const context = (data as { channel_context: InboxChannelContext | null } | null)?.channel_context
  return renderChannelContextNotes(context, { includeCaption: true })
}
