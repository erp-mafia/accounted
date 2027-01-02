/**
 * Sending a customer invoice over Peppol, and the reads around it: can this
 * invoice go (readiness), and what happened to the deliveries so far.
 *
 * One implementation behind the dashboard routes
 * (POST /api/invoices/[id]/peppol/send, GET /api/invoices/[id]/peppol/deliveries)
 * and the operations invoices.send-peppol, invoices.peppol-readiness and
 * invoices.peppol-deliveries (lib/operations/peppol.ts), so every door applies
 * the same gates in the same order:
 *
 *   1. an access point is configured (PEPPOL_TRANSPORT_PROVIDER + adapter);
 *   2. never the demo company (a transmission is billed per document);
 *   3. the operators granted the company Peppol access and the sending cap
 *      is not used up (peppol_access);
 *   4. the invoice is a plain invoice in draft, sent or overdue: no credit
 *      note, self-billed invoice, quote, proforma or delivery note;
 *   5. a draft can be issued afterwards: its chosen payee account is usable
 *      and a payment account for the currency exists;
 *   6. the BIS Billing 3 document builds (EN 16931 + Peppol + Sweden CIUS
 *      preflight in peppol-bis-billing.ts).
 *
 * The network is touched on commit only: the recipient lookup (SMP) and the
 * submission. A dry run (the MCP staging preview too) runs gates 1 to 6 as
 * reads and writes nothing: no payee snapshot, no invoice number, no staged
 * delivery row, no lifecycle event. A numberless draft is validated with a
 * placeholder number, since the real one is allocated on commit.
 *
 * A draft is numbered before the document is built (the number is in the
 * XML) and issued (status sent + its verifikat, fail closed) before the
 * network gets the document, through the same markInvoiceSentAndBook every
 * other issue path runs: a refused verifikat submits nothing and leaves the
 * draft. The mark-sent tail (PDF archived as underlag, delivery recorded,
 * invoice.sent) follows once the network accepted it.
 *
 * A send after a failed delivery is a resend: the same document stages a new
 * delivery (one live delivery per document, 20260930100000) and replaces the
 * failed submission at the access point (replacesSubmissionId). The buyer's
 * business rejection is final: credit the invoice and issue a new one.
 */
