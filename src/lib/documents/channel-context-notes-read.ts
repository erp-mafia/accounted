import type { SupabaseClient } from '@supabase/supabase-js'
import { renderChannelContextNotes } from '@/lib/documents/channel-context-notes'
import { createLogger } from '@/lib/logger'
import type { InboxChannelContext } from '@/types'

const log = createLogger('documents/channel-context-notes-read')

/** What the sender wrote about a document, and the document it is about. */
export interface EditableChannelNotes {
  documentId: string
  text: string
}

/**
 * What the sender told the chat intake about a document (who took part, the
 * purpose, their note), as text for a field a person reads and can change
 * before booking: the photo's caption is included for that reason (see
 * ChannelContextNotesOptions.includeCaption), so never use this on a path
 * that books unseen. The document is named itself, or by the bank row its
 * inbox item is matched to, for a row that has no document pinned
 * (loadTransactionUnderlag shows that one). Null when nothing was said, and
 * when the read fails: the person books as before, with the text to write
 * themselves.
 */
export async function readEditableChannelNotes(
  supabase: SupabaseClient,
  companyId: string,
  underlag: { documentId: string } | { matchedTransactionId: string },
): Promise<EditableChannelNotes | null> {
  const items = supabase
    .from('invoice_inbox_items')
    .select('document_id, channel_context')
    .eq('company_id', companyId)
  const { data, error } = await (
    'documentId' in underlag
      ? items.eq('document_id', underlag.documentId).not('channel_context', 'is', null)
      : // The newest match, from the chat or not: the one the screen shows.
        items.eq('matched_transaction_id', underlag.matchedTransactionId)
  )
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    log.warn('chat notes of a document not read', { ...underlag, error: error.message })
    return null
  }
  const item = data as { document_id: string | null; channel_context: InboxChannelContext | null } | null
  const text = renderChannelContextNotes(item?.channel_context, { includeCaption: true })
  return item?.document_id && text ? { documentId: item.document_id, text } : null
}
