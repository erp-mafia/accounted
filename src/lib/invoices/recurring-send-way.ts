/**
 * The way a recurring schedule's automatic send delivers its invoice, and the
 * send that way when it is not e-post.
 *
 * The way is the one the invoice list's send would take for the same draft
 * (planBulkSend over loadBulkSendCompanyFacts): the customer's own way
 * (Skickas som) when the invoice can use it, then the company's saved send
 * order, then e-post. Before this, the automatic send always went by e-post,
 * so a customer whose card says Kivra or e-faktura got every recurring
 * invoice by mail while the same invoice sent by hand went to Kivra.
 *
 * E-post stays the floor. When the chosen way refuses before the invoice is
 * issued and before anything reaches the provider (the customer has no
 * mailbox there, is not on Peppol, the company's sending there is off or its
 * included sends are used up), the run sends by e-post exactly as it did
 * before, and the schedule says why. Once the way has issued the invoice, or
 * may have handed it on, there is no e-post as well: the customer could get
 * it twice, so the schedule asks the person to check the invoice instead.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { loadBulkSendCompanyFacts } from '@/lib/invoices/bulk-send-facts'
import { planBulkSend } from '@/lib/invoices/bulk-send-plan'
import type { BulkSendWay } from '@/lib/invoices/bulk-send-steps'
import { sendInvoiceToDigitalMailbox } from '@/lib/invoices/digital-mailbox-send'
import { sendInvoiceViaPeppol } from '@/lib/invoices/peppol-send-service'
import type { Logger } from '@/lib/logger'
import type { Customer, Invoice } from '@/types'

/** A way other than e-post: the run sends this way first. */
export type RecurringOtherWay = Exclude<BulkSendWay, 'email'>

/**
 * Refusals of the e-faktura send that come before the invoice is issued and
 * before the network has the document, and that are about the way itself:
 * no access point, no access or no sends left, the month's included sends
 * used up, a document the e-faktura rules refuse, a recipient the network
 * does not know or could not be looked up. Anything else (a refused
 * verifikat, a submission that failed or may have landed) is no reason to
 * send by e-post as well.
 */
const PEPPOL_REFUSALS_BEFORE_ISSUE = new Set([
  'PEPPOL_TRANSPORT_UNAVAILABLE',
  'PEPPOL_SANDBOX_NOT_ALLOWED',
  'PEPPOL_ACCESS_REQUIRED',
  'PEPPOL_SEND_LIMIT_REACHED',
  'USAGE_SUBSCRIPTION_STARTING',
  'USAGE_SUBSCRIPTION_REQUIRED',
  'USAGE_LIMIT_REACHED',
  'VALIDATION_ERROR',
  'PEPPOL_LOOKUP_FAILED',
  'PEPPOL_RECIPIENT_NOT_REACHABLE',
])

/**
 * The same for Kivra and Billo: the checks the mailbox send makes before it
 * issues anything (digital-mailbox-send.ts mailboxSendPreflight), the
 * provider's answer that the recipient has no mailbox among them. The
 * document leaves only after the issue.
 */
const MAILBOX_REFUSALS_BEFORE_ISSUE = new Set([
  'DIGITAL_MAILBOX_NOT_CONFIGURED',
  'DIGITAL_MAILBOX_SANDBOX',
  'DIGITAL_MAILBOX_SENDING_NOT_ACTIVE',
  'USAGE_SUBSCRIPTION_STARTING',
  'USAGE_SUBSCRIPTION_REQUIRED',
  'USAGE_LIMIT_REACHED',
  'DIGITAL_MAILBOX_INVOICE_NOT_SENDABLE',
  'DIGITAL_MAILBOX_CURRENCY_UNSUPPORTED',
  'DIGITAL_MAILBOX_RECIPIENT_UNIDENTIFIED',
  'DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE',
  'DIGITAL_MAILBOX_PROVIDER_FAILED',
])