import { dbError } from '@/lib/errors/db-error'
import { issueBooksDocument } from '@/lib/bookkeeping/booking-mode'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { ensureInvoiceNumber, invoiceNumberingFailure } from '@/lib/invoices/ensure-invoice-number'
import { invoiceLacksCustomer } from '@/lib/invoices/invoice-customer'
import {
  finishIssuedInvoice,
  issueStandingRefusal,
  markInvoiceSentAndBook,
  restoreUnbookedDraft,
  type MarkSentAndBookResult,
} from '@/lib/invoices/issue-and-book-invoice'
import { noFiscalYearMessages } from '@/lib/invoices/no-fiscal-year-messages'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { hasRequiredInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { snapshotInvoicePayee } from '@/lib/invoices/invoice-payee'
import { renewPaymentLinkOfEarlierTry } from '@/lib/extensions/payment-links'
import {
  PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
  PEPPOL_BIS_BILLING_PROFILE_ID,
} from '@/lib/invoices/peppol-bis-billing'
import {
  checkPeppolSendPermission,
  getPeppolAccessSummary,
  type PeppolAccessSummary,
} from '@/lib/invoices/peppol-access'
import { openNextFiscalYear } from '@/lib/bookkeeping/next-fiscal-year'
import {
  findReplaceableSubmission,
  isFiscalPeriodMissingError,
  listPeppolDeliveriesForInvoice,
  persistVerifiedPeppolEvent,
  sha256Hex,
  stagePeppolDelivery,
  stagePeppolDeliveryAsActor,
  type PeppolDeliverySummary,
} from '@/lib/invoices/peppol-delivery'
import {
  fetchPeppolRecordRows,
  generatePeppolDocument,
  peppolIssueDetails,
  PEPPOL_CUSTOMER_MISSING_MESSAGE_EN,
  PEPPOL_CUSTOMER_MISSING_MESSAGE_SV,
  type GeneratedPeppolInvoice,
  type PeppolInvoiceRecord,
} from '@/lib/invoices/peppol-document'
import {
  getPeppolTransport,
  getPeppolTransportAvailability,
  isPeppolTransportError,
  PEPPOL_DUPLICATE_INVOICE_NUMBER_CODE,
  type PeppolDeliveryStatus,
  type PeppolParticipant,
  type PeppolRecipientLookup,
  type PeppolTransport,
  type PeppolTransportAvailability,
  type PeppolVerifiedEvent,
} from '@/lib/invoices/peppol-transport'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { listInvoiceAttachments, loadInvoiceEmailAttachments } from '@/lib/invoices/invoice-attachments'
import { peppolAttachmentIssues, type PeppolAttachmentFile } from '@/lib/invoices/peppol-bis-billing'
import { buyerPeppolRecipient, type BuyerPeppolRecipient } from '@/lib/invoices/peppol-recipient-label'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { usageGateRefusal } from '@/lib/usage/gate'
import type { CompanySettings, Invoice } from '@/types'

/** Invoice states that may still be handed to the network. */
const SENDABLE_STATUSES = new Set<Invoice['status']>(['draft', 'sent', 'overdue'])

/**
 * Stands in for the number a numberless draft gets on commit, so the dry run
 * and the readiness check can run the full BIS preflight. Digits only: the
 * OCR reference is derived from it.
 */
const PLACEHOLDER_INVOICE_NUMBER = '1'

export const PEPPOL_SANDBOX_SEND_MESSAGE_SV =
  'Peppol-sändning är inte tillgänglig i demobolaget. Skapa ett riktigt konto för att skicka e-fakturor.'
export const PEPPOL_SANDBOX_SEND_MESSAGE_EN =
  'Peppol sending is not available in the demo company. Create a real account to send e-invoices.'

const PRECONDITION_PREFIX_SV = 'Fakturan kunde inte skickas via Peppol ännu: '
const PRECONDITION_PREFIX_EN = 'The invoice could not be sent via Peppol yet: '

/**
 * The hosted text behind the precondition prefix when the registry knows the
 * code; nothing otherwise, so the registry's generic pointer to the settings
 * stands.
 */
export function peppolPreconditionMessages(code: string | null | undefined): { messageSv?: string; messageEn?: string } {
  const entry = code ? getErrorEntry(code) : undefined
  if (!entry) return {}
  return {
    messageSv: PRECONDITION_PREFIX_SV + entry.message_sv,
    messageEn: PRECONDITION_PREFIX_EN + entry.message_en,
  }
}

/**
 * The English sentence that goes with a send failure's Swedish override, for
 * the dashboard's bilingual envelope (the operation outcome mostly carries
 * Swedish only; the v1 and MCP doors answer the registry's English). A
 * failure that carries both (the issue step's refusal of an invoice date
 * without an open fiscal year) answers its own English.
 */
export function peppolSendFailureMessageEn(
  outcome: Extract<OperationOutcome<unknown>, { ok: false }>,
): string | undefined {
  if (outcome.code === 'PEPPOL_SANDBOX_NOT_ALLOWED') return PEPPOL_SANDBOX_SEND_MESSAGE_EN
  if (outcome.code === 'PEPPOL_SEND_PRECONDITION_FAILED') {
    return peppolPreconditionMessages(outcome.details?.code as string | undefined).messageEn
  }
  if (outcome.code === 'VALIDATION_ERROR') {
    if (outcome.details?.field === 'invoice.customer') return PEPPOL_CUSTOMER_MISSING_MESSAGE_EN
    const issues = outcome.details?.issues as Array<{ message_en?: string }> | undefined
    return issues?.[0]?.message_en
  }
  const notReachable = peppolRecipientNotReachableMessages(outcome.code, outcome.details)
  if (notReachable) return notReachable.messageEn
  if (outcome.messageSv && outcome.messageEn) return outcome.messageEn
  return peppolAfterIssueMessages(outcome.code, outcome.details)?.messageEn
}

/**
 * The Swedish sentence the dashboard answers for a send failure: the
 * recipient Peppol does not know, named from the refusal's details, else
 * the send's own override, else none (the registry's sentence).
 */
export function peppolSendFailureMessageSv(
  outcome: Extract<OperationOutcome<unknown>, { ok: false }>,
): string | undefined {
  return peppolRecipientNotReachableMessages(outcome.code, outcome.details)?.messageSv ?? outcome.messageSv
}

/** Whose number the send looked up: the card's own Peppol id, or 0007 and the organisationsnummer (buyerPeppolRecipient). */
export type PeppolRecipientSource = 'peppol_id' | 'org_number'

export function peppolRecipientSource(recipient: BuyerPeppolRecipient): PeppolRecipientSource {
  return recipient.ownId ? 'peppol_id' : 'org_number'
}

/**
 * What the dashboard answers when Peppol does not know the recipient, or
 * knows it but it takes no invoice, in both languages, from the refusal's
 * details: the participant that was looked up (scheme and identifier, the
 * one buyerPeppolParticipant addressed) and what to check, the Peppol id on
 * the customer card when the card holds one (recipient_source 'peppol_id'),
 * else the organisation number. Null for any other code, or details without
 * them: the registry's sentence stands. Composed at the door rather than
 * carried on the outcome as messageSv, which the v1 envelope would write
 * over details.reason, the machine reason API clients read.
 */
export function peppolRecipientNotReachableMessages(
  code: string,
  details: Record<string, unknown> | undefined,
): { messageSv: string; messageEn: string } | null {
  if (code !== 'PEPPOL_RECIPIENT_NOT_REACHABLE') return null
  const { scheme, identifier, recipient_source: source } = details ?? {}
  if (typeof scheme !== 'string' || typeof identifier !== 'string' || (source !== 'peppol_id' && source !== 'org_number')) return null
  const recipient = `${scheme}:${identifier}`
  return source === 'peppol_id'
    ? {
        messageSv: `Kundens Peppol-id ${recipient} är inte registrerat för att ta emot e-fakturor via Peppol. Kontrollera Peppol-id:t på kundkortet eller skicka fakturan på annat sätt.`,
        messageEn: `The customer's Peppol id ${recipient} is not registered to receive e-invoices via Peppol. Check the Peppol id on the customer card or deliver the invoice another way.`,
      }
    : {
        messageSv: `Kundens organisationsnummer (${recipient}) är inte registrerat för att ta emot e-fakturor via Peppol. Kontrollera organisationsnumret eller skicka fakturan på annat sätt.`,
        messageEn: `The customer's organisation number (${recipient}) is not registered to receive e-invoices via Peppol. Check the organisation number or deliver the invoice another way.`,
      }
}

const REJECTED_AFTER_ISSUE = 'PEPPOL_SUBMISSION_REJECTED_AFTER_ISSUE'
const FAILED_AFTER_ISSUE = 'PEPPOL_SUBMISSION_FAILED_AFTER_ISSUE'

/**
 * What a submission that failed after the invoice was issued answers, in
 * both languages, from the failure's details: the invoice stays issued (and
 * booked, when its verifikat exists), and a refusal carries the access
 * point's own reason. The send answers the Swedish; the dashboard route
 * derives the English from the same details. Without a verifikat and a
 * reason it is the registry's static text, which holds for every case.
 */
export function peppolAfterIssueMessages(
  code: string,
  details: Record<string, unknown> | undefined,
): { messageSv: string; messageEn: string } | null {
  if (code !== REJECTED_AFTER_ISSUE && code !== FAILED_AFTER_ISSUE) return null
  const booked = typeof details?.journal_entry_id === 'string' && details.journal_entry_id !== ''
  const issuedSv = booked ? 'Fakturan är utfärdad och bokförd' : 'Fakturan är utfärdad'
  const issuedEn = booked ? 'The invoice is issued and booked' : 'The invoice is issued'
  if (code === FAILED_AFTER_ISSUE) {
    return {
      messageSv: `${issuedSv}, men kunde inte skickas via Peppol just nu. Försök igen om en stund, eller skicka PDF:en via e-post.`,
      messageEn: `${issuedEn}, but could not be sent via Peppol right now. Try again shortly, or send the PDF by email.`,
    }
  }
  const raw = typeof details?.reason === 'string' ? details.reason : ''
  const reason = raw.replace(/\s+/g, ' ').trim().replace(/[\s.!?:;,]+$/, '')
  const because = reason ? `: ${reason}` : ''
  return {
    messageSv: `${issuedSv}, men Peppol-operatören tog inte emot den${because}. Rätta och skicka igen, eller skicka PDF:en via e-post.`,
    messageEn: `${issuedEn}, but the Peppol access point did not accept it${because}. Correct it and send again, or send the PDF by email.`,
  }
}

/**
 * How a failed submission is classified. A verdict on the document arrives
 * only as the access point's own answer: the direct adapter throws a
 * non-retryable error without a code, the connector wraps the access point's
 * refusal as a non-retryable CONNECTOR_UPSTREAM_ERROR, and an invoice number
 * the access point already holds for the receiver is its non-retryable
 * PEPPOL_DUPLICATE_INVOICE_NUMBER. A verdict ends the delivery (failed); a
 * resend stages a new one. Every other coded answer is about the sender, the
 * key, the route or the service: transient ones (unreachable, rate limited,
 * ledger, upstream unconfigured, HTTP 429/5xx) are a plain failure; permanent
 * ones (sender not registered, not allowed, quota, scope, key, HTTP 4xx,
 * protocol, an answer in an unknown shape) are a precondition. Neither is
 * terminal: the delivery stays resendable.
 */
type SubmitVerdict = 'rejected' | 'precondition' | 'failed'

function classifySubmitFailure(err: unknown): { verdict: SubmitVerdict; code: string | null } {
  if (!isPeppolTransportError(err)) return { verdict: 'failed', code: null }
  if (err.retryable) return { verdict: 'failed', code: err.code }
  const documentVerdict = err.code === null
    || err.code === 'CONNECTOR_UPSTREAM_ERROR'
    || err.code === PEPPOL_DUPLICATE_INVOICE_NUMBER_CODE
  return { verdict: documentVerdict ? 'rejected' : 'precondition', code: err.code }
}

/** Connect's refusal of a resend whose replaced submission has not failed at the access point. */
const RESEND_NOT_FAILED_CODE = 'CONNECTOR_PEPPOL_RESEND_NOT_FAILED'

/** Provider-source lifecycle events written by the send (service role). */
function sendEvent(args: {
  provider: string
  tenantId: string
  idempotencyKey: string
  providerSubmissionId: string | null
  code: string
  status: PeppolDeliveryStatus
  terminal: boolean
  statusDetail: string | null
  occurredAt: string
  payload?: Record<string, unknown>
}): PeppolVerifiedEvent {
  return {
    provider: args.provider,
    providerTenantId: args.tenantId,
    providerSubmissionId: args.providerSubmissionId,
    providerEventId: null,
    idempotencyKey: args.idempotencyKey,
    eventCode: args.code,
    normalizedStatus: args.status,
    isTerminal: args.terminal,
    detail: args.statusDetail,
    occurredAt: args.occurredAt,
    rawPayload: { source: 'invoice.peppol.send', ...(args.payload ?? {}) },
    eventSha256: sha256Hex(
      `${args.provider}|${args.idempotencyKey}|${args.code}|${args.status}|${args.occurredAt}|${args.statusDetail ?? ''}`,
    ),
    verificationMethod: 'accounted_route',
  }
}

async function resolveTransport(): Promise<{ availability: PeppolTransportAvailability; transport: PeppolTransport | null }> {
  const availability = await getPeppolTransportAvailability()
  const transport = availability.available ? await getPeppolTransport(availability.provider) : null
  return { availability, transport }
}

function isRealInvoice(invoice: Pick<Invoice, 'document_type'>): boolean {
  return !invoice.document_type || invoice.document_type === 'invoice'
}

function isSendableInvoice(invoice: PeppolInvoiceRecord): boolean {
  return isRealInvoice(invoice)
    && !isCreditNoteDocument(invoice)
    && !invoice.is_self_billed
    && SENDABLE_STATUSES.has(invoice.status)
}

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/**
 * Options for the door. `service` is a service-role client for the rows no
 * user JWT reaches (peppol_deliveries, the lifecycle event RPC); without it
 * ctx.supabase must be one. A send stages its delivery for ctx.userId through
 * that client (stage_peppol_delivery_as_actor), unless the door says its
 * ctx.supabase is the signed-in user's session (`stageAsSession`, the
 * dashboard send route: stage_peppol_delivery reads auth.uid()). Which client
 * ctx.supabase is was once guessed from whether `service` was passed: the
 * operation, approved under Att göra, runs as the person, so its sends
 * counted peppol_deliveries with the user's JWT and failed (crm#1641).
 */
export interface PeppolDoorOptions {
  service?: SupabaseClient
  stageAsSession?: boolean
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

export interface PeppolSendResult {
  invoice_id: string
  invoice_number: string | null
  invoice_status: Invoice['status']
  delivery: PeppolDeliverySummary
  already_submitted: boolean
  /** The participant the SMP lookup confirmed; null on an idempotent replay. */
  recipient: PeppolParticipant | null
  journal_entry_id: string | null
  /** Null unless a draft was issued after the network accepted it. */
  issuance: { ok: true; partial_failures: unknown[] } | { ok: false; error_code: string } | null
}

/** Whether a delivery of the invoice already reached the access point. */
async function invoiceHandedToPeppol(service: SupabaseClient, companyId: string, invoiceId: string): Promise<boolean> {
  const { data, error } = await service
    .from('peppol_deliveries')
    .select('id')
    .eq('company_id', companyId)
    .eq('invoice_id', invoiceId)
    .not('submitted_at', 'is', null)
    .limit(1)
  if (error) throw new Error(`peppol_deliveries read failed: ${error.message}`)
  return (data ?? []).length > 0
}

export async function sendInvoiceViaPeppol(
  ctx: OperationContext,
  invoiceId: string,
  options: PeppolDoorOptions & {
    dryRun?: boolean
    /**
     * The caller planned to issue a draft (the invoice list's send): an
     * invoice issued meanwhile, elsewhere, is refused as already sent instead
     * of delivered a second time.
     */
    draftOnly?: boolean
  } = {},
): Promise<OperationOutcome<PeppolSendResult>> {
  const { supabase, companyId, log } = ctx
  const dryRun = options.dryRun === true
  const service = options.service ?? supabase

  // Every refusal before a delivery row exists leaves one structured line
  // with the registry code: no amounts, no names. Without it there was
  // no way to tell which gate stopped a delivery (#2484).
  const logRefusal = (code: string, extra: Record<string, unknown> = {}) =>
    log.info('peppol send refused', { invoiceId, code, ...extra })
  const refuse = (code: string, rest: Omit<Failure, 'ok' | 'code'> = {}): Failure => {
    logRefusal(code)
    return { ok: false, code, ...rest }
  }

  const { availability, transport } = await resolveTransport()
  if (!availability.available || !transport) {
    return refuse('PEPPOL_TRANSPORT_UNAVAILABLE', {
      details: { reason: availability.available ? 'provider_adapter_unavailable' : availability.reason },
    })
  }

  if (await isSandboxCompany(supabase, companyId)) {
    return refuse('PEPPOL_SANDBOX_NOT_ALLOWED', { messageSv: PEPPOL_SANDBOX_SEND_MESSAGE_SV })
  }

  // Access is granted per company by the operators and capped in sends:
  // refused before any invoice data is touched.
  const permission = await checkPeppolSendPermission({ service, companyId })
  if (!permission.ok) {
    return refuse(permission.code, {
      details: {
        access_status: permission.summary.status,
        max_sends: permission.summary.max_sends,
        sent_count: permission.summary.sent_count,
      },
    })
  }

  // At the month's included e-invoices, a new send waits until an admin
  // accepts the charge (lib/usage/gate.ts). Sending an invoice the network
  // already has again is no new e-invoice.
  const usageGate = await usageGateRefusal(service, companyId, 'peppol_send')
  if (usageGate && !(await invoiceHandedToPeppol(service, companyId, invoiceId))) {
    logRefusal(usageGate.code)
    return usageGate
  }

  const records = await fetchPeppolRecordRows(supabase, companyId, invoiceId)
  if (!records.ok) return refuse(records.code)
  const { invoice, company } = records

  if (!isSendableInvoice(invoice)) {
    return refuse('PEPPOL_SEND_INVALID_STATUS', {
      details: { status: invoice.status, document_type: invoice.document_type ?? 'invoice' },
    })
  }

  const wasDraft = invoice.status === 'draft'
  if (options.draftOnly && !wasDraft) {
    return refuse('INVOICE_ALREADY_SENT', { details: { currentStatus: invoice.status } })
  }
  // A draft is issued (numbered, marked sent, booked) before the network gets
  // it (submitStagedDocument). Refuse up front what issuance would refuse,
  // before any number is taken.
  if (wasDraft) {
    // No buyer, nothing to send (customer deleted, crm#263), and no number
    // spent on finding that out.
    if (invoiceLacksCustomer(invoice)) return refuse('INVOICE_CUSTOMER_MISSING')
    const payeeSnapshot = await snapshotInvoicePayee(supabase, companyId, invoice, { persist: !dryRun })
    if (!payeeSnapshot.ok) return refuse(payeeSnapshot.code, { details: payeeSnapshot.details })
    invoice.payment_details = payeeSnapshot.payee
    if (!hasRequiredInvoicePaymentAccount(company, invoice)) {
      return refuse('INVOICE_SEND_PAYMENT_ACCOUNT_MISSING', { details: { currency: invoice.currency } })
    }
  }

  // The invoice's files ride inside the e-faktura (crm#1545), read from the
  // archive and checked (PDF only, the Peppol size ceiling) before a number
  // is taken, so a file the message cannot carry stops the send while
  // nothing irreversible has happened.
  const loaded = await loadInvoiceEmailAttachments(supabase, companyId, invoiceId)
  if (!loaded.ok) return refuse(loaded.code)
  const attachments: PeppolAttachmentFile[] = loaded.value
  const attachmentIssues = peppolAttachmentIssues(
    attachments.map((file) => ({ filename: file.filename, contentType: file.contentType, sizeBytes: file.content.byteLength })),
  )
  if (attachmentIssues.length > 0) {
    logRefusal('VALIDATION_ERROR', { issues: attachmentIssues.map((i) => i.code) })
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      messageSv: attachmentIssues[0].messageSv,
      details: { issues: peppolIssueDetails(attachmentIssues) },
    }
  }

  const numberPending = wasDraft && !invoice.invoice_number
  if (numberPending && !dryRun) {
    try {
      invoice.invoice_number = await ensureInvoiceNumber(supabase, companyId, invoice)
    } catch (err) {
      log.error('failed to assign invoice number before Peppol send', err as Error)
      const failure = invoiceNumberingFailure(err, 'INVOICE_CREATE_NUMBER_ASSIGN_FAILED')
      return refuse(failure.code, {
        ...(failure.details ? { details: failure.details } : {}),
        ...(failure.messageSv ? { messageSv: failure.messageSv } : {}),
      })
    }
  }

  const generated = generatePeppolDocument(
    numberPending && dryRun ? { ...invoice, invoice_number: PLACEHOLDER_INVOICE_NUMBER } : invoice,
    company,
    attachments,
  )
  if (!generated.ok) {
    if (generated.reason === 'customer_missing') {
      return refuse('VALIDATION_ERROR', {
        messageSv: PEPPOL_CUSTOMER_MISSING_MESSAGE_SV,
        details: { field: 'invoice.customer' },
      })
    }
    // The BIS issue codes say which preflight rule stopped the send.
    logRefusal('VALIDATION_ERROR', { issues: generated.issues.slice(0, 10).map((i) => i.code) })
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      messageSv: generated.issues[0]?.messageSv,
      details: { issues: peppolIssueDetails(generated.issues) },
    }
  }
  const document = generated

  if (dryRun) {
    // A verifikat already posted for the draft: the issue step refuses it
    // (submitStagedDocument), so the dry run answers the same.
    if (wasDraft) {
      const standing = await issueStandingRefusal(supabase, companyId, invoice, company, false, log)
      if (standing) return refuse(standing.code, standing.details ? { details: standing.details } : {})
    }
    return {
      ok: true,
      dryRun: true,
      preview: {
        invoice: {
          invoice_id: invoice.id,
          invoice_number: invoice.invoice_number ?? '(allocated atomically on commit)',
          status: invoice.status,
          invoice_date: invoice.invoice_date,
          due_date: invoice.due_date ?? null,
          currency: invoice.currency,
          total: invoice.total,
          customer_name: invoice.customer?.name ?? null,
        },
        sender: document.sender,
        recipient: document.recipient,
        transport_provider: transport.provider,
        remaining_sends: permission.remaining,
        will_issue_invoice: wasDraft,
        attachments: attachments.map((file) => ({ file_name: file.filename, file_size_bytes: file.content.byteLength })),
        network_submitted: false,
        // The SMP lookup and the submission are network calls: commit only.
        recipient_lookup: 'on_commit',
      },
    }
  }

  return submitStagedDocument({ ctx, service, stageAsSession: options.stageAsSession === true, transport, invoice, company, document, wasDraft, refuse })
}

