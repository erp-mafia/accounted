/**
 * Deferred conversation worker: inbound WhatsApp rows -> Underlag items,
 * burst-debounced combined acks, clarifying questions and answer handling.
 *
 * The webhook persists rows and 200s fast; this worker runs via the after()
 * idiom (lib/webhooks/dispatch-kick.ts) or the per-minute sweep cron. The
 * whatsapp_messages row IS the durable job record: the atomic claim
 * (UPDATE ... WHERE processing_status='received' RETURNING) makes redelivered
 * webhooks and sweep re-claims safe to race.
 *
 * Reply model (PR4): individual media items ingest immediately, but the
 * RECEIPT ack is debounced per conversation. Every burst invocation sleeps to
 * its own debounce deadline and attempts the atomic pending_ack claim; the
 * single winner sends ONE message: M4 (single) or M5 (numbered list), with at
 * most ONE clarifying question merged in (M7/M9/M10, budgeted). Rejection
 * replies (M15/M17/M18/M29/duplicate) stay immediate and per item.
 *
 * Failure policy: NOTHING here returns a retryable status to Meta. Rejected
 * and rate-limited content acks in chat and lands as 'skipped'; real failures
 * land as 'error' + error_message with a single M18 to the user. A file over
 * the size cap lands as 'error' too, with M29 naming the cap instead of M18.
 * A read the database did not answer decides nothing: the row goes back to
 * 'received' and the sweep runs it again (unanswered.ts).
 */

import { after } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'
import { checkAgentRateLimit } from '@/lib/rate-limits/agent'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { uploadAnswerPlace } from '@/lib/inkorg/underlag-place-read'
import { createLogger } from '@/lib/logger'
import { uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { recordWhatsAppArrival } from './arrival'
import type {
  InboxChannelContext,
  InvoiceExtractionResult,
  WhatsAppConversation,
  WhatsAppMessage,
  WhatsAppPhoneLink,
} from '@/types'
import { sendText, markReadWithTyping, downloadMedia, GraphApiError, MAX_MEDIA_BYTES, MediaTooLargeError } from './graph-api'
import { botCopy, TEMPLATE, type TemplateId } from './messages'
import {
  COMPANY_PIN_TTL_MS,
  MAX_QUESTIONS_PER_BURST,
  MAX_QUESTIONS_PER_DAY,
  STAGED_AWAITING_COMPANY,
  appendRecentQuestion,
  bumpBudget,
  claimAck,
  extractRecipient,
  getContext,
  getOrCreateConversation,
  greetingThrottled,
  loadConversation,
  markRecentQuestion,
  questionsAskedToday,
  resolveAnswerTarget,
  resolveRecipient,
  serviceWindowOpen,
  updateConversation,
  type ConversationContext,
  type QueuedQuestion,
  type QuestionType,
} from './conversation'
import {
  askCompanyQuestion,
  drainParkedRows,
  notifyExpiredParkedRows,
  type CompanyChoiceVia,
} from './company-question'
import { evaluateQuestion, QUESTION_PRIORITY } from './questions'
import { resolveRoutedCompany } from './routing'
import { interpretChatAnswer } from './interpret-answer'
import { appendQuestionHistory, loadItemContext, noteItemContext, updateItemContext } from './item-context'
import {
  applyListQuestionText,
  offerListQuestionAfterBurst,
  offerListQuestionWhenDone,
  parseListQuestionReplyMarker,
} from './list-question'
import { UnansweredError, readFailed, writeFailed } from './unanswered'

const log = createLogger('whatsapp-inbox/process-inbound')

import { leavesTypeOpen, receivedFileType } from '@/lib/core/documents/file-type'
import { CHAT_ALLOWED_MIME_TYPES, chatFileType } from './chat-mime'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatCurrency, formatDateLong } from '@/lib/utils'

/** M17 is sent at most once per this window per sender, not once per file. */
const RATE_LIMIT_NOTICE_WINDOW_MS = 10 * 60 * 1000

/** Upper bound on how long a burst invocation waits for its own deadline. */
const MAX_DEBOUNCE_WAIT_MS = 15 * 1000

/** Rows one combined ack covers at most (defensive bound). */
const MAX_BURST_ROWS = 20

/**
 * How long after an album arrives its photos may still come. Meta delivers an
 * album as a notice of its own and sends the photos as messages of their own
 * a few seconds after it, or never: only then is the sender told.
 */
const ALBUM_PHOTOS_WAIT_MS = 30 * 1000

/** A photo this much older than the album notice still counts as one of its
 *  photos: separate webhook deliveries can arrive out of order. */
const ALBUM_PHOTOS_LEAD_MS = 10 * 1000

/** error_message on an album row whose photos came as messages of their own. */
const ALBUM_PHOTOS_ARRIVED = 'Album: its photos arrived as messages of their own'
/** error_message on an album row whose photos never came: the sender was told. */
const ALBUM_PHOTOS_MISSING = 'Album: its photos never arrived, sender told'

const EXTENSION_FOR_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
}

const STATE_FOR_QUESTION: Record<QuestionType, WhatsAppConversation['state']> = {
  representation: 'awaiting_representation',
  context: 'awaiting_context',
  resend: 'awaiting_resend',
}

const sleepFn = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const STOCKHOLM_CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Stockholm',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

/**
 * The name of a file WhatsApp sent without one (every photo; only a document
 * carries its own): the Swedish day and time the message arrived, to the
 * second, and the start of the message's own id. A day's receipts used to
 * share one name, and the photos of one album arrive within the same second.
 */
function fallbackFilename(mime: string, row: Pick<WhatsAppMessage, 'id' | 'created_at'>): string {
  const ext = EXTENSION_FOR_MIME[mime] ?? 'bin'
  const stored = new Date(row.created_at)
  const arrived = Number.isNaN(stored.getTime()) ? new Date() : stored
  const clock = STOCKHOLM_CLOCK.format(arrived).replace(/:/g, '')
  const tag = row.id.replace(/-/g, '').slice(0, 4)
  return `whatsapp-${todayIsoStockholm(arrived)}-${clock}-${tag}.${ext}`
}

/**
 * Amount as the ack states it. The extraction pipeline preserves the document
 * currency ("Do NOT default to SEK"), so printing every total with 'kr' turned
 * a EUR 250 hotel receipt into "250 kr" on the one surface that tells the user
 * their receipt was filed correctly.
 */
function formatAmount(amount: number, currency: string | null | undefined): string {
  return formatCurrency(amount, (currency ?? '').trim().toUpperCase())
}

async function loadRow(
  supabase: SupabaseClient,
  messageId: string,
): Promise<WhatsAppMessage | null> {
  // read-error-ignored: the row stays 'received', and the sweep takes it
  const { data } = await supabase
    .from('whatsapp_messages')
    .select('*')
    .eq('id', messageId)
    .maybeSingle()
  return (data as WhatsAppMessage | null) ?? null
}

async function loadLink(
  supabase: SupabaseClient,
  phoneLinkId: string,
): Promise<WhatsAppPhoneLink | null> {
  const { data, error } = await supabase
    .from('whatsapp_phone_links')
    .select('*')
    .eq('id', phoneLinkId)
    .maybeSingle()
  if (error) throw readFailed('phone link', error)
  return (data as WhatsAppPhoneLink | null) ?? null
}

/** True when an M17 notice already went to this sender inside the window. */
async function rateLimitNoticeAlreadySent(
  supabase: SupabaseClient,
  senderPhoneHash: string,
): Promise<boolean> {
  const since = new Date(Date.now() - RATE_LIMIT_NOTICE_WINDOW_MS).toISOString()
  // read-error-ignored: told twice is better than never told
  const { data } = await supabase
    .from('whatsapp_messages')
    .select('id')
    .eq('direction', 'outbound')
    .eq('sender_phone_hash', senderPhoneHash)
    // Both m17 variants (minute + day scope) share the window.
    .like('raw_payload->>template', `${TEMPLATE.m17RateLimited}%`)
    .gte('created_at', since)
    .limit(1)
    .maybeSingle()
  return data != null
}

/**
 * Terminal status write. Guarded on processing_status='processing': the row is
 * only ours while we hold the claim, and an unguarded write let a late loser
 * (a sweep re-claim that raced a live worker) overwrite the winner's 'done'
 * and null its inbox_item_id, which silently loses the burst ack and breaks
 * quoted-reply resolution.
 */
async function markStatus(
  supabase: SupabaseClient,
  messageId: string,
  status: 'skipped' | 'error' | 'done',
  extra: { errorMessage?: string | null; inboxItemId?: string | null } = {},
): Promise<void> {
  // Literal payload (no spread) so the phantom-column scanner can verify it.
  await supabase
    .from('whatsapp_messages')
    .update({
      processing_status: status,
      error_message: extra.errorMessage ?? null,
      inbox_item_id: extra.inboxItemId ?? null,
    })
    .eq('id', messageId)
    .eq('processing_status', 'processing')
}

