import { captureAnalyticsEvent, isAnalyticsActive, loadedAnalytics } from '@/lib/analytics/client'

export interface SubmitFeedbackInput {
  message: string
  subject?: string
  /** Screenshots or PDFs. A message with files goes by email only: the
   *  conversation API carries text, and the desk turns the mail into a
   *  ticket with the files attached. */
  files?: File[]
  /** Force a separate ticket instead of continuing the SDK's current one.
   *  Without it the SDK appends the message to its current ticket, whatever
   *  its status: a resolved one included, which nobody reads. */
  newTicket?: boolean
}

/**
 * Delivery channels.
 *
 * 'ticket' - PostHog Support conversation, linked to the person and their
 *            session replay. Since 2026-09-14 this is the inbox the operators
 *            answer in, and the reply shows up in the same dialog
 *            (components/ui/support-link.tsx), so it is the delivery for a
 *            plain message.
 * 'email'  - Resend to the support address. The delivery for a message with
 *            attachments, and the fallback when conversations are
 *            unavailable (self-hosted, analytics off) or the call fails.
 *
 * Recapt used to report success on its own channel while the real delivery
 * failed. This does NOT repeat that: `ok` is true only when one of the two
 * channels confirmed the message, and the breadcrumb says which.
 */
export type SupportChannel = 'email' | 'ticket'

export interface SubmitFeedbackResult {
  ok: boolean
  channels: SupportChannel[]
  error?: string
  /** Mail delivery only: the address the answer goes to (the mail's Reply-To,
   *  the signed-in user's own), when the server reported it. */
  replyTo?: string
}

/**
 * JSON when there is nothing to attach, multipart when there is. The JSON path
 * is kept byte-identical rather than always sending multipart: it is the shape
 * every existing message uses, and a plain body is the one that still works if
 * multipart parsing is ever the thing that broke.
 */
function buildEmailRequest({ message, subject, files }: SubmitFeedbackInput): RequestInit {
  if (!files?.length) {
    return {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject, message }),
    }
  }

  const form = new FormData()
  if (subject) form.append('subject', subject)
  form.append('message', message)
  for (const file of files) form.append('files', file, file.name)
  // No Content-Type header: the browser has to set the multipart boundary.
  return { method: 'POST', body: form }
}

/** The Reply-To the server set on the mail. Delivery never depends on this:
 *  an unreadable body still counts as sent, just without the address. */
async function readReplyTo(res: Response): Promise<string | undefined> {
  try {
    const value = (await res.json())?.data?.reply_to
    return typeof value === 'string' && value ? value : undefined
  } catch {
    // The mail already went out (res.ok); only the address is missing, and
    // the dialog then names "your email address" instead.
    return undefined
  }
}

async function submitViaEmail(
  input: SubmitFeedbackInput
): Promise<{ ok: true; replyTo?: string } | { ok: false; error: string }> {
  try {
    const res = await fetch('/api/support/contact', buildEmailRequest(input))
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      return { ok: false, error: data.error || 'Kunde inte skicka meddelandet' }
    }
    const replyTo = await readReplyTo(res)
    return replyTo ? { ok: true, replyTo } : { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Nätverksfel' }
  }
}

/** Outcome of each channel, for the analytics breadcrumb. */
type ChannelOutcome = 'ok' | 'failed' | 'unavailable' | 'timeout'

/** How long the ticket call may run before email takes over. The user is
 *  waiting on this dialog; a hung SDK must not hold it. */
const TICKET_TIMEOUT_MS = 4000

/**
 * Breadcrumb on the user's PostHog timeline so a support message is visible
 * next to the session replay that led to it: the genuinely useful half of what
 * the Recapt channel provided. NOT a delivery channel, and deliberately
 * carries no message body: free text is user content and would be PII in an
 * event property. Email remains the only thing that actually delivers.
 *
 * Both channels are reported, because both fail silently from the user's side.
 * A ticket that never opened is invisible in the UI (email is the guarantee,
 * so the user still sees success) and invisible in PostHog Support (no ticket
 * exists to look at). Without `ticket` here, the only way to answer "did the
 * ticket open?" is to reproduce it with devtools open, which is what happened
 * the first time this shipped.
 *
 * 'unavailable' is kept distinct from 'failed' on purpose: unavailable is the
 * expected steady state when Support is off or analytics is disabled, whereas
 * failed means conversations were live and the call still did not land. Only
 * the second is worth alerting on.
 */
