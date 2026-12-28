import type { DigitalMailboxProviderId } from '@/lib/digital-mailboxes/types'
import { peppolIssuancePartial } from '@/lib/invoices/editor/send-sequence'
import { isUnconfirmedSend } from '@/lib/invoices/unconfirmed-send'

/**
 * The invoice list's send ("Bokför och skicka (N)", "Skicka (N)"), as the browser runs it.
 * GET /api/invoices/send-plan answers one step per ticked invoice
 * (lib/invoices/bulk-send-plan.ts decides it); the dialog then sends the
 * steps one at a time, each through the route the invoice's own send uses,
 * so every refusal and record of a single send applies. Client-safe: types,
 * the request per step, the order and the reading of an answer.
 */

/** A way an invoice goes out: the ways of the customer card's Skickas som. */
export type BulkSendWay = 'email' | 'peppol' | DigitalMailboxProviderId

/** Why the send leaves a ticked invoice out. */
export type BulkSendSkipReason =
  /** Not in the active company. */
  | 'not_found'
  /** Neither a draft nor an unpaid faktura (paid, credited, a credit note, a självfaktura, a quote, a proforma, a följesedel). */
  | 'not_sendable'
  /** No way the invoice can go: no email address, and no other way the card or the order names is open. */
  | 'no_way'
  /** An issued invoice Accounted already delivered (by email, e-faktura or a mailbox). */
  | 'already_sent'
  /** An issued invoice whose email got no clear answer from the mail provider: the customer may have it. */
  | 'maybe_sent'
  /**
   * An issued invoice whose way is e-post but whose copy the copy send
   * refuses (invoiceCopyEmail): Accounted emailed no file of it, and a fresh
   * render may not stand in for one.
   */
  | 'no_copy'

export type BulkSendStep =
  /** A draft: numbered, issued and sent this way, as the invoice editor's send. */
  | { id: string; action: 'issue'; way: BulkSendWay }
  /**
   * An unpaid invoice that was only marked sent: sent this way as it stands,
   * by email as a copy (the invoice page's "Mejla fakturan" and "Skicka
   * igen", POST /resend), nothing issued or booked again. `firstEmail`: its
   * only email failed before it left, so this one is no copy.
   */
  | { id: string; action: 'deliver'; way: BulkSendWay; firstEmail?: true }
  | {
      id: string
      action: 'skip'
      reason: BulkSendSkipReason
      /** already_sent and maybe_sent: the way it went; else null. */
      way: BulkSendWay | null
      /** already_sent by email: the day the latest email went out. */
      lastSentOn?: string | null
      /** already_sent by email and its way is still e-post: the person may send a copy again. */
      resendable?: boolean
    }

export type BulkSendSendingStep = Exclude<BulkSendStep, { action: 'skip' }>

/** The most ids one plan read takes: the id slice of every `.in()` read (lib/supabase/read-in-slices.ts). */
export { ID_READ_CHUNK as BULK_SEND_PLAN_MAX_IDS } from '@/lib/supabase/read-in-slices'

export interface BulkSendRequest {
  url: string
  body: Record<string, unknown>
}

/**
 * The route a step goes through: the one the invoice editor's send uses for
 * that way, and for an issued invoice's email the copy the invoice page
 * sends. No booking's review is shown in the list, so a draft is sent with
 * review_shown false: a booking a booking review rule matches is refused, not
 * stamped as reviewed. A draft also goes with draft_only true: the e-faktura
 * and mailbox routes take issued invoices too, and one issued elsewhere while
 * the dialog was open is refused as already sent instead of delivered again
 * (the email send takes drafts only).
 */
export function bulkSendRequest(step: BulkSendSendingStep): BulkSendRequest {
  const base = `/api/invoices/${step.id}`
  if (step.action === 'deliver') {
    if (step.way === 'email') return { url: `${base}/resend`, body: {} }
    if (step.way === 'peppol') return { url: `${base}/peppol/send`, body: {} }
    return { url: `${base}/digital-mailbox/send`, body: { provider: step.way } }
  }
  if (step.way === 'email') return { url: `${base}/send`, body: { review_shown: false } }
  if (step.way === 'peppol') return { url: `${base}/peppol/send`, body: { review_shown: false, draft_only: true } }
  return { url: `${base}/digital-mailbox/send`, body: { provider: step.way, review_shown: false, draft_only: true } }
}

/**
 * The steps with the person's choice to email a copy again to the invoices
 * already emailed: those steps send the copy (the invoice page's "Skicka
 * igen"); without it they stay left out.
 */
export function withResends(steps: readonly BulkSendStep[], resend: boolean): BulkSendStep[] {
  if (!resend) return [...steps]
  return steps.map(
    (step): BulkSendStep => (step.action === 'skip' && step.resendable ? { id: step.id, action: 'deliver', way: 'email' } : step),
  )
}

/** How many already emailed invoices the person may send a copy again. */
export function resendableCount(steps: readonly BulkSendStep[]): number {
  return steps.filter((step) => step.action === 'skip' && step.resendable).length
}

/**
 * The steps that send: drafts first by invoice date (so their numbers follow
 * the dates), then the issued invoices by date, ties by id.
 */
export function orderBulkSendSteps(
  steps: readonly BulkSendStep[],
  invoiceDateOf: (id: string) => string,
): BulkSendSendingStep[] {
  const rank = (step: BulkSendSendingStep) => (step.action === 'issue' ? 0 : 1)
  return steps
    .filter((step): step is BulkSendSendingStep => step.action !== 'skip')
    .sort(
      (a, b) =>
        rank(a) - rank(b) || invoiceDateOf(a.id).localeCompare(invoiceDateOf(b.id)) || a.id.localeCompare(b.id),
    )
}

/** What came of one step's send. */
export type BulkSendOutcome =
  | { state: 'sent'; followUpFailed: boolean }
  /** The mail provider gave no clear answer: the customer may have it already. */
  | { state: 'unclear'; status: number; body: unknown }
  | { state: 'failed'; status: number; body: unknown }

/**
 * Reads a route's answer. A send that answers `partial` reached the customer
 * but a step after it failed (periodisering, the PDF link, the payment
 * link; the e-faktura says it inside its issuance): it is sent, never sent
 * again, and named as the single send warns.
 */
export function bulkSendOutcome(ok: boolean, status: number, body: unknown): BulkSendOutcome {
  if (!ok) return { state: isUnconfirmedSend(body) ? 'unclear' : 'failed', status, body }
  const json = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  return { state: 'sent', followUpFailed: json?.partial === true || peppolIssuancePartial(json) }
}

/** The error code of a refused send, as the canonical envelope carries it. */
export function bulkSendErrorCode(body: unknown): string | null {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code
  return typeof code === 'string' ? code : null
}