/**
 * Hand the claimed row back untouched: the sweep re-runs it within a minute
 * and gives up through the normal MAX_ATTEMPTS -> M18 path if the failure
 * persists. Parking it as skipped would be permanent.
 */
async function releaseForSweep(supabase: SupabaseClient, messageId: string): Promise<void> {
  await supabase
    .from('whatsapp_messages')
    .update({ processing_status: 'received' })
    .eq('id', messageId)
    .eq('processing_status', 'processing')
}

/** The Underlag item this chat message already produced, if any. The partial
 *  unique index invoice_inbox_items_whatsapp_msg makes this the item-level
 *  idempotency key for a re-processed row. */
async function existingInboxItemId(
  supabase: SupabaseClient,
  whatsappMessageId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('id')
    .eq('whatsapp_message_id', whatsappMessageId)
    .limit(1)
    .maybeSingle()
  if (error) throw readFailed('item of the message', error)
  return (data as { id: string } | null)?.id ?? null
}

/**
 * True when a notice (M18, M34) already went out for this message. A send
 * Meta refused (persisted as 'failed' with no wamid) did not go out: counting
 * it blocked every later M18, so nothing could ever reach the sender (the
 * sweep resends it, pass 7).
 */
async function noticeAlreadySent(
  supabase: SupabaseClient,
  correlationId: string | null,
  template: TemplateId,
): Promise<boolean> {
  if (!correlationId) return false
  // read-error-ignored: told twice is better than never told
  const { data } = await supabase
    .from('whatsapp_messages')
    .select('id')
    .eq('direction', 'outbound')
    .eq('correlation_id', correlationId)
    .eq('raw_payload->>template', template)
    .or('wamid.not.is.null,delivery_status.neq.failed')
    .limit(1)
    .maybeSingle()
  return data != null
}

/**
 * Tell the sender their file failed, at most once per message. Gating this on
 * `attempt <= 1` made it unreachable for exactly the failure the sweep exists
 * for: a first attempt that dies with the instance already counted its
 * attempt, so every re-claim suppressed the notice and the row ended in
 * 'error' with the sender never hearing about that receipt at all.
 * Returns whether a send was attempted (false: one already went out).
 */
export async function sendErrorNoticeOnce(
  supabase: SupabaseClient,
  args: {
    to: string
    senderPhoneHash: string | null
    phoneLinkId: string | null
    conversationId: string | null
    correlationId: string | null
  },
): Promise<boolean> {
  if (await noticeAlreadySent(supabase, args.correlationId, TEMPLATE.m18Error)) return false
  await sendText(supabase, {
    to: args.to,
    body: botCopy('sv').m18Error(),
    template: TEMPLATE.m18Error,
    senderPhoneHash: args.senderPhoneHash,
    phoneLinkId: args.phoneLinkId,
    conversationId: args.conversationId,
    correlationId: args.correlationId,
  })
  return true
}

// ── Company resolution (PR4 ladder) ──────────────────────────

interface ResolvedCompany {
  companyId: string
  via: NonNullable<InboxChannelContext['company_selected_via']>
}

/**
 * True when a company question is still open on the conversation, in any of
 * the shapes it survives in: the awaiting_company state, the options behind a
 * digit answer (kept past the 48h TTL for a late reply), or the company
 * pending_question. Once the sender resolves as 'single' none of them can be
 * answered any more.
 */
function hasDeadCompanyQuestion(conversation: WhatsAppConversation): boolean {
  const context = getContext(conversation)
  return (
    conversation.state === 'awaiting_company' ||
    (context.company_options?.length ?? 0) > 0 ||
    context.pending_question?.type === 'company'
  )
}

/**
 * Conversation pin (live + still a member, sliding 8h) -> default company
 * (still a member) -> sole membership -> null (ask). The ladder itself is
 * resolveRoutedCompany (routing.ts); this adds the pin's sliding TTL.
 *
 * Every membership here means a NON-ARCHIVED company: an archived one is not
 * a place receipts can go, and counting it made a sender with one live
 * company look multi-company (#1589), so they were asked a question Meta
 * refused to deliver.
 *
 * Returns 'transient_error' when the membership query FAILED: a DB blip must
 * not read as "no memberships", which used to park the rows behind an
 * unanswerable company question forever. The caller releases the row so the
 * sweep retries it.
 */
async function resolveCompanyTarget(
  supabase: SupabaseClient,
  link: WhatsAppPhoneLink,
  conversation: WhatsAppConversation | null,
  selectedViaOverride: CompanyChoiceVia | undefined,
): Promise<ResolvedCompany | null | 'transient_error'> {
  const now = new Date()
  const routed = await resolveRoutedCompany(supabase, link, conversation, now)
  if (routed === 'transient_error' || routed === null) return routed
  if (routed.via !== 'pin' || !conversation) return routed

  // Sliding TTL, refreshed at most once a minute. The write is guarded
  // (updateConversation): a blind whole-context replacement here would
  // wipe a pending_question the ack winner wrote in between, and the
  // sweep would then reset the state a minute later.
  const context = getContext(conversation)
  const expiresAt = context.pin_expires_at ? new Date(context.pin_expires_at).getTime() : 0
  if (expiresAt - now.getTime() < COMPANY_PIN_TTL_MS - 60 * 1000) {
    await updateConversation(supabase, conversation, (_current, currentContext) => ({
      context: {
        ...currentContext,
        pin_expires_at: new Date(now.getTime() + COMPANY_PIN_TTL_MS).toISOString(),
      },
    }))
  }
  return { companyId: routed.companyId, via: selectedViaOverride ?? 'pin' }
}

// ── Outcomes ─────────────────────────────────────────────────

export type ProcessOutcome =
  | { kind: 'media_processed'; conversationId: string | null }
  | { kind: 'media_staged'; conversationId: string | null }
  | { kind: 'answer'; conversationId: string | null }
  | { kind: 'none' }

export interface KickOptions {
  /** Set when re-opening rows parked behind a just-answered company question:
   *  their items record the choice mechanism instead of a generic 'pin'. */
  companySelectedVia?: CompanyChoiceVia
}

/**
 * Process one inbound message end to end (media intake OR text answer).
 * Never throws.
 */
export async function processInboundMessage(
  supabase: SupabaseClient,
  messageId: string,
  opts: KickOptions = {},
): Promise<ProcessOutcome> {
  const row = await loadRow(supabase, messageId)
  if (!row) return { kind: 'none' }

  // Atomic claim: only a row still in 'received' can be taken, so a webhook
  // redelivery racing this worker (or the sweep) claims exactly once.
  const { data: claimed } = await supabase
    .from('whatsapp_messages')
    .update({ processing_status: 'processing', attempts: row.attempts + 1 })
    .eq('id', messageId)
    .eq('processing_status', 'received')
    .select('id')
    .maybeSingle()
  if (!claimed) return { kind: 'none' }

  const attempt = row.attempts + 1
  if (row.message_type === 'text') {
    return processAnswerMessage(supabase, row)
  }
  if (row.message_type === 'album') {
    return processAlbumNotice(supabase, row)
  }
  return processMediaMessage(supabase, row, attempt, opts)
}

// ── Album without its photos ─────────────────────────────────

/** True when a photo or file from the same sender came with the album. */
async function albumPhotosArrived(
  supabase: SupabaseClient,
  row: WhatsAppMessage & { phone_link_id: string },
): Promise<boolean> {
  const since = new Date(new Date(row.created_at).getTime() - ALBUM_PHOTOS_LEAD_MS).toISOString()
  const { data, error } = await supabase
    .from('whatsapp_messages')
    .select('id')
    .eq('direction', 'inbound')
    .eq('phone_link_id', row.phone_link_id)
    .in('message_type', ['image', 'document'])
    .gte('created_at', since)
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`album photos could not be read: ${error.message}`)
  return data != null
}

/**
 * An album notice from Meta. Its photos normally follow as messages of their
 * own within seconds and are filed like any other; this only waits for them
 * and, when none came, tells the sender once to send them one at a time.
 * Staying silent here made the chat look broken: the photos never reached
 * Accounted and nothing said so.
 */
