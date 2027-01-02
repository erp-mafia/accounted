/**
 * The company question (M6): asked when a multi-company sender has no live
 * pin and no default, answered with a reply button, a list row, or a typed
 * digit. The answer pins the conversation's company for 8 sliding hours.
 *
 * While the question is open, the receipt rows are PARKED as
 * whatsapp_messages with processing_status='skipped' and
 * error_message='staged_awaiting_company' (no upload happens: a document
 * cannot enter the company-scoped WORM archive before a company exists).
 * The rows themselves are the staged refs; media stays re-downloadable from
 * Meta for as long as Meta chooses to serve the id, so no bytes are stored
 * anywhere else. How long that is cannot be assumed, only asked (#2363).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { UNCONFINED_ROLES } from '@/lib/auth/confined-role'
import { createLogger } from '@/lib/logger'
import type { WhatsAppConversation, WhatsAppPhoneLink } from '@/types'
import {
  sendReplyButtons,
  sendList,
  sendText,
  isMediaGone,
  lookupMedia,
  MAX_REPLY_BUTTONS,
  MAX_LIST_ROWS,
  type SendMessageBase,
  type SendTextResult,
} from './graph-api'
import { botCopy, TEMPLATE } from './messages'
import {
  COMPANY_CHOICE_EXPIRED,
  COMPANY_PIN_TTL_MS,
  NO_COMPANY_OPTIONS,
  STAGED_AWAITING_COMPANY,
  STAGED_MEDIA_MAX_AGE_MS,
  getContext,
  updateConversation,
  type ConversationContext,
} from './conversation'

const log = createLogger('whatsapp-inbox/company-question')

/** Defensive ceiling on the numbered text list (>10 companies). */
const MAX_NUMBERED_OPTIONS = 30

/** M19 (no company to file into) is sent at most once per this window per
 *  conversation: every parked row of a burst walks through the no-options
 *  branch, and five photos must not earn five identical replies. */
const NO_OPTIONS_NOTICE_WINDOW_MS = 10 * 60 * 1000

/** Parked rows probed per drain. A burst is a handful of receipts, so this is
 *  a ceiling on the Graph round trips ONE drain can spend, not a working
 *  limit: what it leaves parked the next drain or the sweep's orphan pass
 *  picks up, oldest first. The single-company drain runs INSIDE a media
 *  worker's step budget (markRead, download, extraction, under a 300s
 *  maxDuration and the sweep's 5 min stuck threshold), and a lookup can take
 *  up to MEDIA_LOOKUP_TIMEOUT_MS, so ten is the most that fits with room to
 *  spare. */
const MAX_PROBED_ROWS = 10

export type CompanyChoiceVia = 'button' | 'list' | 'numbered'

export interface CompanyOption {
  id: string
  name: string
}

type ReplyBase = Omit<SendMessageBase, 'to' | 'template'>

/** All non-archived companies the linked user belongs to, alphabetical
 *  (stable digits). An archived company is not a place receipts can go, and
 *  offering it produced a Meta-rejected payload when it shared its name with
 *  the live one (#1589). Returns null when a query FAILED: a transient DB
 *  error must read as "unknown", never as "no memberships", or the caller
 *  parks receipts behind a question that can never be asked. */
export async function loadCompanyOptions(
  supabase: SupabaseClient,
  userId: string,
): Promise<CompanyOption[] | null> {
  const { data: memberships, error: membershipsError } = await supabase
    .from('company_members')
    .select('company_id')
    .eq('user_id', userId)
    // A confined role's membership (lib/auth/confined-role.ts) takes no receipts.
    .in('role', UNCONFINED_ROLES)
  if (membershipsError) {
    log.warn('company options membership query failed', { error: membershipsError.message })
    return null
  }
  const companyIds = [...new Set((memberships ?? []).map((m) => m.company_id as string))]
  if (companyIds.length === 0) return []

  const { data: companies, error: companiesError } = await supabase
    .from('companies')
    .select('id, name')
    .in('id', companyIds)
    .is('archived_at', null)
  if (companiesError) {
    log.warn('company options company query failed', { error: companiesError.message })
    return null
  }
  const options = ((companies ?? []) as { id: string; name: string | null }[]).map((c) => ({
    id: c.id,
    name: c.name ?? 'Företag',
  }))
  options.sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  return options.slice(0, MAX_NUMBERED_OPTIONS)
}

