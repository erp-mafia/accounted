import { NextResponse } from 'next/server'
import { ensureInvoiceNumber, invoiceNumberingFailure } from '@/lib/invoices/ensure-invoice-number'
import { issueAndBookInvoice } from '@/lib/invoices/issue-and-book-invoice'
import { issueCreditNoteDraft } from '@/lib/invoices/credit-invoice'
import { withRouteContext } from '@/lib/api/with-route-context'
import { parseCustomIssuanceLines } from '@/lib/invoices/issuance-custom-lines'
import { hasRequiredInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { paidAtIssueBlockReason } from '@/lib/invoices/paid-at-issue'
import { MarkInvoiceSentPaidAtIssueSchema } from '@/lib/api/schemas'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { INVOICER_PAID_AT_ISSUE_REFUSAL, roleMayIssueInvoicePaid } from '@/lib/auth/invoicer-role'
import type {
  CompanySettings,
  CreditNote,
  Invoice,
} from '@/types'

/**
 * POST /api/invoices/[id]/mark-sent
 *
 * Manually marks a draft invoice as sent (for invoices delivered outside the system).
 * Under faktureringsmetoden (accrual): creates the journal entry (Debit 1510, Credit 30xx/26xx).
 * Under kontantmetoden (cash): no journal entry; booking happens at payment.
 *
 * Body `paid_at_issue: { account_number }` (crm#1281, the kontantfaktura):
 * the invoice is issued already paid, on its fakturadatum, to that account
 * (19xx, 1686 or a webshop store's payment-method account, crm#2324). In
 * either method it books one verifikat, Debit that account, Credit
 * 30xx/26xx, with no 1510 leg, and the invoice ends paid. Refused for
 * anything but a plain faktura (paidAtIssueBlockReason), for any other
 * account (paidAtIssueAccountRefusal) and together with custom issuance
 * lines, by issueAndBookInvoice: v1 mark-sent and the MCP
 * mark_invoice_sent approval issue it through that same function.
 *
 * The non-credit-note core lives in lib/invoices/issue-and-book-invoice.ts,
 * shared with POST /api/invoices/bulk-book; the credit-note issue step in
 * lib/invoices/credit-invoice.ts, shared with the v1 and MCP credit doors.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.mark_sent',
  async (request, { supabase, user, companyId, role, log, requestId }, { params }) => {
  const { id } = await params

  // Optional body. Backwards-compat: callers may POST with no body. Read it
  // here but validate only AFTER the ownership fetch below, so callers never
  // get payload feedback for invoices outside their company.
  let rawBody: unknown
  const bodyText = await request.text()
  if (bodyText) {
    try {
      rawBody = JSON.parse(bodyText)
    } catch {
      // Malformed JSON must not silently fall back to generated lines.
      return NextResponse.json({ error: 'Ogiltig förfrågan' }, { status: 400 })
    }
  }

  // Fetch invoice
  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', id)
    .eq('company_id', companyId)
    .single()

  if (invoiceError || !invoice) {
    return errorResponseFromCode('INVOICE_NOT_FOUND', log, { requestId })
  }

  const isCreditNote = !!invoice.credited_invoice_id

  if (!isCreditNote && invoice.status !== 'draft') {
    return errorResponseFromCode('INVOICE_MARK_SENT_INVALID_STATUS', log, { requestId })
  }
  if (isCreditNote && !['draft', 'sent'].includes(invoice.status)) {
    return errorResponseFromCode('INVOICE_MARK_SENT_INVALID_STATUS', log, { requestId })
  }

  const linesResult = parseCustomIssuanceLines(rawBody, invoice)
  if (!linesResult.ok) {
    if (linesResult.error === 'invoice_changed') {
      return errorResponseFromCode('INVOICE_CHANGED_DURING_ISSUE', log, { requestId })
    }
    if (linesResult.error === 'invalid_body') {
      log.warn('mark-sent validation failed', { invoiceId: id })
      return NextResponse.json(
        { error: 'Ogiltig förfrågan', details: linesResult.details },
        { status: 400 },
      )
    }
    return errorResponseFromCode(
      linesResult.error === 'unbalanced'
        ? 'INVOICE_MARK_SENT_LINES_UNBALANCED'
        : 'INVOICE_MARK_SENT_LINES_INVALID',
      log,
      { requestId, details: linesResult.details },
    )
  }
  const customLines = linesResult.lines

  const paidAtIssueResult = MarkInvoiceSentPaidAtIssueSchema.safeParse(rawBody ?? {})
  if (!paidAtIssueResult.success) {
    log.warn('mark-sent paid_at_issue validation failed', { invoiceId: id })
    return NextResponse.json(
      { error: 'Ogiltig förfrågan', details: paidAtIssueResult.error.flatten() },
      { status: 400 },
    )
  }
  const paidAtIssue = paidAtIssueResult.data.paid_at_issue
  // The invoicing-only role issues an invoice here as it does by sending it
  // (lib/auth/invoicer-role.ts). Issuing it paid also registers the payment
  // on a 19xx account, which the role cannot do anywhere else (mark-paid is
  // outside its routes), so it is refused here too, as on v1 mark-sent.
  if (paidAtIssue && !roleMayIssueInvoicePaid(role)) {
    return errorResponseFromCode('FORBIDDEN', log, {
      requestId,
      messageSv: INVOICER_PAID_AT_ISSUE_REFUSAL.messageSv,
      messageEn: INVOICER_PAID_AT_ISSUE_REFUSAL.messageEn,
      details: { code: INVOICER_PAID_AT_ISSUE_REFUSAL.code },
    })
  }
  // issueAndBookInvoice refuses every document it cannot issue paid, for
  // every door; a kreditfaktura never reaches it, so it is refused here by
  // the same rule.
  if (paidAtIssue && isCreditNote) {
    return errorResponseFromCode('INVOICE_PAID_AT_ISSUE_NOT_ALLOWED', log, {
      requestId,
      details: { reason: paidAtIssueBlockReason(invoice, { customLines }) },
    })
  }

  // Fetch full company settings for PDF rendering and accounting method
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .single()

  if (settingsError || !settings) {
    return errorResponseFromCode('INVOICE_SEND_COMPANY_SETTINGS_MISSING', log, { requestId })
  }

  if (!isCreditNote) {
    const result = await issueAndBookInvoice({
      supabase,
      companyId,
      userId: user.id,
      invoice: invoice as Invoice,
      settings: settings as CompanySettings,
      log,
      customLines,
      paidAtIssue: paidAtIssue ? { settlementAccountNumber: paidAtIssue.account_number } : null,
    })

    if (!result.ok) {
      // The engine's own refusal (a locked period, an account outside the
      // chart) says what to fix, as on the send route.
      if (isBookkeepingError(result.bookingError)) {
        return errorResponse(result.bookingError, log, { requestId })
      }
      return errorResponseFromCode(result.errorCode, log, {
        requestId,
        ...(result.details ? { details: result.details } : {}),
        ...(result.messageSv ? { messageSv: result.messageSv, messageEn: result.messageEn } : {}),
      })
    }

    return NextResponse.json(
      {
        success: true,
        status: paidAtIssue ? 'paid' : 'sent',
        journal_entry_id: result.journalEntryId,
        ...(result.partialFailures.length > 0
          ? { partial: true, partial_failures: result.partialFailures }
          : {}),
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  }

  // ── Credit-note path ────────────────────────────────────────────────

  const invoiceCurrency = (invoice as Invoice).currency
  if (!hasRequiredInvoicePaymentAccount(settings as CompanySettings, invoice as Invoice)) {
    return errorResponseFromCode('INVOICE_SEND_PAYMENT_ACCOUNT_MISSING', log, {
      requestId,
      details: { currency: invoiceCurrency },
    })
  }

  // Assign the number only after all payment-instruction guards pass.
  try {
    await ensureInvoiceNumber(supabase, companyId, invoice as Invoice)
  } catch (err) {
    log.error('failed to assign invoice number on mark-sent', err as Error)
    const failure = invoiceNumberingFailure(err, 'INVOICE_CREATE_NUMBER_ASSIGN_FAILED')
    return errorResponseFromCode(failure.code, log, {
      requestId,
      messageSv: failure.messageSv,
      messageEn: failure.messageEn,
      details: failure.details,
    })
  }

  // Custom lines never apply to credit notes; log the mismatch so it stays
  // visible in audit review instead of vanishing silently (documented in
  // MarkInvoiceSentSchema).
  if (customLines) {
    log.warn('mark-sent: custom lines ignored (not on accrual book-at-issue path)', {
      invoiceId: id,
      lineCount: customLines.length,
    })
  }

  // The issue step every credit door shares (lib/invoices/credit-invoice.ts):
  // compare-and-set to sent, the reversing verifikat and the original's flip,
  // the draft restored when no verifikat could be posted, the PDF archived.
  const issued = await issueCreditNoteDraft({
    supabase,
    companyId,
    userId: user.id,
    creditNote: invoice as CreditNote,
    settings: settings as CompanySettings,
    log,
    recordDelivery: true,
  })
  if (!issued.ok) {
    // A credit-note date no fiscal year covers names the date and the year
    // to create (invoice-date-period-refusal.ts).
    return errorResponseFromCode(issued.code, log, {
      requestId,
      ...(issued.details ? { details: issued.details } : {}),
      ...(issued.messageSv ? { messageSv: issued.messageSv, messageEn: issued.messageEn } : {}),
    })
  }
  const { journalEntryId, partialFailures, originalJournalEntryId } = issued

  return NextResponse.json(
    {
      success: true,
      status: 'sent',
      journal_entry_id: journalEntryId,
      // accounted#45: the deferred original was booked first, on its own date.
      ...(originalJournalEntryId ? { original_journal_entry_id: originalJournalEntryId } : {}),
      ...(partialFailures.length > 0
        ? { partial: true, partial_failures: partialFailures }
        : {}),
    },
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
  },
  { requireWrite: true },
)