async function processAlbumNotice(
  supabase: SupabaseClient,
  row: WhatsAppMessage,
): Promise<ProcessOutcome> {
  try {
    const phoneLinkId = row.phone_link_id
    if (!phoneLinkId) {
      await markStatus(supabase, row.id, 'skipped', { errorMessage: 'Album: no phone link' })
      return { kind: 'none' }
    }
    const albumRow = { ...row, phone_link_id: phoneLinkId }
    let arrived = await albumPhotosArrived(supabase, albumRow)
    const waitMs = new Date(row.created_at).getTime() + ALBUM_PHOTOS_WAIT_MS - Date.now()
    if (!arrived && waitMs > 0) {
      await sleepFn(waitMs)
      arrived = await albumPhotosArrived(supabase, albumRow)
    }
    if (arrived) {
      await markStatus(supabase, row.id, 'skipped', { errorMessage: ALBUM_PHOTOS_ARRIVED })
      return { kind: 'none' }
    }

    // A failed read is not a missing link: it goes to the sweep's retry, so a
    // database blip never silences the notice for good.
    const { data: linkData, error: linkError } = await supabase
      .from('whatsapp_phone_links')
      .select('*')
      .eq('id', phoneLinkId)
      .maybeSingle()
    if (linkError) throw new Error(`phone link could not be read: ${linkError.message}`)
    const link = linkData as WhatsAppPhoneLink | null
    const to = link && !link.revoked_at && !link.muted_at ? resolveRecipient(row, link) : null
    if (!to) {
      await markStatus(supabase, row.id, 'skipped', { errorMessage: 'Album: no one to tell' })
      return { kind: 'none' }
    }
    // A re-claim after the notice went out (the terminal write failed) only
    // finishes the row: the sender is never told twice.
    if (await noticeAlreadySent(supabase, row.correlation_id, TEMPLATE.m34AlbumMissing)) {
      await markStatus(supabase, row.id, 'done', { errorMessage: ALBUM_PHOTOS_MISSING })
      return { kind: 'none' }
    }
    const sent = await sendText(supabase, {
      to,
      body: botCopy('sv').m34AlbumMissing(),
      template: TEMPLATE.m34AlbumMissing,
      senderPhoneHash: row.sender_phone_hash,
      phoneLinkId,
      conversationId: row.conversation_id,
      correlationId: row.correlation_id,
    })
    // Meta refused it, so nothing reached the phone: the sweep sends it again.
    // A transport error is not retried: Meta may already have delivered it.
    if (!sent.ok && sent.failure === 'http_rejected') {
      throw new Error(`album notice refused: ${sent.errorDetail ?? 'no detail'}`)
    }
    await markStatus(supabase, row.id, 'done', { errorMessage: ALBUM_PHOTOS_MISSING })
    return { kind: 'none' }
  } catch (err) {
    // The row stays claimed: the sweep re-claims it like any stuck row.
    log.warn('album check failed; the sweep will retry', {
      error: err instanceof Error ? err.message : String(err),
    })
    return { kind: 'none' }
  }
}

// ── Media intake ─────────────────────────────────────────────