/** How an ask attempt ended.
 *  - asked: this caller sent the question; rows stay staged for the answer.
 *  - not_asked: lost the guarded transition or the send failed; the episode
 *    is owned elsewhere (or re-triggers on the next receipt). Rows stay staged.
 *  - no_options: fewer than 2 companies genuinely exist, so no question can
 *    help; the staged rows were re-marked no_company_options and M19 told the
 *    sender to fix the linking in the app. Terminal by design.
 *  - transient_error: the options could not be LOADED (DB error): the caller
 *    must release its row back to 'received' so the sweep retries it. */
export type AskCompanyQuestionOutcome = 'asked' | 'not_asked' | 'no_options' | 'transient_error'

/**
 * Ask the company question ONCE per open episode. The guarded state
 * transition (WHERE state <> 'awaiting_company') makes concurrent workers of
 * one burst produce exactly one M6; losers stage silently.
 *
 * The state is committed BEFORE the send (a fast tap must find it) but rolled
 * back when the send fails: sends are best-effort and never throw, so without
 * the rollback an expired token or a Graph 5xx left the conversation parked on
 * a question the user never received, with the guard suppressing every later
 * ask and the 48h TTL eventually discarding the staged receipts.
 *
 * Send ladder: reply buttons (<=3) or a list (<=10), then the numbered text
 * variant when Meta rejects the interactive payload synchronously (#1589:
 * HTTP 400 "Duplicate button title" and similar payload-shape errors are
 * final for that payload, but plain text still delivers), and only when the
 * text send ALSO fails is the question rolled back. The fallback reuses the
 * M6 template id, so the audit/throttle keys are unchanged, and the answer
 * path is mode-agnostic: a typed digit is accepted whenever company_options
 * are open and is recorded as via='numbered'.
 */
