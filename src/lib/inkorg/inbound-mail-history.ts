import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The received-mail history (#2181): one row per mail and inbox, read from
 * the InboundMailReceived events the inbound webhook appends to
 * processing_history, so a person or an agent can tell "never arrived" from
 * "arrived and filed nothing new" (every attachment a duplicate) or "arrived
 * and was rejected". The Inkorg's Inkomna mejl panel
 * (GET /api/extensions/ext/invoice-inbox/inbound-history) and the
 * inbox-items.list-inbound-mail operation (v1 and MCP) read it here.
 *
 * The event carries ids and a closed vocabulary only: no sender, no subject
 * and no address. The company's own inbox address is resolved from inbox_id
 * at read time, as its local part.
 */

/** The window the panel reads when it names none. */
export const INBOUND_MAIL_HISTORY_DEFAULT_DAYS = 30
/** The longest window a read may ask for. */
export const INBOUND_MAIL_HISTORY_MAX_DAYS = 365
/** The most mails one read answers; has_more says the window held more. */
export const INBOUND_MAIL_HISTORY_LIMIT = 200

/**
 * One received mail: the event's ids and time, its payload as the webhook
 * stored it (inbox_id, tags, unknown_tag_count, kind_hint, tag_conflict,
 * outcome, attachment_count, inbox_item_id, attachments), and the inbox's
 * local part and status, null when the inbox row is gone.
 */
export type InboundMailHistoryRow = Record<string, unknown> & {
  event_id: string
  /**
   * The mail's key (receivedMailKey): the payload's mail_key, or the
   * correlation id of an intake address's mail, whose key is a uuid itself.
   */
  email_id: string
  occurred_at: string
  inbox_local_part: string | null
  inbox_status: string | null
  /** A saved mail a person uploaded (payload door 'upload'): who, from the event's actor. */
  uploaded_by?: string
}

export interface InboundMailHistory {
  days: number
  /** True when the window held more than INBOUND_MAIL_HISTORY_LIMIT mails: the oldest were cut off. */
  has_more: boolean
  mails: InboundMailHistoryRow[]
}

/**
 * The company's received mails of the last `days` days, newest first, at
 * most INBOUND_MAIL_HISTORY_LIMIT. `days` is a validated whole number of
 * days (1 to INBOUND_MAIL_HISTORY_MAX_DAYS); the caller checks it. Throws
 * the PostgREST error of a failed history read; a failed inbox read leaves
 * the addresses null.
 */
export async function readInboundMailHistory(
  supabase: SupabaseClient,
  companyId: string,
  days: number,
): Promise<InboundMailHistory> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()

  const { data, error } = await supabase
    .from('processing_history')
    .select('event_id, correlation_id, occurred_at, payload, actor')
    .eq('company_id', companyId)
    .eq('event_type', 'InboundMailReceived')
    .gte('occurred_at', since)
    .order('occurred_at', { ascending: false })
    // One past the cap: the extra row only says whether older mail in the
    // window was cut off.
    .limit(INBOUND_MAIL_HISTORY_LIMIT + 1)
  if (error) throw error

  const rows = (data ?? []) as Array<{
    event_id: string
    correlation_id: string
    occurred_at: string
    payload: unknown
    actor?: unknown
  }>
  const hasMore = rows.length > INBOUND_MAIL_HISTORY_LIMIT
  const page = rows.slice(0, INBOUND_MAIL_HISTORY_LIMIT)

  // The event stores inbox_id only (no address, see the webhook); the
  // company's own addresses are resolved here.
  const inboxes = new Map<string, { local_part: string; status: string }>()
  if (page.length > 0) {
    const { data: inboxRows } = await supabase
      .from('company_inboxes')
      .select('id, local_part, status')
      .eq('company_id', companyId)
    for (const row of (inboxRows ?? []) as Array<{ id: string; local_part: string; status: string }>) {
      inboxes.set(row.id, { local_part: row.local_part, status: row.status })
    }
  }

  return {
    days,
    has_more: hasMore,
    mails: page.map((row) => {
      const { mail_key: mailKey, ...payload } = (row.payload ?? {}) as Record<string, unknown>
      const inbox = typeof payload.inbox_id === 'string' ? inboxes.get(payload.inbox_id) : undefined
      // A saved mail has no inbox address: the person who uploaded it is
      // the event's actor (a user id, no name).
      const actor = (row.actor ?? {}) as { type?: unknown; id?: unknown }
      const uploadedBy =
        payload.door === 'upload' && actor.type === 'user' && typeof actor.id === 'string' ? actor.id : null
      return {
        event_id: row.event_id,
        email_id: typeof mailKey === 'string' ? mailKey : row.correlation_id,
        occurred_at: row.occurred_at,
        ...payload,
        inbox_local_part: inbox?.local_part ?? null,
        inbox_status: inbox?.status ?? null,
        ...(uploadedBy ? { uploaded_by: uploadedBy } : {}),
      }
    }),
  }
}