async function processMediaMessage(
  supabase: SupabaseClient,
  row: WhatsAppMessage,
  attempt: number,
  opts: KickOptions,
): Promise<ProcessOutcome> {
  const copy = botCopy('sv')

  const replyBase = {
    senderPhoneHash: row.sender_phone_hash,
    phoneLinkId: row.phone_link_id,
    conversationId: row.conversation_id,
    correlationId: row.correlation_id,
  }
  let to: string | null = null

  try {
    if (!row.phone_link_id || !row.media_id) {
      const link = row.phone_link_id ? await loadLink(supabase, row.phone_link_id) : null
      await markStatus(supabase, row.id, 'error', {
        errorMessage: 'Message row is missing link or media reference',
      })
      // Not policy silence (#1552): a linked sender whose row lost its media
      // reference gets the failure owned out loud, when a reply address can
      // still be resolved through the link.
      const fallbackTo = link && !link.revoked_at ? resolveRecipient(row, link) : null
      if (fallbackTo) {
        await sendErrorNoticeOnce(supabase, { to: fallbackTo, ...replyBase })
      }
      return { kind: 'none' }
    }

    if (row.wamid) await markReadWithTyping(row.wamid)

    const link = await loadLink(supabase, row.phone_link_id)
    if (!link || link.revoked_at) {
      await markStatus(supabase, row.id, 'skipped', {
        errorMessage: 'Phone link revoked before processing',
      })
      // Revoked between arrival and processing is a failure to own, not
      // policy silence (#1552). The number is unlinked NOW, so the accurate
      // reply is the M1 "not linked" copy, throttled exactly like the
      // unknown-sender greeting so a revoked-mid-burst sender gets one.
      const fallbackTo = link ? resolveRecipient(row, link) : extractRecipient(row)
      if (
        fallbackTo &&
        row.sender_phone_hash &&
        !(await greetingThrottled(supabase, row.sender_phone_hash))
      ) {
        await sendText(supabase, {
          to: fallbackTo,
          body: copy.m1Unlinked(),
          template: TEMPLATE.m1Unlinked,
          ...replyBase,
        })
      }
      return { kind: 'none' }
    }
    to = resolveRecipient(row, link)
    if (!to) {
      await markStatus(supabase, row.id, 'error', {
        errorMessage: 'No reply address for message row',
      })
      return { kind: 'none' }
    }

    const conversation = row.conversation_id
      ? await loadConversation(supabase, row.conversation_id)
      : await getOrCreateConversation(supabase, link.id)
    if (conversation && !row.conversation_id) {
      // The webhook could not read it. The ack and the company choice find the row by it.
      const { error } = await supabase
        .from('whatsapp_messages')
        .update({ conversation_id: conversation.id })
        .eq('id', row.id)
      if (error) throw writeFailed('conversation of the message', error)
      replyBase.conversationId = conversation.id
    }

    const replyTo = to
    const refuseFile = async (type: string): Promise<ProcessOutcome> => {
      await sendText(supabase, { to: replyTo, body: copy.m15Unsupported(), template: TEMPLATE.m15Unsupported, ...replyBase })
      await markStatus(supabase, row.id, 'skipped', { errorMessage: `Unsupported media type: ${type || 'unknown'}` })
      return { kind: 'media_processed', conversationId: conversation?.id ?? null }
    }

    // ── MIME allowlist (before staging: never park junk) ───
    // One whose type does not say which file it is waits for its bytes, below.
    const called = chatFileType({ mime: row.media_mime, filename: row.media_filename })
    if (!CHAT_ALLOWED_MIME_TYPES.has(called) && !leavesTypeOpen(called)) {
      return await refuseFile(called)
    }

    // ── Company resolution ─────────────────────────────────
    const resolved = await resolveCompanyTarget(supabase, link, conversation, opts.companySelectedVia)
    if (resolved === 'transient_error') {
      await releaseForSweep(supabase, row.id)
      return { kind: 'none' }
    }
    if (!resolved) {
      if (!conversation) {
        await markStatus(supabase, row.id, 'error', {
          errorMessage: 'No conversation available for company question',
        })
        return { kind: 'none' }
      }
      // Park the row (the row itself is the staged media ref: media stays
      // re-downloadable from Meta for days) and ask the company question
      // exactly once per episode.
      await markStatus(supabase, row.id, 'skipped', { errorMessage: STAGED_AWAITING_COMPANY })
      // read-error-ignored: the count only words the question, and one receipt waits for certain
      const { count } = await supabase
        .from('whatsapp_messages')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', conversation.id)
        .eq('processing_status', 'skipped')
        .eq('error_message', STAGED_AWAITING_COMPANY)
      const askOutcome = await askCompanyQuestion(supabase, {
        conversation,
        link,
        to,
        replyBase,
        stagedCount: count ?? 1,
      })
      if (askOutcome === 'transient_error') {
        // The options could not even be loaded: un-park this row so the
        // sweep retries it, instead of leaving it staged behind a question
        // that was never asked (and might never be).
        await supabase
          .from('whatsapp_messages')
          .update({ processing_status: 'received', error_message: null })
          .eq('id', row.id)
          .eq('processing_status', 'skipped')
          .eq('error_message', STAGED_AWAITING_COMPANY)
        return { kind: 'none' }
      }
      return { kind: 'media_staged', conversationId: conversation.id }
    }
    const companyId = resolved.companyId

    if (resolved.via === 'single' && conversation) {
      // Receipts parked behind an earlier company question can never be
      // answered now: the sender's other memberships are archived (or gone),
      // so that question will not be asked again, and the sole live company
      // is unambiguous by construction. Re-open them so they file here
      // instead of expiring at Meta. Same drain as applyCompanyChoice (one
      // definition, including the release-time media probe); the re-run
      // resolves them as 'single' on its own. default/pin resolution deliberately
      // does not drain: those choices the user can still change, so the
      // open question there is not dead.
      const drained = await drainParkedRows(supabase, conversation.id)
      if (drained.reopenedIds.length > 0) {
        log.info('re-opened receipts parked behind an unaskable company question', {
          conversationId: conversation.id,
          count: drained.reopenedIds.length,
        })
        kickInboundProcessing(drained.reopenedIds)
      }
      if (drained.failed) {
        // Not a reason to keep the dead question: clearing it below is what
        // turns the still-parked rows into orphans the sweep re-opens, and
        // this path drains again on the sender's next receipt anyway.
        log.error('single-company drain failed; rows stay parked for the sweep', null, {
          conversationId: conversation.id,
        })
      }
      await notifyExpiredParkedRows(supabase, { to, replyBase, expiredCount: drained.expiredCount })
      // The question itself is as dead as the rows behind it. Left in place,
      // state 'awaiting_company' turns every typed word into a company_retry
      // that re-offers the archived company, swallows 'byt', and keeps
      // finalizeBurst from asking anything about the drained receipts until
      // the 48h TTL sweep. Guarded and re-checked against fresh state, so a
      // concurrent worker that already cleared it is a no-op, and only the
      // company question is touched: a representation/context question that
      // opened in between stays.
      if (hasDeadCompanyQuestion(conversation)) {
        await updateConversation(supabase, conversation, (current, currentContext) => {
          if (!hasDeadCompanyQuestion(current)) return null
          const nextContext: ConversationContext = { ...currentContext }
          delete nextContext.company_options
          if (nextContext.pending_question?.type === 'company') delete nextContext.pending_question
          return {
            state: current.state === 'awaiting_company' ? 'idle' : current.state,
            context: nextContext,
          }
        })
        log.info('cleared the dead company question on a single-company conversation', {
          conversationId: conversation.id,
        })
      }
    }

    // ── Per-company intake quota (ack-and-drop, never retryable) ──
    const limit = await checkInboxUploadRateLimit(supabase, companyId)
    if (!limit.ok) {
      try {
        await appendProcessingHistory({
          companyId,
          correlationId: row.correlation_id ?? row.id,
          aggregateType: 'System',
          aggregateId: row.id,
          eventType: 'RateLimitedDropped',
          payload: {
            channel: 'whatsapp',
            scope: limit.scope,
            retry_after_sec: limit.retryAfterSec,
            whatsapp_message_id: row.id,
          },
          actor: { type: 'system', id: 'whatsapp-inbound' },
          occurredAt: new Date(),
        })
      } catch (err) {
        log.error('RateLimitedDropped append failed', err)
      }
      if (row.sender_phone_hash && !(await rateLimitNoticeAlreadySent(supabase, row.sender_phone_hash))) {
        // The daily company quota resets at Stockholm midnight, so the
        // template's 10-minute default is simply false there.
        const dayScope = limit.scope === 'day'
        await sendText(supabase, {
          to,
          body: dayScope
            ? copy.m17RateLimitedDay()
            : copy.m17RateLimited({ minutes: Math.max(1, Math.ceil((limit.retryAfterSec ?? 600) / 60)) }),
          template: dayScope ? TEMPLATE.m17RateLimitedDay : TEMPLATE.m17RateLimited,
          ...replyBase,
        })
      }
      await markStatus(supabase, row.id, 'skipped', { errorMessage: 'Rate limited' })
      return { kind: 'media_processed', conversationId: conversation?.id ?? null }
    }

    // ── Already ingested? (idempotency at the item level) ──
    // A sweep re-claim that raced a live worker must adopt the item the
    // winner created, not create a second one: the WORM document is written
    // before the item insert and can never be deleted (7-year retention),
    // and the unique index would make the second insert throw.
    const alreadyIngested = await existingInboxItemId(supabase, row.id)
    if (alreadyIngested) {
      await markStatus(supabase, row.id, 'done', { inboxItemId: alreadyIngested })
      return { kind: 'media_processed', conversationId: conversation?.id ?? null }
    }

    // ── Download (fresh URL per media id; 10 MB stream-checked cap) ──
    const media = await downloadMedia(row.media_id)
    const type = receivedFileType(media.buffer, called)
    if (!CHAT_ALLOWED_MIME_TYPES.has(type)) {
      return await refuseFile(type)
    }

    // ── Upload + extract (the shared invoice-inbox funnel) ──
    // A file the company already had is the funnel's to read, as for every
    // door: it joins the item its earlier copy is on (and records the
    // repeat), or, when that copy never passed the Inkorg, is filed for it.
    // A company link has no person: its receipts are filed on behalf of the
    // member who made the link (routing checked they are still a member).
    const uploaderId = link.user_id ?? link.created_by
    if (!uploaderId) {
      await markStatus(supabase, row.id, 'error', { errorMessage: 'Company link without a member to file for' })
      return { kind: 'none' }
    }
    let filed: Awaited<ReturnType<typeof uploadAndExtract>>
    try {
      filed = await uploadAndExtract(
        supabase,
        uploaderId,
        companyId,
        { name: row.media_filename || fallbackFilename(type, row), buffer: media.buffer, type },
        'whatsapp',
        undefined,
        undefined,
        {
          channelMeta: { whatsappMessageId: row.id, caption: row.body_text ?? null },
          actorId: 'whatsapp-inbound',
        },
      )
    } catch (uploadErr) {
      // The archive refused what the file holds. M18's "försök igen" can never come true for it.
      if ((uploadErr as { code?: unknown } | null)?.code === 'DOC_UPLOAD_INVALID_CONTENT') {
        return await refuseFile(`${type}, content unreadable`)
      }
      // invoice_inbox_items_whatsapp_msg is a unique index: a concurrent
      // worker that got there first is a success, not a failure.
      const adopted = await existingInboxItemId(supabase, row.id)
      if (!adopted) throw uploadErr
      await markStatus(supabase, row.id, 'done', { inboxItemId: adopted })
      return { kind: 'media_processed', conversationId: conversation?.id ?? null }
    }

    const repeat = repeatOf(filed)
    if (repeat) {
      // The message still arrived. One short reply, the upload's answer:
      // when the earlier copy came in and where it is now. No burst ack:
      // nothing new waits in the Inkorg.
      await recordWhatsAppArrival(supabase, {
        row,
        link,
        companyId,
        documentId: filed.document_id,
        // An item filed for it now (booked at birth on its verifikat) is this message's.
        ...(repeat.joined ? {} : { inboxItemId: filed.inbox_item_id }),
      })
      const place = await uploadAnswerPlace(supabase, companyId, filed)
      const date = repeat.receivedAt ? formatDateLong(todayIsoStockholm(new Date(repeat.receivedAt)), 'sv') : null
      await sendText(supabase, { to, body: copy.m4Duplicate({ date, place }), template: TEMPLATE.m4Duplicate, ...replyBase })
      await markStatus(supabase, row.id, 'skipped', { errorMessage: 'Duplicate document (sha256)' })
      return { kind: 'media_processed', conversationId: conversation?.id ?? null }
    }
    const inboxItemId = filed.inbox_item_id
    await recordWhatsAppArrival(supabase, { row, link, companyId, documentId: filed.document_id, inboxItemId })

    // Record how the company was chosen (audit + FieldsRail in PR5).
    await noteItemContext(supabase, inboxItemId, (context) => ({
      ...context,
      company_selected_via: resolved.via,
    }))

    // A new file while a re-send question is open resolves that question:
    // the fresh item supersedes the unreadable one (WORM + anchored-doc
    // invariant forbid swapping the old item's document).
    if (
      conversation?.state === 'awaiting_resend' &&
      getContext(conversation).pending_question?.type === 'resend'
    ) {
      await resolveResendQuestion(supabase, conversation)
    }

    await markStatus(supabase, row.id, 'done', { inboxItemId })
    // No ack here: the burst winner sends ONE combined M4/M5 (+ question).
    return { kind: 'media_processed', conversationId: conversation?.id ?? null }
  } catch (err) {
    if (err instanceof UnansweredError) {
      log.warn('WhatsApp intake handed back to the sweep', { messageId: row.id, attempt, error: err.message })
      await releaseForSweep(supabase, row.id)
      return { kind: 'none' }
    }
    const message =
      err instanceof GraphApiError || err instanceof Error ? err.message : String(err)
    // Our own size cap refused the sender's file: nothing failed, and M18's
    // "försök igen" can never come true for it. Its own reply names the cap.
    const tooLarge = err instanceof MediaTooLargeError
    if (tooLarge) log.warn('WhatsApp file over the size limit', { messageId: row.id, attempt, maxBytes: MAX_MEDIA_BYTES })
    else log.error('WhatsApp intake processing failed', err, { messageId: row.id, attempt })
    try {
      await markStatus(supabase, row.id, 'error', { errorMessage: message.slice(0, 500) })
      if (to && tooLarge) {
        await sendText(supabase, {
          to,
          body: copy.m29FileTooLarge({ maxMb: MAX_MEDIA_BYTES / (1024 * 1024) }),
          template: TEMPLATE.m29FileTooLarge,
          ...replyBase,
        })
      } else if (to) {
        // M18 at most once per message, tracked by the outbound row rather than
        // the attempt counter (a first attempt that died still burned its).
        await sendErrorNoticeOnce(supabase, { to, ...replyBase })
      }
    } catch (innerErr) {
      log.error('Failed to record WhatsApp processing error', innerErr, { messageId: row.id })
    }
    return { kind: 'media_processed', conversationId: row.conversation_id }
  }
}

/**
 * The funnel's answer for a file the company already had, or null for a new
 * one: it joined the earlier copy's item (with when that came in), or was
 * filed onto the verifikat that already holds it. Either way nothing new
 * waits in the Inkorg, and the reply says where it is instead of "received".
 */