export async function askCompanyQuestion(
  supabase: SupabaseClient,
  args: {
    conversation: WhatsAppConversation
    link: WhatsAppPhoneLink
    to: string
    replyBase: ReplyBase
    /** How many receipts wait on the answer (question body wording). */
    stagedCount: number
  },
): Promise<AskCompanyQuestionOutcome> {
  // A company link has no person and so no companies to choose between: it
  // gets the no-company answer below, never another company's name.
  const options = args.link.user_id ? await loadCompanyOptions(supabase, args.link.user_id) : []
  if (options === null) return 'transient_error'
  if (options.length < 2) {
    // Genuinely degenerate (a real empty/1-length result, not a query error):
    // the sender has nothing to choose between, so no question can help and
    // nothing will change until they act in the app. The old behavior parked
    // the rows silently forever; instead mark them with a terminal, greppable
    // marker and say so in the chat.
    log.warn('company question requested with fewer than 2 options', {
      conversationId: args.conversation.id,
    })
    await supabase
      .from('whatsapp_messages')
      .update({ error_message: NO_COMPANY_OPTIONS })
      .eq('conversation_id', args.conversation.id)
      .eq('processing_status', 'skipped')
      .eq('error_message', STAGED_AWAITING_COMPANY)
    // A company link's customer has no login: the app is no help to them.
    const noCompanyTemplate = args.link.user_id ? TEMPLATE.m19NoCompany : TEMPLATE.m19NoCompanyLink
    // One M19 per burst window (same idiom as the M17 rate-limit notice).
    const since = new Date(Date.now() - NO_OPTIONS_NOTICE_WINDOW_MS).toISOString()
    // read-error-ignored: told twice is better than never told
    const { data: noticeSent } = await supabase
      .from('whatsapp_messages')
      .select('id')
      .eq('direction', 'outbound')
      .eq('conversation_id', args.conversation.id)
      .eq('raw_payload->>template', noCompanyTemplate)
      .gte('created_at', since)
      .limit(1)
      .maybeSingle()
    if (!noticeSent) {
      await sendText(supabase, {
        to: args.to,
        body: args.link.user_id ? botCopy('sv').m19NoCompany() : botCopy('sv').m19NoCompanyLink(),
        template: noCompanyTemplate,
        ...args.replyBase,
      })
    }
    return 'no_options'
  }

  const now = new Date()
  const askedAt = now.toISOString()
  const previousState = args.conversation.state
  const context = getContext(args.conversation)
  const nextContext: ConversationContext = {
    ...context,
    company_options: options,
    pending_question: { type: 'company', inbox_item_id: null, asked_at: askedAt },
  }

  const { data: won } = await supabase
    .from('whatsapp_conversations')
    .update({ state: 'awaiting_company', context: nextContext as Record<string, unknown> })
    .eq('id', args.conversation.id)
    .neq('state', 'awaiting_company')
    .select('*')
  if (!Array.isArray(won) || won.length === 0) return 'not_asked'
  // Take updated_at (the revision guard) from the echoed row, but state and
  // context from what we just wrote: that is what a rollback must match.
  const committed: WhatsAppConversation = {
    ...args.conversation,
    ...((won[0] as WhatsAppConversation | undefined) ?? {}),
    state: 'awaiting_company',
    context: nextContext as Record<string, unknown>,
  }

  const copy = botCopy('sv')
  const body = copy.m6CompanyQuestion({ count: args.stagedCount })
  const numberedBody = copy.m6CompanyQuestionNumbered({
    count: args.stagedCount,
    options: options.map((o) => o.name),
  })
  const base = { to: args.to, template: TEMPLATE.m6CompanyQuestion, ...args.replyBase }

  const interactive = options.length <= MAX_LIST_ROWS
  let sent: SendTextResult
  if (options.length <= MAX_REPLY_BUTTONS) {
    sent = await sendReplyButtons(supabase, {
      ...base,
      body,
      buttons: options.map((o) => ({ id: o.id, title: o.name })),
    })
  } else if (interactive) {
    sent = await sendList(supabase, {
      ...base,
      body,
      buttonLabel: 'Välj företag',
      rows: options.map((o) => ({ id: o.id, title: o.name })),
    })
  } else {
    sent = await sendText(supabase, { ...base, body: numberedBody })
  }

  if (!sent.ok && interactive && sent.failure === 'http_rejected') {
    // Meta rejected the interactive payload at send time (no wamid was ever
    // issued, so nothing reached the phone): ask the same question as plain
    // numbered text instead of going silent. Same template id, same open
    // question; only the answer mechanism changes (digit instead of tap).
    // ONLY on an HTTP rejection: a transport error (timeout, reset) means
    // Meta may have accepted the interactive message before the failure
    // surfaced, and a text resend would put a second question on the phone
    // (#2062). That case falls through to the rollback below: the next
    // receipt re-asks, and a tap on a question that did arrive is at worst
    // ignored, which beats two open questions.
    log.warn('company question interactive send rejected; falling back to numbered text', {
      conversationId: args.conversation.id,
      errorDetail: sent.errorDetail,
    })
    sent = await sendText(supabase, { ...base, body: numberedBody })
  }

  if (!sent.ok) {
    // Undo the ask so the next receipt re-triggers it. Only our own question
    // is rolled back: a newer one (different asked_at) is left alone.
    await updateConversation(supabase, committed, (current, currentContext) => {
      if (
        current.state !== 'awaiting_company' ||
        currentContext.pending_question?.asked_at !== askedAt
      ) {
        return null
      }
      const rolledBack: ConversationContext = { ...currentContext }
      delete rolledBack.company_options
      delete rolledBack.pending_question
      return { state: previousState === 'awaiting_company' ? 'idle' : previousState, context: rolledBack }
    })
    log.warn('company question send failed; question rolled back', {
      conversationId: args.conversation.id,
      failure: sent.failure,
    })
    return 'not_asked'
  }
  return 'asked'
}

export interface DrainedParkedRows {
  /** Parked rows re-opened for processing (run through the kick). */
  reopenedIds: string[]
  /** Parked rows Meta no longer serves the media for, stamped expired
   *  instead of released. */
  expiredCount: number
  /** One of the writes errored. The rows it should have touched are
   *  still parked; the sweep's orphan pass re-opens them once the company
   *  question is closed, so callers log and carry on rather than undoing
   *  the answer that was already applied. */
  failed: boolean
}

