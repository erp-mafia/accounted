import { finalizeUnnumbered } from '@/lib/invoices/editor/send-sequence'
import { continueInvoiceSeries, type SeriesContinuation } from '@/lib/invoices/next-number-preview'

/**
 * The create half of the invoice page's send of an unnumbered draft
 * (SendInvoiceDialog): one confirm creates the faktura, then the dialog's own
 * request sends it or marks it sent. The create is the editor's step
 * (finalizeUnnumbered: POST /finalize numbers it and emits invoice.created),
 * after the series is continued where the confirm said it would be.
 *
 * Never a second number: a draft that already holds its number (this
 * confirm's earlier press created it, and its send failed) goes straight to
 * the send, and a finalize refused because the number is already there (a
 * double press, another tab) reads the invoice again and sends the number it
 * holds. Never a second verifikat: the send's issue step is a compare-and-set
 * on the draft status, so a second send is refused (INVOICE_ALREADY_SENT).
 */

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** The invoice as read again: its status and number. */
export interface InvoiceNumberRead {
  status: string
  invoice_number: string | null
}

export interface CreateBeforeSendInput {
  invoiceId: string
  /** The number as last known: the invoice row's, or the one this confirm got. Null = not created yet. */
  invoiceNumber: string | null
  /** Set when the confirm said where the series continues. */
  continuation: SeriesContinuation | null
  /** Reads the invoice again; null when it cannot be read. */
  reread: () => Promise<InvoiceNumberRead | null>
}

export type CreateBeforeSendResult =
  /** `created`: this call numbered it (false: it held its number already). */
  | { ok: true; invoiceNumber: string; created: boolean }
  | { ok: false; stage: 'series' | 'finalize'; status: number; error: unknown }

/** The finalize route's answer for a draft that is not an unnumbered faktura any more. */
function refusedAsNumbered(error: unknown): boolean {
  const code = (error as { error?: { code?: unknown } } | null)?.error?.code
  return code === 'INVOICE_FINALIZE_NOT_DRAFT'
}

export async function createBeforeSend(
  input: CreateBeforeSendInput,
  fetchImpl: FetchLike = fetch,
): Promise<CreateBeforeSendResult> {
  if (input.invoiceNumber) return { ok: true, invoiceNumber: input.invoiceNumber, created: false }

  if (input.continuation) {
    const continued = await continueInvoiceSeries(input.continuation, fetchImpl)
    if (!continued.ok) return { ok: false, stage: 'series', status: 0, error: continued.error }
  }

  const finalized = await finalizeUnnumbered(
    { invoiceId: input.invoiceId, invoiceNumber: null, documentType: 'invoice' },
    fetchImpl,
  )
  if (finalized.ok && finalized.invoiceNumber) {
    return { ok: true, invoiceNumber: finalized.invoiceNumber, created: true }
  }
  // Created but the answer named no number, or refused because a number is
  // already there: the invoice as it stands decides, and a numbered draft
  // goes on to its send with the number it holds.
  if (finalized.ok || refusedAsNumbered(finalized.error)) {
    const current = await input.reread().catch(() => null) // Unread is unknown: the refusal below stands.
    if (current?.status === 'draft' && current.invoice_number) {
      return { ok: true, invoiceNumber: current.invoice_number, created: finalized.ok }
    }
  }
  return finalized.ok
    ? { ok: false, stage: 'finalize', status: 200, error: null }
    : { ok: false, stage: 'finalize', status: finalized.status, error: finalized.error }
}

/**
 * The number a press creates from: the one an earlier press of this confirm
 * got (its send failed), else the invoice row's. Known means the press goes
 * straight to the send, so a retry never asks for a number again.
 */
export function numberBeforeCreate(gotHere: string | null, onRow: string | null | undefined): string | null {
  return gotHere ?? onRow ?? null
}

/**
 * Which line the confirm's footer gives a failure: the create's own
 * ("Kunde inte skapa fakturan"), a send after this confirm gave the invoice
 * its number ("Sparad men inte skickad", it can be sent from here), or the
 * plain send's.
 */
export type ConfirmFailure = 'create_failed' | 'saved_not_sent' | 'send_failed'

export function confirmFailure(failedAt: 'create' | 'send', gotHere: string | null): ConfirmFailure {
  if (failedAt === 'create') return 'create_failed'
  return gotHere ? 'saved_not_sent' : 'send_failed'
}