function noteInAnalytics(
  { subject }: SubmitFeedbackInput,
  outcomes: { email: 'ok' | 'failed' | 'skipped'; ticket: ChannelOutcome | 'skipped' }
): void {
  const delivered = outcomes.ticket === 'ok' || outcomes.email === 'ok'
  // Never throws: telemetry must never affect whether the user's message went out.
  captureAnalyticsEvent('support_feedback_submitted', {
    subject: subject ?? null,
    // Kept for continuity: existing insights filter on `delivered`.
    delivered,
    email: outcomes.email,
    ticket: outcomes.ticket,
    // True only when the user's message reached neither channel. This is the
    // one that deserves an alert.
    lost: !delivered,
  })
}

/**
 * Open a PostHog Support ticket alongside the email.
 *
 * Unlike the analytics breadcrumb this DOES carry the message body: a support
 * ticket the user deliberately wrote is the one place their words are the
 * point. That makes tickets a distinct processing purpose from analytics, so
 * it is declared separately in the record of processing activities and on the
 * privacy page.
 *
 * Never throws and never blocks: if conversations are unavailable (support
 * disabled, no analytics, older SDK) the user still gets the email path.
 */
async function submitViaTicket({ message, subject, newTicket }: SubmitFeedbackInput): Promise<ChannelOutcome> {
  if (!isAnalyticsActive()) return 'unavailable'
  try {
    // Not loaded yet reads as unavailable, as a Support still starting up
    // always has: the mail goes out instead.
    const conversations = loadedAnalytics()?.conversations
    if (!conversations?.isAvailable?.()) return 'unavailable'
    // The SDK resolves null (not a rejection) when the ticket could not be
    // created; that must count as failed so email takes over.
    const body = composeTicketBody(message, subject)
    const res = newTicket
      ? await conversations.sendMessage(body, undefined, true)
      : await conversations.sendMessage(body)
    return res ? 'ok' : 'failed'
  } catch {
    // 'failed', so email takes over, as for a null answer above.
    return 'failed'
  }
}

function composeTicketBody(message: string, subject?: string): string {
  return subject ? `[${subject}]\n\n${message}` : message
}

/** Resolve to `fallback` if the promise has not settled in time. Never rejects:
 *  submitViaTicket already swallows its own errors. */
function withTimeout(
  promise: Promise<ChannelOutcome>,
  ms: number,
  fallback: ChannelOutcome
): Promise<ChannelOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms)
    void promise.then((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

export async function submitFeedback(input: SubmitFeedbackInput): Promise<SubmitFeedbackResult> {
  // Attachments only travel by email: the conversation API is text, and the
  // desk turns that mail into the ticket with the files on it. Opening a
  // ticket as well would make the same message show up twice.
  if (input.files?.length) {
    const emailResult = await submitViaEmail(input)
    noteInAnalytics(input, { email: emailResult.ok ? 'ok' : 'failed', ticket: 'skipped' })
    if (emailResult.ok) return emailDelivered(emailResult.replyTo)
    return { ok: false, channels: [], error: emailResult.error }
  }

  // Plain message: the ticket is the delivery, capped so a hung SDK cannot
  // hold the dialog; anything but 'ok' falls through to email, so nothing is
  // lost on installs without PostHog or when the call fails.
  const ticket = await withTimeout(submitViaTicket(input), TICKET_TIMEOUT_MS, 'timeout')
  if (ticket === 'ok') {
    noteInAnalytics(input, { email: 'skipped', ticket })
    return { ok: true, channels: ['ticket'] }
  }

  const emailResult = await submitViaEmail(input)
  noteInAnalytics(input, { email: emailResult.ok ? 'ok' : 'failed', ticket })
  if (emailResult.ok) return emailDelivered(emailResult.replyTo)
  return { ok: false, channels: [], error: emailResult.error }
}

function emailDelivered(replyTo?: string): SubmitFeedbackResult {
  return replyTo ? { ok: true, channels: ['email'], replyTo } : { ok: true, channels: ['email'] }
}