/** What Meta says about one parked row's media right now. 'unknown' is the
 *  answer to every failure that is not about the file (429, 5xx, timeout,
 *  missing config): the row keeps waiting rather than being destroyed by our
 *  own outage. */
type MediaVerdict = 'live' | 'gone' | 'unknown'

async function probeStagedMedia(
  mediaId: string,
  context: { conversationId: string; messageId: string },
): Promise<MediaVerdict> {
  try {
    const lookup = await lookupMedia(mediaId)
    if (lookup.ok) return 'live'
    if (isMediaGone(lookup.status)) {
      log.info('drain: Meta no longer serves this parked receipt', {
        ...context,
        status: lookup.status,
      })
      return 'gone'
    }
    log.warn('drain: media lookup inconclusive; the row stays parked', {
      ...context,
      status: lookup.status,
    })
    return 'unknown'
  } catch (err) {
    log.warn('drain: media lookup errored; the row stays parked', {
      ...context,
      error: err instanceof Error ? err.message : String(err),
    })
    return 'unknown'
  }
}

/**
 * Re-open the receipts parked behind a company question, in the ONE shape
 * every drain shares (the answer path, the single-live-company path, and the
 * sweep's orphan pass).
 *
 * A parked row is released only when Meta says it can still serve the file.
 * The old cutoff decided that from the row's AGE against a 30-day constant,
 * and the constant was wrong: on 2026-09-06 Meta answered 400 for every
 * parked file in one conversation, the youngest 11 days old, so all seven
 * were released into the download path, burned their attempts and produced a
 * failed M18 each (#2363). No constant can be right here, so this asks:
 *
 *  - past STAGED_MEDIA_MAX_AGE_MS: stamped expired without a round trip (the
 *    outer bound is a ceiling on what is worth keeping, not a promise);
 *  - 400/404 on the probe: stamped company_choice_expired, not released, and
 *    counted for the one notice the caller sends;
 *  - 2xx: released exactly as before;
 *  - anything else (429, 5xx, timeout): left parked for the next pass.
 *
 * Every write is guarded on the staged marker, so a second drain finds
 * nothing new to expire and the notice goes out once.
 */
export async function drainParkedRows(
  supabase: SupabaseClient,
  conversationId: string,
): Promise<DrainedParkedRows> {
  const staleCutoff = new Date(Date.now() - STAGED_MEDIA_MAX_AGE_MS).toISOString()
  const { data: expired, error: expireError } = await supabase
    .from('whatsapp_messages')
    .update({ error_message: COMPANY_CHOICE_EXPIRED })
    .eq('conversation_id', conversationId)
    .eq('processing_status', 'skipped')
    .eq('error_message', STAGED_AWAITING_COMPANY)
    .lt('created_at', staleCutoff)
    .select('id')
  if (expireError) {
    log.error('drain: expiry stamp failed; stale rows stay parked for the next drain', expireError, {
      conversationId,
    })
  }

  // Everything inside the outer bound: ask Meta per row, oldest first.
  const { data: candidates, error: candidatesError } = await supabase
    .from('whatsapp_messages')
    .select('id, media_id')
    .eq('conversation_id', conversationId)
    .eq('processing_status', 'skipped')
    .eq('error_message', STAGED_AWAITING_COMPANY)
    .gte('created_at', staleCutoff)
    .order('created_at', { ascending: true })
    .limit(MAX_PROBED_ROWS)
  if (candidatesError) {
    log.error('drain: parked row scan failed; the sweep orphan pass retries it', candidatesError, {
      conversationId,
    })
  }

  const live: string[] = []
  const gone: string[] = []
  for (const row of (candidates ?? []) as { id: string; media_id: string | null }[]) {
    // A parked row with no media id is nothing Meta can withhold (a caption
    // row): releasing it is the old behavior and the right one.
    if (!row.media_id) {
      live.push(row.id)
      continue
    }
    const verdict = await probeStagedMedia(row.media_id, { conversationId, messageId: row.id })
    if (verdict === 'gone') gone.push(row.id)
    else if (verdict === 'live') live.push(row.id)
  }

  let goneStamped = 0
  let goneError: { message: string } | null = null
  if (gone.length > 0) {
    const { data, error } = await supabase
      .from('whatsapp_messages')
      .update({ error_message: COMPANY_CHOICE_EXPIRED })
      .in('id', gone)
      .eq('processing_status', 'skipped')
      .eq('error_message', STAGED_AWAITING_COMPANY)
      .select('id')
    if (error) {
      goneError = error
      log.error('drain: probe expiry stamp failed; rows stay parked for the next drain', error, {
        conversationId,
      })
    }
    goneStamped = Array.isArray(data) ? data.length : 0
  }

  // Independent of the stamps: a failed stamp must not also withhold the rows
  // that ARE recoverable.
  let reopenedIds: string[] = []
  let reopenError: { message: string } | null = null
  if (live.length > 0) {
    const { data, error } = await supabase
      .from('whatsapp_messages')
      .update({ processing_status: 'received', error_message: null })
      .in('id', live)
      .eq('processing_status', 'skipped')
      .eq('error_message', STAGED_AWAITING_COMPANY)
      .select('id')
    if (error) {
      reopenError = error
      log.error('drain: re-open failed; the sweep orphan pass retries it', error, {
        conversationId,
      })
    }
    reopenedIds = ((data ?? []) as { id: string }[]).map((r) => r.id)
  }

  return {
    reopenedIds,
    expiredCount: (Array.isArray(expired) ? expired.length : 0) + goneStamped,
    failed: Boolean(expireError || candidatesError || goneError || reopenError),
  }
}