async function submitStagedDocument(args: {
  ctx: OperationContext
  service: SupabaseClient
  stageAsSession: boolean
  transport: PeppolTransport
  invoice: PeppolInvoiceRecord
  company: CompanySettings
  document: GeneratedPeppolInvoice
  wasDraft: boolean
  refuse: (code: string, rest?: Omit<Failure, 'ok' | 'code'>) => Failure
}): Promise<OperationOutcome<PeppolSendResult>> {
  const { ctx, service, transport, invoice, company, document, wasDraft, refuse } = args
  const { supabase, companyId, userId, log } = ctx
  const invoiceId = invoice.id
  const provider = transport.provider
  // The transport's own label: the first event writes it on the row for
  // good, and the lifecycle RPC refuses a later event (a poll, a webhook)
  // that carries another one.
  const tenantId = transport.tenantId
  const result = (
    delivery: PeppolDeliverySummary,
    rest: Partial<PeppolSendResult> = {},
  ): PeppolSendResult => ({
    invoice_id: invoiceId,
    invoice_number: invoice.invoice_number ?? null,
    invoice_status: invoice.status,
    delivery,
    already_submitted: false,
    recipient: null,
    journal_entry_id: null,
    issuance: null,
    ...rest,
  })

  try {
    let delivery: PeppolDeliverySummary
    try {
      const stage = () =>
        args.stageAsSession
          ? stagePeppolDelivery({ supabase, companyId, invoiceId, document })
          : stagePeppolDeliveryAsActor({ supabase: service, companyId, invoiceId, actorId: userId, document })
      delivery = await stage().catch(async (err: unknown) => {
        // The invoice of a year not recorded yet opens it, as the issue step does on every other send door.
        // The delivery itself is no verifikat: only a draft this send books at issue meets the lock date.
        const posts = wasDraft && issueBooksDocument(invoice, company)
        if (
          isFiscalPeriodMissingError(err) &&
          (await openNextFiscalYear(supabase, companyId, invoice.invoice_date, 'customer_invoice', { posts }))
        ) {
          return stage()
        }
        throw err
      })
    } catch (err) {
      // No fiscal year covers the invoice date: the date and the way on, as
      // the issue step says it on every other send door.
      if (isFiscalPeriodMissingError(err)) {
        return refuse('PEPPOL_FISCAL_PERIOD_MISSING', {
          details: { invoice_date: invoice.invoice_date },
          ...noFiscalYearMessages(invoice.invoice_date, invoice.status === 'draft'),
        })
      }
      throw err
    }

    // The stage RPC answers the live delivery of this exact document, or a
    // new one after a failed or no_route delivery (those are history). A
    // live delivery is terminal only as the buyer's business response, and
    // that is read before "already submitted": a refused invoice is never
    // sent again (credit it and issue a new one), an accepted one is
    // delivered. A failed or no_route row comes back only from a database
    // without 20260930100000; it is refused as before, never sent over.
    if (delivery.terminal_at && delivery.status !== 'business_accepted') {
      return {
        ok: false,
        code: delivery.status === 'business_rejected' ? 'PEPPOL_BUSINESS_REJECTED' : 'PEPPOL_SUBMISSION_REJECTED',
        details: { status: delivery.status, detail: delivery.status_detail },
      }
    }
    if (delivery.provider_submission_id) {
      // Exact XML already handed to the network: idempotent replay, never a
      // second transmission.
      return { ok: true, data: result(delivery, { already_submitted: true }) }
    }

    // A resend after a failed delivery replaces that submission at the access
    // point, which would otherwise refuse the same invoice number for the
    // same receiver as a duplicate. Read before anything is issued or sent.
    const replacesSubmissionId = await findReplaceableSubmission({
      service,
      companyId,
      invoiceId,
      provider,
      recipient: document.recipient,
    })

    // A refusal at the recipient lookup leaves the delivery staged and live
    // (a resend looks the recipient up again), but the row says why: the
    // refusal code and its reason in status_detail, where support and the
    // invoice page's Peppol status read it. The event keeps the status
    // 'staged' and is dated after the row's status_at, which is what lets a
    // same-status event write the detail. A failed write only logs: the
    // answer to the caller is the same either way.
    const recordLookupRefusal = async (
      refusalCode: string,
      reason: string | null,
      payload: Record<string, unknown>,
    ): Promise<void> => {
      try {
        const stagedAt = Date.parse(delivery.status_at)
        const occurredAt = new Date(Number.isFinite(stagedAt) ? Math.max(Date.now(), stagedAt + 1) : Date.now()).toISOString()
        await persistVerifiedPeppolEvent({
          supabase: service,
          companyId,
          event: sendEvent({
            provider,
            tenantId,
            idempotencyKey: delivery.idempotency_key,
            providerSubmissionId: null,
            code: 'recipient_lookup_refused',
            status: 'staged',
            terminal: false,
            statusDetail: (reason ? `${refusalCode}: ${reason}` : refusalCode).slice(0, 500),
            occurredAt,
            payload: { refusal_code: refusalCode, ...payload },
          }),
        })
      } catch (err) {
        log.error('Peppol lookup refusal could not be recorded on the delivery', err as Error, {
          invoiceId,
          refusalCode,
        })
      }
    }

    // A lookup that cannot be performed is not a lookup that answered "not
    // registered" and never a verdict on the document: the delivery stays
    // staged, nothing terminal is recorded, and the answer is always 502
    // retryable. Anything but a transport error keeps the generic handling.
    let lookup: PeppolRecipientLookup
    try {
      lookup = await transport.lookupRecipient(document.recipient)
    } catch (err) {
      if (!isPeppolTransportError(err)) throw err
      log.error('Peppol recipient lookup failed', err, {
        invoiceId,
        retryable: err.retryable,
        transportCode: err.code,
      })
      // The stable code is what is persisted; the adapter's prose stays in
      // the event's raw payload.
      await recordLookupRefusal('PEPPOL_LOOKUP_FAILED', err.code, {
        code: err.code,
        retryable: err.retryable,
        error: (err.detail ?? err.message).slice(0, 500),
      })
      return { ok: false, code: 'PEPPOL_LOOKUP_FAILED', details: { reason: err.detail, code: err.code } }
    }
    if (!lookup.reachable) {
      await recordLookupRefusal('PEPPOL_RECIPIENT_NOT_REACHABLE', lookup.reasonCode, {
        reason: lookup.reasonCode,
      })
      return {
        ok: false,
        code: 'PEPPOL_RECIPIENT_NOT_REACHABLE',
        details: {
          scheme: document.recipient.scheme,
          identifier: document.recipient.identifier,
          reason: lookup.reasonCode,
          recipient_source: peppolRecipientSource(buyerPeppolRecipient(invoice.customer)),
        },
      }
    }
    const supportsInvoice = lookup.capabilities.length === 0
      || lookup.capabilities.some((c) => c.documentTypeId === PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID)
    if (!supportsInvoice) {
      await recordLookupRefusal('PEPPOL_RECIPIENT_NOT_REACHABLE', 'document_type_not_supported', {
        reason: 'document_type_not_supported',
        capabilities: lookup.capabilities.length,
      })
      return {
        ok: false,
        code: 'PEPPOL_RECIPIENT_NOT_REACHABLE',
        details: {
          scheme: document.recipient.scheme,
          identifier: document.recipient.identifier,
          reason: 'document_type_not_supported',
          recipient_source: peppolRecipientSource(buyerPeppolRecipient(invoice.customer)),
        },
      }
    }

    // Issue a draft BEFORE the network gets it: status sent + the verifikat,
    // fail closed. A refused verifikat (a required dimension, an archived
    // dimension value, a locked period) submits nothing and leaves the draft,
    // so the buyer never holds an invoice the ledger does not have.
    let issued: Extract<MarkSentAndBookResult, { ok: true }> | null = null
    let linkFailures: Awaited<ReturnType<typeof renewPaymentLinkOfEarlierTry>> = []
    if (wasDraft) {
      linkFailures = await renewPaymentLinkOfEarlierTry(supabase, companyId, userId, invoice, log)
      const issue = await markInvoiceSentAndBook({ supabase, companyId, userId, invoice, settings: company, log })
      if (!issue.ok) {
        if (isBookkeepingError(issue.bookingError)) {
          return { ok: false, code: (issue.bookingError as { code: string }).code, error: issue.bookingError }
        }
        // An invoice date without an open fiscal year names the date and
        // what to do (invoiceDatePeriodRefusal).
        return {
          ok: false,
          code: issue.errorCode,
          ...(issue.details ? { details: issue.details } : issue.reason ? { details: { reason: issue.reason } } : {}),
          ...(issue.messageSv ? { messageSv: issue.messageSv, messageEn: issue.messageEn } : {}),
        }
      }
      issued = issue
    }
    // The network did not take the document after the draft was issued.
    // Nothing booked: the draft is put back, and nothing was issued. A posted
    // verifikat is never undone: the invoice stays issued (a Peppol resend of
    // a sent invoice is allowed), finished like mark-sent minus the delivery
    // record. An invoice issued before this send stays as it was. Whatever
    // stays issued is answered with its status and verifikat, and the
    // failure says so (the _AFTER_ISSUE codes).
    const settleIssueAfterFailedSubmit = async (): Promise<{
      invoice_status?: Invoice['status']
      journal_entry_id?: string | null
    }> => {
      if (!issued) return { invoice_status: invoice.status, journal_entry_id: invoice.journal_entry_id ?? null }
      if (!issued.journalEntryId && (await restoreUnbookedDraft(supabase, companyId, invoiceId, log))) {
        return {}
      }
      await finishIssuedInvoice({
        supabase,
        companyId,
        userId,
        invoice,
        settings: company,
        log,
        journalEntryId: issued.journalEntryId,
        recordDelivery: false,
      })
      return { invoice_status: 'sent', journal_entry_id: issued.journalEntryId }
    }

    delivery = await persistVerifiedPeppolEvent({
      supabase: service,
      companyId,
      event: sendEvent({
        provider,
        tenantId,
        idempotencyKey: delivery.idempotency_key,
        providerSubmissionId: null,
        code: 'recipient_lookup',
        status: 'recipient_verified',
        terminal: false,
        statusDetail: `${lookup.participant.scheme}:${lookup.participant.identifier}`,
        occurredAt: lookup.checkedAt,
        payload: { capabilities: lookup.capabilities.length },
      }),
    })

    delivery = await persistVerifiedPeppolEvent({
      supabase: service,
      companyId,
      event: sendEvent({
        provider,
        tenantId,
        idempotencyKey: delivery.idempotency_key,
        providerSubmissionId: null,
        code: 'submit_attempt',
        status: 'submitting',
        terminal: false,
        statusDetail: null,
        occurredAt: new Date().toISOString(),
        ...(replacesSubmissionId ? { payload: { replaces_submission_id: replacesSubmissionId } } : {}),
      }),
    })

    let providerSubmissionId: string
    let acceptedAt: string
    try {
      const receipt = await transport.submit({
        idempotencyKey: delivery.idempotency_key,
        tenantReference: companyId,
        sender: document.sender,
        recipient: document.recipient,
        documentTypeId: PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
        processId: PEPPOL_BIS_BILLING_PROFILE_ID,
        filename: document.filename,
        contentType: 'application/xml',
        document: document.xml,
        documentSha256: delivery.xml_sha256,
        ...(replacesSubmissionId ? { replacesSubmissionId } : {}),
      })
      providerSubmissionId = receipt.providerSubmissionId
      acceptedAt = receipt.acceptedAt
    } catch (err) {
      const { verdict, code: transportCode } = classifySubmitFailure(err)
      // Only the access point's own verdict (a refusal, a duplicate invoice
      // number) is terminal; a precondition or a transient failure leaves
      // the delivery resendable.
      const retryable = verdict !== 'rejected'
      // The provider's own explanation (validation rule, duplicate notice) is
      // what the user can act on: it is the delivery's status_detail, which
      // the invoice page shows as the reason. The adapter's error message
      // stays in the event's raw payload and never reaches the response.
      const providerReason = isPeppolTransportError(err) && err.detail ? err.detail.slice(0, 500) : null
      const adapterMessage = (err instanceof Error ? err.message : 'unknown transport error').slice(0, 500)
      log.error('Peppol submission failed', err as Error, {
        invoiceId,
        retryable,
        verdict,
        transportCode,
      })
      await persistVerifiedPeppolEvent({
        supabase: service,
        companyId,
        event: sendEvent({
          provider,
          tenantId,
          idempotencyKey: delivery.idempotency_key,
          providerSubmissionId: null,
          code: retryable ? 'submit_failed' : 'submit_rejected',
          status: retryable ? 'retryable_failure' : 'failed',
          terminal: !retryable,
          statusDetail: providerReason,
          occurredAt: new Date().toISOString(),
          payload: { error: adapterMessage, code: transportCode },
        }),
      })
      const issueState = await settleIssueAfterFailedSubmit()
      const details = { reason: providerReason, code: transportCode, ...issueState }
      // The connector refused a resend because the access point has not
      // reported the replaced delivery as failed: its own code, so no client
      // is told to check its Peppol settings.
      if (transportCode === RESEND_NOT_FAILED_CODE) {
        return { ok: false, code: RESEND_NOT_FAILED_CODE, details }
      }
      if (verdict === 'precondition' && transportCode !== null) {
        return {
          ok: false,
          code: 'PEPPOL_SEND_PRECONDITION_FAILED',
          ...(peppolPreconditionMessages(transportCode).messageSv
            ? { messageSv: peppolPreconditionMessages(transportCode).messageSv }
            : {}),
          details,
        }
      }
      if (transportCode === PEPPOL_DUPLICATE_INVOICE_NUMBER_CODE) {
        return { ok: false, code: 'PEPPOL_DUPLICATE_INVOICE_NUMBER', details }
      }
      // The old codes say the invoice was not sent, which holds only when
      // the draft was put back; an invoice that stays issued is told so.
      const stillIssued = issueState.invoice_status !== undefined
      const code = verdict === 'failed'
        ? (stillIssued ? FAILED_AFTER_ISSUE : 'PEPPOL_SUBMISSION_FAILED')
        : (stillIssued ? REJECTED_AFTER_ISSUE : 'PEPPOL_SUBMISSION_REJECTED')
      const afterIssue = peppolAfterIssueMessages(code, details)
      return {
        ok: false,
        code,
        ...(afterIssue ? { messageSv: afterIssue.messageSv } : {}),
        details,
      }
    }

    delivery = await persistVerifiedPeppolEvent({
      supabase: service,
      companyId,
      event: sendEvent({
        provider,
        tenantId,
        idempotencyKey: delivery.idempotency_key,
        providerSubmissionId,
        code: 'submit_accepted',
        status: 'submission_accepted',
        terminal: false,
        statusDetail: null,
        occurredAt: acceptedAt,
        payload: { provider_submission_id: providerSubmissionId },
      }),
    })

    // The network has the document. The draft was issued before it left;
    // finish it with the mark-sent tail (PDF archived as underlag, delivery
    // recorded, invoice.sent).
    const partialFailures = issued
      ? [
          ...linkFailures,
          ...issued.partialFailures,
          ...(await finishIssuedInvoice({
            supabase,
            companyId,
            userId,
            invoice,
            settings: company,
            log,
            journalEntryId: issued.journalEntryId,
            recordDelivery: true,
          })),
        ]
      : []

    return {
      ok: true,
      created: true,
      data: result(delivery, {
        invoice_status: issued ? 'sent' : invoice.status,
        recipient: { scheme: lookup.participant.scheme, identifier: lookup.participant.identifier },
        journal_entry_id: issued?.journalEntryId ?? null,
        issuance: issued ? { ok: true, partial_failures: partialFailures } : null,
      }),
    }
  } catch (err) {
    return { ok: false, code: 'INTERNAL_ERROR', error: err }
  }
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

export interface PeppolReadinessBlocker {
  code: string
  field: string | null
  message_sv: string
  message_en: string
}

export interface PeppolReadiness {
  invoice_id: string
  invoice_number: string | null
  invoice_status: Invoice['status']
  ready: boolean
  will_issue_invoice: boolean
  sender: PeppolParticipant | null
  recipient: PeppolParticipant | null
  transport: { available: boolean; provider: string | null; reason: string | null }
  access: Pick<PeppolAccessSummary, 'status' | 'send_enabled' | 'max_sends' | 'sent_count' | 'remaining_sends'>
  blockers: PeppolReadinessBlocker[]
}

function blocker(
  code: string,
  overrides: { field?: string | null; messageSv?: string; messageEn?: string } = {},
): PeppolReadinessBlocker {
  const entry = getErrorEntry(code)
  return {
    code,
    field: overrides.field ?? null,
    message_sv: overrides.messageSv ?? entry?.message_sv ?? code,
    message_en: overrides.messageEn ?? entry?.message_en ?? code,
  }
}

/**
 * Can this invoice go over Peppol, to which participant, and what is in the
 * way. Every gate the send applies is evaluated and every failing one listed
 * (the send stops at the first). Reads only; the recipient's registration in
 * the Peppol network is NOT looked up here (that is a network call the send
 * makes on commit), so `ready` means "nothing on our side stops it".
 */
export async function getInvoicePeppolReadiness(
  ctx: OperationContext,
  invoiceId: string,
  options: PeppolDoorOptions = {},
): Promise<OperationOutcome<PeppolReadiness>> {
  const { supabase, companyId } = ctx
  const service = options.service ?? supabase

  const records = await fetchPeppolRecordRows(supabase, companyId, invoiceId)
  if (!records.ok) return { ok: false, code: records.code }
  const { invoice, company } = records
  const blockers: PeppolReadinessBlocker[] = []

  const { availability } = await resolveTransport()
  if (!availability.available) {
    blockers.push(blocker('PEPPOL_TRANSPORT_UNAVAILABLE', { field: availability.reason }))
  }
  if (await isSandboxCompany(supabase, companyId)) {
    blockers.push(blocker('PEPPOL_SANDBOX_NOT_ALLOWED', {
      messageSv: PEPPOL_SANDBOX_SEND_MESSAGE_SV,
      messageEn: PEPPOL_SANDBOX_SEND_MESSAGE_EN,
    }))
  }
  const access = await getPeppolAccessSummary({ supabase: service, service, companyId })
  if (!access.send_enabled) blockers.push(blocker('PEPPOL_ACCESS_REQUIRED'))
  else if (access.remaining_sends === 0) blockers.push(blocker('PEPPOL_SEND_LIMIT_REACHED'))

  const sendable = isSendableInvoice(invoice)
  if (!sendable) blockers.push(blocker('PEPPOL_SEND_INVALID_STATUS', { field: 'invoice.status' }))

  const wasDraft = invoice.status === 'draft'
  if (sendable && wasDraft) {
    const payeeSnapshot = await snapshotInvoicePayee(supabase, companyId, invoice, { persist: false })
    if (!payeeSnapshot.ok) {
      blockers.push(blocker(payeeSnapshot.code, { field: 'invoice.payment_cash_account_id' }))
    } else {
      invoice.payment_details = payeeSnapshot.payee
      if (!hasRequiredInvoicePaymentAccount(company, invoice)) {
        blockers.push(blocker('INVOICE_SEND_PAYMENT_ACCOUNT_MISSING', { field: 'company.payment_accounts' }))
      }
    }
    // A verifikat already posted for the draft, which the issue step refuses.
    const standing = await issueStandingRefusal(supabase, companyId, invoice, company, false, ctx.log)
    if (standing) blockers.push(blocker(standing.code))
  }

  // The files the e-faktura would carry (crm#1545), checked on the stored
  // metadata; the send checks the bytes it reads.
  const attachmentRows = await listInvoiceAttachments(supabase, companyId, invoiceId)
  for (const issue of peppolAttachmentIssues(attachmentRows.map((row) => ({
    filename: row.file_name,
    contentType: row.mime_type,
    sizeBytes: row.file_size_bytes ?? 0,
  })))) {
    blockers.push({ code: issue.code, field: issue.field, message_sv: issue.messageSv, message_en: issue.messageEn })
  }

  let sender: PeppolParticipant | null = null
  let recipient: PeppolParticipant | null = null
  const generated = generatePeppolDocument(
    wasDraft && !invoice.invoice_number ? { ...invoice, invoice_number: PLACEHOLDER_INVOICE_NUMBER } : invoice,
    company,
  )
  if (generated.ok) {
    sender = generated.sender
    recipient = generated.recipient
  } else if (generated.reason === 'customer_missing') {
    blockers.push(blocker('VALIDATION_ERROR', {
      field: 'invoice.customer',
      messageSv: PEPPOL_CUSTOMER_MISSING_MESSAGE_SV,
      messageEn: PEPPOL_CUSTOMER_MISSING_MESSAGE_EN,
    }))
  } else {
    for (const issue of generated.issues) {
      blockers.push({ code: issue.code, field: issue.field, message_sv: issue.messageSv, message_en: issue.messageEn })
    }
  }

  return {
    ok: true,
    data: {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number ?? null,
      invoice_status: invoice.status,
      ready: blockers.length === 0,
      will_issue_invoice: wasDraft,
      sender,
      recipient,
      transport: {
        available: availability.available,
        provider: availability.available ? availability.provider : null,
        reason: availability.available ? null : availability.reason,
      },
      access: {
        status: access.status,
        send_enabled: access.send_enabled,
        max_sends: access.max_sends,
        sent_count: access.sent_count,
        remaining_sends: access.remaining_sends,
      },
      blockers,
    },
  }
}

// ---------------------------------------------------------------------------
// Deliveries
// ---------------------------------------------------------------------------

export interface PeppolDeliveriesResult {
  deliveries: PeppolDeliverySummary[]
  transport: PeppolTransportAvailability
  access: PeppolAccessSummary
}

/** An invoice's Peppol deliveries (newest first) with the transport and access state. */
export async function listInvoicePeppolDeliveries(
  ctx: OperationContext,
  invoiceId: string,
  options: PeppolDoorOptions = {},
): Promise<OperationOutcome<PeppolDeliveriesResult>> {
  const { supabase, companyId } = ctx
  const service = options.service ?? supabase

  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select('id')
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (invoiceError && invoiceError.code !== '22P02') throw dbError(invoiceError, 'Failed to read the invoice for its Peppol deliveries')
  if (!invoice) return { ok: false, code: 'INVOICE_NOT_FOUND' }

  try {
    const deliveries = await listPeppolDeliveriesForInvoice({ service, companyId, invoiceId })
    const access = await getPeppolAccessSummary({ supabase, service, companyId })
    return { ok: true, data: { deliveries, transport: await getPeppolTransportAvailability(), access } }
  } catch (err) {
    return { ok: false, code: 'INTERNAL_ERROR', error: err }
  }
}
