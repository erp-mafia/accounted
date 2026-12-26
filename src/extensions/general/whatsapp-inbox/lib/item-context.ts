/**
 * channel_context helpers for invoice_inbox_items rows created by the chat
 * channel, plus the processing_history audit events for the question
 * lifecycle (asked/answered/expired: together with representation.raw_answer
 * these form the Skatteverket documentation trail).
 *
 * channel_context is deliberately separate from extracted_data:
 * retry-extraction overwrites extracted_data wholesale, and verified human
 * answers must never share a container with untrusted OCR output.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { createLogger } from '@/lib/logger'
import type { InboxChannelContext } from '@/types'
import { readFailed, writeFailed } from './unanswered'

const log = createLogger('whatsapp-inbox/item-context')

export async function loadItemContext(
  supabase: SupabaseClient,
  inboxItemId: string,
): Promise<InboxChannelContext> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('channel_context')
    .eq('id', inboxItemId)
    .maybeSingle()
  if (error) throw readFailed('item context', error)
  const context = (data as { channel_context: InboxChannelContext | null } | null)
    ?.channel_context
  return context ?? { channel: 'whatsapp' }
}

/**
 * What the sender said, or was asked, written on the item. Throws when it was
 * not saved, so nothing is confirmed that is not there: replacing a context
 * that could not be read would also erase the answers already in it.
 */
export async function updateItemContext(
  supabase: SupabaseClient,
  inboxItemId: string,
  mutate: (context: InboxChannelContext) => InboxChannelContext,
): Promise<void> {
  const current = await loadItemContext(supabase, inboxItemId)
  const { error } = await supabase
    .from('invoice_inbox_items')
    .update({ channel_context: mutate(current) as unknown as Record<string, unknown> })
    .eq('id', inboxItemId)
  if (error) throw writeFailed('item context', error)
}

/**
 * The same for a note about a message that goes out, or a receipt that is
 * filed, whether or not the note is saved. Never throws.
 */
export async function noteItemContext(
  supabase: SupabaseClient,
  inboxItemId: string,
  mutate: (context: InboxChannelContext) => InboxChannelContext,
): Promise<void> {
  try {
    await updateItemContext(supabase, inboxItemId, mutate)
  } catch (err) {
    log.error('item context not noted', err, { inboxItemId })
  }
}

export async function appendQuestionHistory(
  supabase: SupabaseClient,
  args: {
    inboxItemId: string
    eventType: 'ChannelQuestionAsked' | 'ChannelQuestionAnswered' | 'ChannelQuestionExpired'
    questionType: string
    correlationId?: string | null
  },
): Promise<void> {
  try {
    const { data, error } = await supabase
      .from('invoice_inbox_items')
      .select('company_id, correlation_id')
      .eq('id', args.inboxItemId)
      .maybeSingle()
    if (error) throw readFailed('item', error)
    const item = data as { company_id: string; correlation_id: string | null } | null
    if (!item) return
    await appendProcessingHistory({
      companyId: item.company_id,
      correlationId: args.correlationId ?? item.correlation_id ?? args.inboxItemId,
      aggregateType: 'System',
      aggregateId: args.inboxItemId,
      eventType: args.eventType,
      payload: {
        channel: 'whatsapp',
        inbox_item_id: args.inboxItemId,
        question_type: args.questionType,
      },
      actor: { type: 'system', id: 'whatsapp-inbound' },
      occurredAt: new Date(),
    })
  } catch (err) {
    log.error('question history append failed', err, { inboxItemId: args.inboxItemId })
  }
}