function repeatOf(result: object): { joined: boolean; receivedAt: string | null } | null {
  const answer = result as { duplicate?: unknown; already_on_verifikat?: unknown; duplicate_of?: { received_at?: unknown } | null }
  if (answer.duplicate === true) {
    const receivedAt = answer.duplicate_of?.received_at
    return { joined: true, receivedAt: typeof receivedAt === 'string' ? receivedAt : null }
  }
  return answer.already_on_verifikat === true ? { joined: false, receivedAt: null } : null
}

/** Mark the awaiting_resend question answered: old item superseded. */
async function resolveResendQuestion(
  supabase: SupabaseClient,
  conversation: WhatsAppConversation,
): Promise<void> {
  const context = getContext(conversation)
  const pending = context.pending_question
  if (!pending || pending.type !== 'resend' || !pending.inbox_item_id) return
  const oldItemId = pending.inbox_item_id

  await noteItemContext(supabase, oldItemId, (itemContext) => ({
    ...itemContext,
    quality: {
      resend_requested_at: itemContext.quality?.resend_requested_at ?? pending.asked_at,
      resent: true,
      superseded: true,
    },
    pending_question: itemContext.pending_question
      ? { ...itemContext.pending_question, status: 'answered' }
      : { type: 'resend', asked_at: pending.asked_at, status: 'answered' },
  }))

  await updateConversation(supabase, conversation, (_current, currentContext) => {
    const nextContext: ConversationContext = {
      ...currentContext,
      recent_questions: markRecentQuestion(currentContext, oldItemId, 'answered'),
    }
    delete nextContext.pending_question
    return { state: 'idle', context: nextContext }
  })
  await appendQuestionHistory(supabase, {
    inboxItemId: oldItemId,
    eventType: 'ChannelQuestionAnswered',
    questionType: 'resend',
  })
}

// ── Burst finalize: ONE combined ack + at most one question ──

interface BurstEntry {
  row: WhatsAppMessage
  itemId: string
  companyId: string | null
  extracted: InvoiceExtractionResult | null
  /**
   * The reading was skipped (no AI reading on the company's plan, a sandbox,
   * a PDF too long to slice): its empty fields say nothing about the photo.
   */
  unread: boolean
  channelContext: InboxChannelContext | null
  fileSizeBytes: number | null
  ordinal: number
}

function ackLine(entry: BurstEntry): string {
  const merchant =
    entry.extracted?.supplier?.name ?? entry.row.media_filename ?? 'Kvitto'
  const total = entry.extracted?.totals?.total ?? null
  const currency = entry.extracted?.invoice?.currency ?? null
  if (total != null) return `${merchant}, ${formatAmount(total, currency)}`
  return `${merchant}, ${entry.unread ? 'inte avläst' : 'belopp saknas'}`
}

/**
 * Claim and send the combined ack for everything processed in the burst.
 * Safe to call speculatively: losers of the pending_ack claim (or claims
 * that find nothing to ack) do nothing.
 */