const WAY_LABEL_SV: Record<RecurringOtherWay, string> = {
  peppol: 'som e-faktura',
  kivra: 'till Kivra',
  billo: 'till Billo',
}

const MAILBOX_NAME: Record<Exclude<RecurringOtherWay, 'peppol'>, string> = {
  kivra: 'Kivra',
  billo: 'Billo',
}

export type RecurringWayAttempt =
  /** The way has the invoice. `warning`: a step after the send that did not finish. */
  | { kind: 'sent'; warning?: string }
  /** The way took the invoice (issued it, or may have handed it on) without a confirmed delivery: no e-post as well. */
  | { kind: 'failed'; warning: string }
  /** The way refused before anything was issued or delivered: e-post goes, and `reason` says why it was not this way. */
  | { kind: 'refused'; reason: string }

type Refusal = { code: string; messageSv?: string }
type Failure = Refusal & { details?: Record<string, unknown>; error?: unknown; bookingError?: unknown }

/** Why the invoice did not go this way, as the schedule says it. */
function refusalReason(way: RecurringOtherWay, refusal: Refusal): string {
  if (refusal.code === 'PEPPOL_RECIPIENT_NOT_REACHABLE') return 'Kunden tar inte emot e-fakturor via Peppol.'
  if (refusal.code === 'DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE' && way !== 'peppol') {
    return `Kunden har ingen brevlåda hos ${MAILBOX_NAME[way]}.`
  }
  return [`Fakturan kunde inte skickas ${WAY_LABEL_SV[way]}.`, refusal.messageSv].filter(Boolean).join(' ')
}

/** A way that took the invoice without a confirmed delivery. */
export function wayFailedWarning(way: RecurringOtherWay, messageSv?: string): string {
  return [
    `Auto-utskick ${WAY_LABEL_SV[way]} blev inte bekräftat.`,
    messageSv,
    'Kontrollera fakturan och skicka den manuellt om den inte har gått iväg.',
  ]
    .filter(Boolean)
    .join(' ')
}

/**
 * The issue step's refusals of an invoice date no open fiscal year covers, and
 * of a draft a verifikat already books (markInvoiceSentAndBook): a refused
 * verifikat as well, with its own sentence. Their details.reason is a machine
 * reason, never the sentence.
 */
const BOOKING_REFUSALS = new Set(['INVOICE_BOOK_NO_FISCAL_PERIOD', 'PERIOD_LOCKED', 'VOUCHER_POSTED_NOT_LINKED'])

/**
 * Why the verifikat was refused, when that is what stopped the send: '' when
 * it was without a reason, null when the send stopped for something else.
 * Both sends book before the document leaves (markInvoiceSentAndBook), so a
 * refused verifikat means nothing went out and the invoice is a draft.
 */
function bookingRefusalReason(failure: Failure): string | null {
  const bookingError = failure.bookingError ?? failure.error
  if (bookingError === undefined && BOOKING_REFUSALS.has(failure.code)) {
    return failure.messageSv ?? getErrorEntry(failure.code)?.message_sv ?? ''
  }
  const refused = failure.code === 'INVOICE_MARK_SENT_BOOK_FAILED' || (bookingError !== undefined && isBookkeepingError(bookingError))
  if (!refused) return null
  const reason = failure.details?.reason
  if (typeof reason === 'string' && reason) return reason
  return bookingError !== undefined ? getErrorMessage(bookingError) : ''
}

