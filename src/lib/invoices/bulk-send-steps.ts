import type { DigitalMailboxProviderId } from '@/lib/digital-mailboxes/types'
import { peppolIssuancePartial } from '@/lib/invoices/editor/send-sequence'

/**
 * The invoice list's send ("Bokför och skicka (N)"), as the browser runs it.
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
  /** Not a draft of a faktura (a credit note, a quote, a proforma, a följesedel). */
  | 'not_sendable'
  /** No way the invoice can go: no email address, and no other way the card or the order names is open. */
  | 'no_way'

export type BulkSendStep =
  /** A draft: numbered, issued and sent this way, as the invoice editor's send. */
  | { id: string; action: 'issue'; way: BulkSendWay }
  | { id: string; action: 'skip'; reason: BulkSendSkipReason; way: BulkSendWay | null }

export type BulkSendSendingStep = Exclude<BulkSendStep, { action: 'skip' }>

/** The most ids one plan read takes: the id slice of every `.in()` read (lib/supabase/read-in-slices.ts). */
export { ID_READ_CHUNK as BULK_SEND_PLAN_MAX_IDS } from '@/lib/supabase/read-in-slices'

export interface BulkSendRequest {
  url: string
  body: Record<string, unknown>
}

/**
 * The route a step goes through: the one the invoice editor's send uses for
 * that way. No booking's review is shown in the list, so a draft is sent with
 * review_shown false: a booking a booking review rule matches is refused, not
 * stamped as reviewed.
 */
export function bulkSendRequest(step: BulkSendSendingStep): BulkSendRequest {
  const base = `/api/invoices/${step.id}`
  if (step.way === 'email') return { url: `${base}/send`, body: { review_shown: false } }
  if (step.way === 'peppol') return { url: `${base}/peppol/send`, body: { review_shown: false } }
  return { url: `${base}/digital-mailbox/send`, body: { provider: step.way, review_shown: false } }
}

/** The steps that send, drafts by invoice date (so their numbers follow the dates), ties by id. */
export function orderBulkSendSteps(
  steps: readonly BulkSendStep[],
  invoiceDateOf: (id: string) => string,
): BulkSendSendingStep[] {
  return steps
    .filter((step): step is BulkSendSendingStep => step.action !== 'skip')
    .sort((a, b) => invoiceDateOf(a.id).localeCompare(invoiceDateOf(b.id)) || a.id.localeCompare(b.id))
}

/** What came of one step's send. */
export type BulkSendOutcome =
  | { state: 'sent'; followUpFailed: boolean }
  | { state: 'failed'; status: number; body: unknown }

/**
 * Reads a route's answer. A send that answers `partial` reached the customer
 * but a step after it failed (periodisering, the PDF link, the payment
 * link; the e-faktura says it inside its issuance): it is sent, never sent
 * again, and named as the single send warns.
 */
export function bulkSendOutcome(ok: boolean, status: number, body: unknown): BulkSendOutcome {
  if (!ok) return { state: 'failed', status, body }
  const json = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  return { state: 'sent', followUpFailed: json?.partial === true || peppolIssuancePartial(json) }
}

/** The error code of a refused send, as the canonical envelope carries it. */
export function bulkSendErrorCode(body: unknown): string | null {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code
  return typeof code === 'string' ? code : null
}