/**
 * Tell the sender which parked receipts could not be recovered. Sent at the
 * drain, never from the sweep's own passes: the drain runs on an inbound
 * message, so the 24h service window is open; days after the last receipt it
 * is not, and a free-form send would simply fail (131047, the failure mode in
 * #2363). No-op for a count of zero.
 *
 * Best-effort like every other notice in this channel (M17, M18, M19): a
 * failed send is recorded as a failed outbound row by sendText and logged
 * here; there is no durable outbound retry in the extension, and the rows
 * the notice describes are already terminal.
 */
export async function notifyExpiredParkedRows(
  supabase: SupabaseClient,
  args: { to: string; replyBase: ReplyBase; expiredCount: number },
): Promise<void> {
  if (args.expiredCount <= 0) return
  const sent = await sendText(supabase, {
    to: args.to,
    body: botCopy('sv').m20ReceiptsExpired({ count: args.expiredCount }),
    template: TEMPLATE.m20ReceiptsExpired,
    ...args.replyBase,
  })
  if (!sent.ok) {
    log.warn('expired-receipts notice not delivered', {
      conversationId: args.replyBase.conversationId ?? null,
      expiredCount: args.expiredCount,
      failure: sent.failure,
    })
  }
}

export interface AppliedCompanyChoice {
  ok: true
  companyId: string
  companyName: string
  /** Parked message rows re-opened for processing (run through the kick). */
  stagedMessageIds: string[]
}

export interface RejectedCompanyChoice {
  ok: false
  /**
   *  - invalid_option: a typed digit outside the numbered range. Ordinary
   *    user input (a typo), so the caller re-prompts instead of going silent.
   *  - not_member / lookup_failed / already_applied: stale or forged payloads
   *    and races. Silence.
   */
  reason: 'invalid_option' | 'not_member' | 'lookup_failed' | 'already_applied'
}

export type CompanyChoiceResult = AppliedCompanyChoice | RejectedCompanyChoice

/**
 * Apply a company answer (button/list id or typed digit). Validates
 * membership, pins the company for 8h, confirms with M6-confirm, re-opens
 * the parked rows and arms the combined ack.
 *
 * The open question, not the conversation state, is the thing being claimed:
 * company_options are deleted by the winning write, so a double tap delivered
 * into parallel invocations confirms exactly once, and a LATE answer (the 48h
 * TTL reset the state to idle but kept the options) still lands.
 */