/** A way's send that stopped after it took the invoice, as the schedule says it. */
function failedWarning(way: RecurringOtherWay, failure: Failure): string {
  const booking = bookingRefusalReason(failure)
  if (booking === null) {
    // Issued, not sent, and maybe not booked, or still a draft that was
    // changed meanwhile: its own sentence says what to do.
    const own =
      failure.code === 'INVOICE_MARK_SENT_BOOKING_UNREAD' || failure.code === 'INVOICE_CHANGED_DURING_ISSUE'
        ? getErrorEntry(failure.code)?.message_sv
        : undefined
    return wayFailedWarning(way, failure.messageSv ?? own)
  }
  // The e-post send's sentence for the same stop (sendInvoiceFromSchedule).
  return [
    'Auto-utskick stoppades: fakturan kunde inte bokföras och har inte skickats till kunden.',
    booking,
    'Fakturan ligger kvar som utkast: åtgärda orsaken (i schemat om den kommer därifrån) och skicka fakturan manuellt.',
  ]
    .filter(Boolean)
    .join(' ')
}

/**
 * The way the run sends this draft, as the invoice list's send would send it.
 * E-post when the facts cannot be read: the send as it was before.
 */
export async function recurringSendWay(args: {
  supabase: SupabaseClient
  service: SupabaseClient
  companyId: string
  invoice: Invoice & { customer: Customer }
  log: Logger
}): Promise<BulkSendWay> {
  const { supabase, service, companyId, invoice, log } = args
  try {
    // A schedule acts for the company, not for a person's role: the
    // invoicing role reaches no schedule (lib/auth/invoicer-role.ts).
    const company = await loadBulkSendCompanyFacts({ supabase, service, companyId, role: null, log })
    const [step] = planBulkSend([invoice.id], [invoice], company)
    return step?.action === 'issue' ? step.way : 'email'
  } catch (err) {
    log.warn('recurring send: the way could not be read; sending by e-post', {
      invoiceId: invoice.id,
      reason: err instanceof Error ? err.message : String(err),
    })
    return 'email'
  }
}

/**
 * Send the run's draft its way when that is e-faktura, Kivra or Billo,
 * through the send the invoice page uses for it: the invoice is numbered,
 * issued and booked on the way, and the run reads it back afterwards.
 */
export async function sendRecurringInvoiceByWay(
  ctx: { supabase: SupabaseClient; service: SupabaseClient; companyId: string; userId: string; log: Logger },
  invoiceId: string,
  way: RecurringOtherWay,
): Promise<RecurringWayAttempt> {
  if (way === 'peppol') {
    const outcome = await sendInvoiceViaPeppol(
      { supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, log: ctx.log },
      invoiceId,
      // The run's own draft: issued anywhere else meanwhile, it is not sent again.
      { service: ctx.service, draftOnly: true },
    )
    if (outcome.ok) {
      const issuance = 'data' in outcome ? outcome.data.issuance : null
      const followUps = issuance?.ok
        ? issuance.partial_failures
            .map((failure) => (failure as { reason?: unknown }).reason)
            .filter((reason): reason is string => typeof reason === 'string' && reason.length > 0)
        : []
      return followUps.length > 0 ? { kind: 'sent', warning: `Fakturan skickades, men: ${followUps.join(' ')}` } : { kind: 'sent' }
    }
    ctx.log.warn('recurring e-faktura send refused', { invoiceId, code: outcome.code })
    if (PEPPOL_REFUSALS_BEFORE_ISSUE.has(outcome.code)) return { kind: 'refused', reason: refusalReason(way, outcome) }
    return { kind: 'failed', warning: failedWarning(way, outcome) }
  }

  const outcome = await sendInvoiceToDigitalMailbox(
    { supabase: ctx.supabase, service: ctx.service, companyId: ctx.companyId, userId: ctx.userId, log: ctx.log },
    invoiceId,
    way,
    { draftOnly: true },
  )
  if (outcome.ok) return { kind: 'sent' }
  ctx.log.warn('recurring mailbox send refused', { invoiceId, provider: way, code: outcome.code })
  if (MAILBOX_REFUSALS_BEFORE_ISSUE.has(outcome.code)) return { kind: 'refused', reason: refusalReason(way, outcome) }
  return { kind: 'failed', warning: failedWarning(way, outcome) }
}