export async function finalizeBurst(
  supabase: SupabaseClient,
  conversationId: string,
): Promise<void> {
  try {
    if (!(await claimAck(supabase, conversationId))) return
    const conversation = await loadConversation(supabase, conversationId)
    if (!conversation) return

    const { data: rowsData, error: rowsError } = await supabase
      .from('whatsapp_messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .eq('direction', 'inbound')
      .eq('processing_status', 'done')
      .is('acked_at', null)
      .not('inbox_item_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(MAX_BURST_ROWS)
    // Thrown from here on, the rows stay unacked and the sweep's pass 2b sends the ack.
    if (rowsError) throw readFailed('messages to acknowledge', rowsError)
    const rows = (rowsData ?? []) as WhatsAppMessage[]
    if (rows.length === 0) return

    const now = new Date()
    const nowIso = now.toISOString()
    const rowIds = rows.map((r) => r.id)

    // Legacy rows still carry the sender number; redacted ones do not, and
    // then the reply address comes from the link's encrypted copy.
    let to = rows.map(extractRecipient).find((value) => value != null) ?? null
    if (!to) {
      const link = await loadLink(supabase, conversation.phone_link_id)
      to = rows.map((r) => resolveRecipient(r, link)).find((value) => value != null) ?? null
    }
    // Never initiate outside the 24h service window (no templates in v1):
    // if the window closed, hand off silently and mark the rows covered.
    if (!to || !serviceWindowOpen(conversation, now)) {
      await supabase.from('whatsapp_messages').update({ acked_at: nowIso }).in('id', rowIds)
      return
    }

    // ── Load items + document sizes ────────────────────────
    const itemIds = rows.map((r) => r.inbox_item_id as string)
    const { data: itemsData, error: itemsError } = await supabase
      .from('invoice_inbox_items')
      .select('id, company_id, extracted_data, extraction_skipped, channel_context, document_id')
      .in('id', itemIds)
    if (itemsError) throw readFailed('items to acknowledge', itemsError)
    const itemsById = new Map(
      ((itemsData ?? []) as Array<{
        id: string
        company_id: string
        extracted_data: Record<string, unknown> | null
        extraction_skipped?: boolean | null
        channel_context: InboxChannelContext | null
        document_id: string | null
      }>).map((item) => [item.id, item]),
    )
    const documentIds = [...itemsById.values()]
      .map((item) => item.document_id)
      .filter((id): id is string => id != null)
    const sizesByDocId = new Map<string, number>()
    if (documentIds.length > 0) {
      const { data: docsData, error: docsError } = await supabase
        .from('document_attachments')
        .select('id, file_size_bytes')
        .in('id', documentIds)
      if (docsError) throw readFailed('sizes of the files', docsError)
      for (const doc of (docsData ?? []) as Array<{ id: string; file_size_bytes: number | null }>) {
        if (doc.file_size_bytes != null) sizesByDocId.set(doc.id, doc.file_size_bytes)
      }
    }

    const entries: BurstEntry[] = rows.map((row, index) => {
      const item = itemsById.get(row.inbox_item_id as string)
      return {
        row,
        itemId: row.inbox_item_id as string,
        companyId: item?.company_id ?? null,
        extracted: (item?.extracted_data as InvoiceExtractionResult | null) ?? null,
        unread: item?.extraction_skipped === true,
        channelContext: item?.channel_context ?? null,
        fileSizeBytes: item?.document_id ? (sizesByDocId.get(item.document_id) ?? null) : null,
        ordinal: index + 1,
      }
    })

    // ── Question selection (budgeted, one in flight) ───────
    const context = getContext(conversation)
    const stateIdle = conversation.state === 'idle'
    const askedToday = questionsAskedToday(context, now)
    const queue: QueuedQuestion[] = [...(context.question_queue ?? [])]

    const candidates = entries
      .map((entry) => ({
        entry,
        candidate: evaluateQuestion({
          extracted: entry.extracted,
          unread: entry.unread,
          caption: entry.channelContext?.caption ?? entry.row.body_text,
          mime: entry.row.media_mime,
          filename: entry.row.media_filename,
          fileSizeBytes: entry.fileSizeBytes,
        }),
      }))
      // A question is asked exactly once: an item that already carries one
      // (from a crashed earlier finalize) is never re-considered.
      .filter((c) => c.candidate != null && c.entry.channelContext?.pending_question == null)
      .sort(
        (a, b) =>
          QUESTION_PRIORITY[a.candidate!.type] - QUESTION_PRIORITY[b.candidate!.type] ||
          a.entry.ordinal - b.entry.ordinal,
      )

    let toAsk: { type: QuestionType; entry: BurstEntry } | null = null
    const movedToApp: { type: QuestionType; entry: BurstEntry }[] = []
    let burstAdmitted = 0
    for (const { entry, candidate } of candidates) {
      const type = candidate!.type
      if (askedToday >= MAX_QUESTIONS_PER_DAY) {
        movedToApp.push({ type, entry })
        continue
      }
      if (!toAsk && stateIdle && burstAdmitted < MAX_QUESTIONS_PER_BURST) {
        toAsk = { type, entry }
        burstAdmitted++
        continue
      }
      if (burstAdmitted < MAX_QUESTIONS_PER_BURST && queue.length < MAX_QUESTIONS_PER_BURST) {
        queue.push({ type, inbox_item_id: entry.itemId })
        burstAdmitted++
        continue
      }
      movedToApp.push({ type, entry })
    }

    // ── Compose the ONE outbound message ───────────────────
    const copy = botCopy('sv')
    let body: string
    let template: TemplateId
    let ackItemId: string | null = null

    if (entries.length === 1) {
      const entry = entries[0]
      ackItemId = entry.itemId
      const total = entry.extracted?.totals?.total ?? null
      if (toAsk?.type === 'resend') {
        body = copy.m9Resend({})
        template = TEMPLATE.m9Resend
      } else if (toAsk?.type === 'context') {
        body = copy.m10Context({})
        template = TEMPLATE.m10Context
      } else {
        if (total != null) {
          body = copy.m4Ack({
            merchant: entry.extracted?.supplier?.name ?? null,
            amount: formatAmount(total, entry.extracted?.invoice?.currency ?? null),
            date: entry.extracted?.invoice?.invoiceDate ?? null,
          })
          template = TEMPLATE.m4Ack
        } else if (entry.unread) {
          // Nothing read it, so nothing is on its way: the person fills it in (crm#1779).
          body = copy.m4AckUnread()
          template = TEMPLATE.m4AckUnread
        } else {
          body = copy.m4AckEmpty()
          template = TEMPLATE.m4AckEmpty
        }
        if (toAsk?.type === 'representation') {
          body += `\n\n${copy.m7Representation({})}`
          template = TEMPLATE.m7Representation
        }
      }
    } else {
      body = copy.m5BurstAck({ lines: entries.map(ackLine) })
      template = TEMPLATE.m5BurstAck
      if (toAsk) {
        const ordinal = toAsk.entry.ordinal
        if (toAsk.type === 'representation') {
          body += `\n\n${copy.m7Representation({ ref: `Kvitto ${ordinal} ser ut som representation.` })}`
          template = TEMPLATE.m7Representation
        } else if (toAsk.type === 'resend') {
          body += `\n\n${copy.m9Resend({ ordinal })}`
          template = TEMPLATE.m9Resend
        } else {
          body += `\n\n${copy.m10Context({ ordinal })}`
          template = TEMPLATE.m10Context
        }
        ackItemId = toAsk.entry.itemId
      }
    }

    // ── Persist state BEFORE sending (a fast answer must find it) ──
    // Guarded write: this runs seconds after the reads above, and the answer
    // worker (a different claim entirely) may have settled a question in
    // between. Replacing the whole jsonb blindly resurrected answered
    // questions and dropped queue entries.
    const previousState = conversation.state
    const askedItemId = toAsk?.entry.itemId ?? null
    const committed = await updateConversation(
      supabase,
      conversation,
      (current, currentContext) => {
        const nextContext: ConversationContext = { ...currentContext, question_queue: queue }
        let nextState = current.state
        if (toAsk) {
          nextContext.pending_question = {
            type: toAsk.type,
            inbox_item_id: toAsk.entry.itemId,
            asked_at: nowIso,
          }
          nextContext.recent_questions = appendRecentQuestion(
            currentContext,
            { type: toAsk.type, inbox_item_id: toAsk.entry.itemId, asked_at: nowIso, status: 'open' },
            now,
          )
          nextContext.budget = bumpBudget(currentContext, 1, now)
          nextState = STATE_FOR_QUESTION[toAsk.type]
        }
        return { state: nextState, context: nextContext, last_outbound_at: nowIso }
      },
    )

    if (toAsk) {
      await noteItemContext(supabase, toAsk.entry.itemId, (itemContext) => ({
        ...itemContext,
        pending_question: { type: toAsk!.type, asked_at: nowIso, status: 'open' },
        ...(toAsk!.type === 'resend'
          ? { quality: { ...itemContext.quality, resend_requested_at: nowIso } }
          : {}),
      }))
      await appendQuestionHistory(supabase, {
        inboxItemId: toAsk.entry.itemId,
        eventType: 'ChannelQuestionAsked',
        questionType: toAsk.type,
      })
    }
    for (const moved of movedToApp) {
      await noteItemContext(supabase, moved.entry.itemId, (itemContext) => ({
        ...itemContext,
        pending_question: { type: moved.type, asked_at: nowIso, status: 'moved_to_app' },
      }))
    }

    const last = rows[rows.length - 1]
    const sent = await sendText(supabase, {
      to,
      body,
      template,
      senderPhoneHash: last.sender_phone_hash,
      phoneLinkId: conversation.phone_link_id,
      conversationId,
      correlationId: last.correlation_id,
      inboxItemId: ackItemId,
    })

    if (!sent.ok) {
      // Sends never throw, so an ignored result meant a Graph failure left the
      // user with no ack ever (acked_at blocks the sweep's re-arm) AND the
      // conversation parked on a question they never received, which the next
      // unrelated text would then be interpreted as answering. Undo the
      // question and leave the rows unacked so sweep pass 2b retries.
      if (toAsk && committed && askedItemId) {
        await updateConversation(supabase, committed, (current, currentContext) => {
          if (currentContext.pending_question?.asked_at !== nowIso) return null
          const rolledBack: ConversationContext = { ...currentContext }
          delete rolledBack.pending_question
          rolledBack.recent_questions = (currentContext.recent_questions ?? []).filter(
            (q) => !(q.inbox_item_id === askedItemId && q.asked_at === nowIso),
          )
          rolledBack.budget = bumpBudget(currentContext, -1, now)
          return { state: current.state === STATE_FOR_QUESTION[toAsk.type] ? previousState : current.state, context: rolledBack }
        })
        await noteItemContext(supabase, askedItemId, (itemContext) => {
          if (itemContext.pending_question?.asked_at !== nowIso) return itemContext
          const reverted = { ...itemContext }
          delete reverted.pending_question
          return reverted
        })
      }
      log.warn('combined ack send failed; rows left unacked for the sweep', { conversationId })
      return
    }

    await supabase.from('whatsapp_messages').update({ acked_at: nowIso }).in('id', rowIds)

    // The burst has its ack: an open question from the company's question
    // list comes after the burst's own questions (list-question.ts).
    await offerListQuestionAfterBurst(supabase, conversationId, {
      admitted: burstAdmitted,
      companyIds: entries.map((entry) => entry.companyId),
    })
  } catch (err) {
    log.error('burst finalize failed', err, { conversationId })
  }
}

// ── Answer handling (the only path that may reach the LLM) ───

function renderParticipants(
  participants: { name: string; company: string | null }[],
): string {
  return participants
    .map((p) => (p.company ? `${p.name} (${p.company})` : p.name))
    .join(', ')
}

/** True when the quoted message (context.id) belongs to a receipt: an ack, a receipt question or the receipt itself. */
async function quotesReceipt(supabase: SupabaseClient, quotedWamid: string | null): Promise<boolean> {
  if (!quotedWamid) return false
  const { data, error } = await supabase
    .from('whatsapp_messages')
    .select('inbox_item_id')
    .eq('wamid', quotedWamid)
    .not('inbox_item_id', 'is', null)
    .limit(1)
    .maybeSingle()
  if (error) throw readFailed('quoted message', error)
  return (data as { inbox_item_id: string | null } | null)?.inbox_item_id != null
}

/** Append a chat line to the item's note, keeping whatever is already there. */
async function appendUserNote(
  supabase: SupabaseClient,
  inboxItemId: string,
  text: string,
): Promise<void> {
  await updateItemContext(supabase, inboxItemId, (itemContext) => ({
    ...itemContext,
    user_note: itemContext.user_note ? `${itemContext.user_note}\n${text}` : text,
  }))
}

async function processAnswerMessage(
  supabase: SupabaseClient,
  row: WhatsAppMessage,
): Promise<ProcessOutcome> {
  const copy = botCopy('sv')
  const replyBase = {
    senderPhoneHash: row.sender_phone_hash,
    phoneLinkId: row.phone_link_id,
    conversationId: row.conversation_id,
    correlationId: row.correlation_id,
  }

  try {
    if (!row.phone_link_id) {
      await markStatus(supabase, row.id, 'error', { errorMessage: 'Answer row is missing link' })
      return { kind: 'none' }
    }
    const link = await loadLink(supabase, row.phone_link_id)
    if (!link || link.revoked_at) {
      await markStatus(supabase, row.id, 'skipped', { errorMessage: 'Phone link revoked' })
      return { kind: 'none' }
    }
    const to = resolveRecipient(row, link)
    if (!to) {
      await markStatus(supabase, row.id, 'error', { errorMessage: 'No reply address for answer row' })
      return { kind: 'none' }
    }
    const conversation = row.conversation_id
      ? await loadConversation(supabase, row.conversation_id)
      : null
    const text = (row.body_text ?? '').trim()
    if (!conversation || !text) {
      await markStatus(supabase, row.id, 'skipped', { errorMessage: 'Nothing to answer' })
      return { kind: 'none' }
    }

    const raw = row.raw_payload as { context?: { id?: unknown } } | null
    const quotedWamid = typeof raw?.context?.id === 'string' ? raw.context.id : null

    // A row the webhook marked as the reply to a list question goes to that
    // question's reply path: the answer as written, or what the company's
    // reply reader makes of it (applyListQuestionText). A reply that quotes
    // a receipt's message is about that receipt and goes on below.
    const listQuestion = parseListQuestionReplyMarker(row.error_message)
    if (listQuestion && !(await quotesReceipt(supabase, quotedWamid))) {
      await applyListQuestionText(supabase, {
        link,
        conversation,
        question: listQuestion,
        text,
        to,
        replyBase,
        announceEnded: row.attempts === 0,
      })
      await markStatus(supabase, row.id, 'done')
      return { kind: 'answer', conversationId: conversation.id }
    }

    // Words cannot answer the re-send question (it needs a sharper file), but
    // they ARE about that receipt. Keep them there and leave the question
    // open, instead of letting the late-answer probe bind them to some other
    // receipt's question and confirm it as that receipt's note.
    const resendPending = getContext(conversation).pending_question
    if (
      conversation.state === 'awaiting_resend' &&
      resendPending?.type === 'resend' &&
      resendPending.inbox_item_id
    ) {
      await appendUserNote(supabase, resendPending.inbox_item_id, text)
      await sendText(supabase, {
        to,
        body: copy.m9NoteSaved(),
        template: TEMPLATE.m9NoteSaved,
        ...replyBase,
        inboxItemId: resendPending.inbox_item_id,
      })
      await markStatus(supabase, row.id, 'done', { inboxItemId: resendPending.inbox_item_id })
      return { kind: 'answer', conversationId: conversation.id }
    }

    const target = await resolveAnswerTarget(supabase, conversation, quotedWamid)
    if (!target) {
      // The question disappeared between webhook routing and processing
      // (TTL sweep or a concurrent answer): plain fallback. NOT on a
      // re-claim though: a worker that died after applying the answer and
      // sending its confirm leaves the row 'processing', and the retry would
      // then follow that confirm with "I did not understand".
      if (row.attempts === 0) {
        await sendText(supabase, { to, body: copy.m16Fallback(), template: TEMPLATE.m16Fallback, ...replyBase })
      }
      await markStatus(supabase, row.id, 'done')
      return { kind: 'answer', conversationId: conversation.id }
    }

    if (target.followUp) {
      // The user quoted a receipt whose question is already settled: this is
      // an addition ('glömde: Bo Ek var också med'), so it is appended to
      // that receipt instead of overwriting its confirmed answer.
      await appendUserNote(supabase, target.inboxItemId, text)
      await sendText(supabase, {
        to,
        body: copy.m10ContextConfirm(),
        template: TEMPLATE.m10ContextConfirm,
        ...replyBase,
        inboxItemId: target.inboxItemId,
      })
      await markStatus(supabase, row.id, 'done', { inboxItemId: target.inboxItemId })
      return { kind: 'answer', conversationId: conversation.id }
    }

    const nowIso = new Date().toISOString()
    let confirmBody: string
    let confirmTemplate: TemplateId
    /** Set when the answer named participants but no purpose: the question
     *  stays open for exactly one targeted follow-up. */
    let keepOpenForPurpose = false

    if (target.type === 'representation' && text.toLowerCase() === 'nej') {
      // Exact 'nej' short-circuits WITHOUT an LLM call.
      await updateItemContext(supabase, target.inboxItemId, (itemContext) => ({
        ...itemContext,
        representation: {
          participants: [],
          purpose: null,
          event_date: null,
          raw_answer: text,
          answered_at: nowIso,
          denied: true,
        },
        pending_question: itemContext.pending_question
          ? { ...itemContext.pending_question, status: 'answered' }
          : undefined,
      }))
      confirmBody = copy.m8RepDenied()
      confirmTemplate = TEMPLATE.m8RepDenied
    } else {
      // Rate-limit gate, then the LLM call. Any failure (gate, API,
      // parse, validation) degrades to storing the raw text: never a retry
      // loop, never a user-visible error.
      let interpretation: Awaited<ReturnType<typeof interpretChatAnswer>> = { ok: false }
      // A company link counts against the member who made it.
      const quotaUserId = link.user_id ?? link.created_by
      const rate = quotaUserId ? await checkAgentRateLimit(supabase, quotaUserId) : { ok: false }
      if (rate.ok) {
        // The names are often under the photo already, and the reply only
        // points at it. A follow-up is read alone: the first answer, caption
        // included, is on the item.
        const before =
          target.type === 'representation' ? await loadItemContext(supabase, target.inboxItemId) : null
        const caption = before?.representation ? null : before?.caption?.trim()
        interpretation = await interpretChatAnswer({
          text,
          questionType: target.type,
          ...(caption ? { caption } : {}),
        })
        // Two quick replies are read side by side. When the other one is on the
        // item by now, this one is a follow-up, and names from the caption must
        // not replace the ones it gave.
        if (caption && (await loadItemContext(supabase, target.inboxItemId)).representation) {
          interpretation = await interpretChatAnswer({ text, questionType: target.type })
        }
      }

      if (target.type === 'representation') {
        if (interpretation.ok && interpretation.data.is_denial) {
          await updateItemContext(supabase, target.inboxItemId, (itemContext) => ({
            ...itemContext,
            representation: {
              participants: [],
              purpose: null,
              event_date: null,
              raw_answer: text,
              answered_at: nowIso,
              denied: true,
            },
            pending_question: itemContext.pending_question
              ? { ...itemContext.pending_question, status: 'answered' }
              : undefined,
          }))
          confirmBody = copy.m8RepDenied()
          confirmTemplate = TEMPLATE.m8RepDenied
        } else if (
          interpretation.ok &&
          ((interpretation.data.participants?.length ?? 0) > 0 || interpretation.data.purpose)
        ) {
          const data = interpretation.data
          let noted: { participants: { name: string; company: string | null }[]; purpose: string | null } = {
            participants: [],
            purpose: null,
          }
          await updateItemContext(supabase, target.inboxItemId, (itemContext) => {
            // Skatteverket wants participants AND purpose; an answer with
            // only the names used to be accepted silently, leaving the
            // deduction undocumented. Ask once more for the missing half,
            // and only once: if a previous answer already wrote a
            // representation block, take whatever we have and stop.
            const isFirstAnswer = itemContext.representation == null
            keepOpenForPurpose =
              isFirstAnswer && (data.participants?.length ?? 0) > 0 && !data.purpose
            // A follow-up must not erase what was captured earlier: asked for
            // the purpose alone, people answer with the purpose alone.
            noted = {
              participants: data.participants?.length
                ? data.participants
                : (itemContext.representation?.participants ?? []),
              purpose: data.purpose ?? itemContext.representation?.purpose ?? null,
            }
            return {
              ...itemContext,
              representation: {
                ...noted,
                event_date: data.event_date ?? itemContext.representation?.event_date ?? null,
                raw_answer: itemContext.representation
                  ? `${itemContext.representation.raw_answer}\n${text}`
                  : text,
                answered_at: nowIso,
              },
              ...(data.note ? { user_note: data.note } : {}),
              pending_question: itemContext.pending_question
                ? {
                    ...itemContext.pending_question,
                    status: keepOpenForPurpose ? 'open' : 'answered',
                  }
                : undefined,
            }
          })
          if (keepOpenForPurpose) {
            confirmBody = copy.m8RepNeedPurpose({
              participants: renderParticipants(noted.participants),
            })
            confirmTemplate = TEMPLATE.m8RepNeedPurpose
          } else {
            confirmBody = copy.m8RepConfirmed({
              participants: renderParticipants(noted.participants),
              purpose: noted.purpose,
            })
            confirmTemplate = TEMPLATE.m8RepConfirmed
          }
        } else {
          await updateItemContext(supabase, target.inboxItemId, (itemContext) => ({
            ...itemContext,
            user_note: text,
            // A follow-up nobody could read erases nothing noted before it.
            representation: {
              participants: itemContext.representation?.participants ?? [],
              purpose: itemContext.representation?.purpose ?? null,
              event_date: itemContext.representation?.event_date ?? null,
              raw_answer: itemContext.representation
                ? `${itemContext.representation.raw_answer}\n${text}`
                : text,
              answered_at: nowIso,
            },
            pending_question: itemContext.pending_question
              ? { ...itemContext.pending_question, status: 'answered' }
              : undefined,
          }))
          confirmBody = copy.m8RepPartial()
          confirmTemplate = TEMPLATE.m8RepPartial
        }
      } else {
        const note =
          interpretation.ok && interpretation.data.note ? interpretation.data.note : text
        await updateItemContext(supabase, target.inboxItemId, (itemContext) => ({
          ...itemContext,
          user_note: note,
          // The note is an LLM paraphrase; keep what the human actually
          // wrote (and when) next to it, the way the representation branch
          // does. Without this the only copy of the raw wording is
          // whatsapp_messages.body_text, which the retention cron purges.
          context_answer: { raw_answer: text, answered_at: nowIso },
          pending_question: itemContext.pending_question
            ? { ...itemContext.pending_question, status: 'answered' }
            : undefined,
        }))
        confirmBody = copy.m10ContextConfirm()
        confirmTemplate = TEMPLATE.m10ContextConfirm
      }
    }

    // Conversation bookkeeping: settle the question, then surface the next
    // queued one (if any and the budget allows). Guarded: the LLM call above
    // takes seconds, and a burst finalize or a second answer fragment may
    // have written the row in between (a blind write resurrected the
    // question or dropped the queue).
    let nextState = conversation.state
    await updateConversation(supabase, conversation, (current, currentContext) => {
      const patchContext: ConversationContext = {
        ...currentContext,
        recent_questions: markRecentQuestion(currentContext, target.inboxItemId, 'answered'),
      }
      nextState = current.state
      if (
        !target.late &&
        !keepOpenForPurpose &&
        currentContext.pending_question?.inbox_item_id === target.inboxItemId
      ) {
        delete patchContext.pending_question
        nextState = 'idle'
      }
      // keepOpenForPurpose: leave the pending question and the awaiting
      // state in place so the next free-text reply routes back to this same
      // receipt instead of drawing the M16 fallback.
      return { state: nextState, context: patchContext }
    })

    await appendQuestionHistory(supabase, {
      inboxItemId: target.inboxItemId,
      eventType: 'ChannelQuestionAnswered',
      questionType: target.type,
      correlationId: row.correlation_id,
    })

    await sendText(supabase, {
      to,
      body: confirmBody,
      template: confirmTemplate,
      ...replyBase,
      inboxItemId: target.inboxItemId,
    })

    if (nextState === 'idle') {
      await askNextQueuedQuestion(supabase, conversation.id, to, replyBase)
    }

    await markStatus(supabase, row.id, 'done', { inboxItemId: target.inboxItemId })
    // The receipt questions are done when none was asked next: an open
    // question from the company's question list comes last.
    if (nextState === 'idle') await offerListQuestionWhenDone(supabase, conversation.id)
    return { kind: 'answer', conversationId: conversation.id }
  } catch (err) {
    // Thrown only until the answer is saved on its item, so the sweep's run
    // of the row reads it afresh and never applies it twice.
    if (err instanceof UnansweredError) {
      log.warn('WhatsApp answer handed back to the sweep', { messageId: row.id, error: err.message })
      await releaseForSweep(supabase, row.id)
      return { kind: 'none' }
    }
    // No M18 here: that copy is about files. The rest of this catch is a
    // programming-error net, not a retry hook: every other dependency on the
    // answer path degrades instead of throwing (interpretChatAnswer returns
    // {ok:false}, sends never throw), and 'error' is terminal for the sweep,
    // which claims only 'received'/'processing'.
    log.error('WhatsApp answer processing failed', err, { messageId: row.id })
    try {
      await markStatus(supabase, row.id, 'error', {
        errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      })
    } catch (innerErr) {
      log.error('Failed to record WhatsApp answer error', innerErr, { messageId: row.id })
    }
    return { kind: 'none' }
  }
}

/** Ask the next queued question, if any survives the daily budget. */
async function askNextQueuedQuestion(
  supabase: SupabaseClient,
  conversationId: string,
  to: string,
  replyBase: {
    senderPhoneHash: string | null
    phoneLinkId: string | null
    conversationId: string | null
    correlationId: string | null
  },
): Promise<void> {
  // The answer before it is settled: a conversation that cannot be read keeps its queue for the next one.
  const conversation = await loadConversation(supabase, conversationId).catch((err: unknown) => {
    log.warn('next queued question not asked', { conversationId, error: err instanceof Error ? err.message : String(err) })
    return null
  })
  if (!conversation || conversation.state !== 'idle') return
  const context = getContext(conversation)
  const originalQueue: QueuedQuestion[] = context.question_queue ?? []
  const queue: QueuedQuestion[] = [...originalQueue]
  if (queue.length === 0) return

  const now = new Date()
  const nowIso = now.toISOString()
  const askedToday = questionsAskedToday(context, now)
  const windowOpen = serviceWindowOpen(conversation, now)

  let next: QueuedQuestion | null = null
  const moved: QueuedQuestion[] = []
  while (queue.length > 0) {
    const candidate = queue.shift()!
    if (!windowOpen || askedToday >= MAX_QUESTIONS_PER_DAY) {
      moved.push(candidate)
      continue
    }
    next = candidate
    break
  }
  for (const item of moved) {
    await noteItemContext(supabase, item.inbox_item_id, (itemContext) => ({
      ...itemContext,
      pending_question: { type: item.type, asked_at: nowIso, status: 'moved_to_app' },
    }))
  }
  if (!next) {
    await updateConversation(supabase, conversation, (_current, currentContext) => ({
      context: { ...currentContext, question_queue: [] },
    }))
    return
  }

  // Claim the pop BEFORE composing and sending. The idle check plus shift
  // above is a plain read-modify-write, so two answer workers landing
  // together both popped the same question and asked it twice. This guarded
  // write elects one of them and settles the whole question state in one go.
  const claimed = await updateConversation(supabase, conversation, (current, currentContext) => {
    if (current.state !== 'idle') return null
    if (
      JSON.stringify(currentContext.question_queue ?? []) !== JSON.stringify(originalQueue)
    ) {
      return null
    }
    return {
      state: STATE_FOR_QUESTION[next!.type],
      context: {
        ...currentContext,
        question_queue: queue,
        pending_question: {
          type: next!.type,
          inbox_item_id: next!.inbox_item_id,
          asked_at: nowIso,
        },
        recent_questions: appendRecentQuestion(
          currentContext,
          { type: next!.type, inbox_item_id: next!.inbox_item_id, asked_at: nowIso, status: 'open' },
          now,
        ),
        budget: bumpBudget(currentContext, 1, now),
      },
      last_outbound_at: nowIso,
    }
  })
  if (!claimed) return

  // read-error-ignored: it only names the shop in the question
  const { data: itemData } = await supabase
    .from('invoice_inbox_items')
    .select('id, extracted_data')
    .eq('id', next.inbox_item_id)
    .maybeSingle()
  const extracted =
    ((itemData as { extracted_data?: Record<string, unknown> | null } | null)?.extracted_data as
      | InvoiceExtractionResult
      | null
      | undefined) ?? null
  const merchant = extracted?.supplier?.name ?? null

  const copy = botCopy('sv')
  let body: string
  let template: TemplateId
  if (next.type === 'representation') {
    body = copy.m7Representation({
      ref: merchant ? `Kvittot från *${merchant}* ser ut som representation.` : null,
    })
    template = TEMPLATE.m7Representation
  } else if (next.type === 'resend') {
    body = copy.m9Resend({})
    template = TEMPLATE.m9Resend
  } else {
    body = copy.m10Context({})
    template = TEMPLATE.m10Context
  }

  await noteItemContext(supabase, next.inbox_item_id, (itemContext) => ({
    ...itemContext,
    pending_question: { type: next!.type, asked_at: nowIso, status: 'open' },
    ...(next!.type === 'resend'
      ? { quality: { ...itemContext.quality, resend_requested_at: nowIso } }
      : {}),
  }))
  await appendQuestionHistory(supabase, {
    inboxItemId: next.inbox_item_id,
    eventType: 'ChannelQuestionAsked',
    questionType: next.type,
  })

  await sendText(supabase, {
    to,
    body,
    template,
    ...replyBase,
    inboxItemId: next.inbox_item_id,
  })
}

// ── Kick: the after() entry point ────────────────────────────

/**
 * Schedule processing of freshly persisted message rows after the webhook
 * response is sent, then finalize the burst ack for every touched
 * conversation. Exact dispatch-kick idiom: never awaited by the caller,
 * never throws, falls back to a microtask outside a request scope (tests).
 */
export function kickInboundProcessing(messageIds: string[], opts: KickOptions = {}): void {
  if (messageIds.length === 0) return

  const run = async (): Promise<void> => {
    try {
      const supabase = createServiceClientNoCookies()
      const conversationIds = new Set<string>()
      for (const id of messageIds) {
        const outcome = await processInboundMessage(supabase, id, opts)
        if (outcome.kind === 'media_processed' && outcome.conversationId) {
          conversationIds.add(outcome.conversationId)
        }
      }
      for (const conversationId of conversationIds) {
        const conversation = await loadConversation(supabase, conversationId)
        if (!conversation?.pending_ack) continue
        const waitMs = conversation.debounce_until
          ? Math.max(0, new Date(conversation.debounce_until).getTime() - Date.now())
          : 0
        // Sleep to this invocation's own deadline, then attempt the claim.
        // If a newer message pushed debounce_until forward meanwhile, the
        // claim fails here and the newer invocation's later claim wins.
        await sleepFn(Math.min(waitMs, MAX_DEBOUNCE_WAIT_MS))
        await finalizeBurst(supabase, conversationId)
      }
    } catch (err) {
      // The sweep cron re-claims 'received' rows: a failed kick is a
      // latency regression, never a lost message.
      log.warn('deferred WhatsApp processing failed; sweep will retry', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  try {
    after(() => run())
  } catch {
    queueMicrotask(() => void run())
  }
}