export async function applyCompanyChoice(
  supabase: SupabaseClient,
  args: {
    conversation: WhatsAppConversation
    link: WhatsAppPhoneLink
    choice: { companyId: string } | { digit: number }
    via: CompanyChoiceVia
    to: string
    replyBase: ReplyBase
  },
): Promise<CompanyChoiceResult> {
  // A company link is never asked which company, so no choice of one is taken.
  if (!args.link.user_id) return { ok: false, reason: 'already_applied' }
  const context = getContext(args.conversation)
  const options = context.company_options ?? []
  if (options.length === 0) return { ok: false, reason: 'already_applied' }

  let companyId: string | null = null
  if ('companyId' in args.choice) {
    companyId = args.choice.companyId
  } else {
    const option = options[args.choice.digit - 1]
    companyId = option?.id ?? null
    if (!companyId) return { ok: false, reason: 'invalid_option' }
  }
  if (!companyId) return { ok: false, reason: 'invalid_option' }

  // Defense in depth: the chosen company must be one the sender belongs to
  // AND still be live, whatever the payload claimed (a stale tap can name a
  // company archived since the question was asked). A query ERROR is not a
  // missing membership: treating a transient failure as "not a member"
  // silently drops the answer.
  const { data: membership, error: membershipError } = await supabase
    .from('company_members')
    .select('company_id, companies!inner(archived_at)')
    .eq('user_id', args.link.user_id)
    .eq('company_id', companyId)
    // A confined role's membership (lib/auth/confined-role.ts) takes no receipts.
    .in('role', UNCONFINED_ROLES)
    .is('companies.archived_at', null)
    .limit(1)
    .maybeSingle()
  if (membershipError) {
    log.error('company choice membership lookup failed', membershipError, {
      conversationId: args.conversation.id,
    })
    return { ok: false, reason: 'lookup_failed' }
  }
  if (!membership) {
    log.warn('company choice rejected: sender is not a member', {
      conversationId: args.conversation.id,
    })
    return { ok: false, reason: 'not_member' }
  }

  const known = options.find((o) => o.id === companyId)
  let companyName = known?.name ?? null
  if (!companyName) {
    // read-error-ignored: the name only words the reply
    const { data: company } = await supabase
      .from('companies')
      .select('name')
      .eq('id', companyId)
      .maybeSingle()
    companyName = (company as { name?: string } | null)?.name ?? 'Företag'
  }

  const now = new Date()
  // Pin + arm the combined ack: the staged receipts process right after,
  // and the finalize step claims `pending_ack AND debounce_until <= now()`.
  // Guarded: whoever deletes company_options first owns the answer.
  const applied = await updateConversation(supabase, args.conversation, (_current, currentContext) => {
    if ((currentContext.company_options?.length ?? 0) === 0) return null
    const nextContext: ConversationContext = { ...currentContext }
    delete nextContext.company_options
    delete nextContext.pending_question
    nextContext.pin_expires_at = new Date(now.getTime() + COMPANY_PIN_TTL_MS).toISOString()
    nextContext.pin_source = args.via
    return {
      state: 'idle',
      company_id: companyId,
      context: nextContext,
      pending_ack: true,
      debounce_until: now.toISOString(),
    }
  })
  if (!applied) return { ok: false, reason: 'already_applied' }

  await supabase
    .from('whatsapp_phone_links')
    .update({ last_company_id: companyId })
    .eq('id', args.link.id)

  await sendText(supabase, {
    to: args.to,
    body: botCopy('sv').m6CompanyConfirm({ companyName }),
    template: TEMPLATE.m6CompanyConfirm,
    ...args.replyBase,
  })

  const drained = await drainParkedRows(supabase, args.conversation.id)
  if (drained.failed) {
    // The answer is applied (pin set, options claimed) and stays applied:
    // the rows still parked are now orphans (no open question), which the
    // sweep re-opens within minutes and resolves against the fresh pin.
    log.error('company choice applied but the drain failed; sweep will retry', null, {
      conversationId: args.conversation.id,
    })
  }
  await notifyExpiredParkedRows(supabase, {
    to: args.to,
    replyBase: args.replyBase,
    expiredCount: drained.expiredCount,
  })

  return {
    ok: true,
    companyId,
    companyName,
    stagedMessageIds: drained.reopenedIds,
  }
}
