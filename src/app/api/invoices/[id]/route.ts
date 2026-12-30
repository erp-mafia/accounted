import { NextResponse } from 'next/server'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { UpdateInvoiceSchema } from '@/lib/api/schemas'
import { buildInvoiceWriteData } from '@/lib/invoices/build-invoice-write'
import { storedDeductionBuyers, withDeductionBuyers } from '@/lib/invoices/deduction-buyers-stored'
import { fetchOwnDeduction } from '@/lib/invoices/own-deduction-stored'
import { storedVatOverride } from '@/lib/invoices/invoice-vat-override'
import { resolveInvoicePayeeChoice, type InvoicePayeeFields } from '@/lib/invoices/invoice-payee'
import { isEditableInvoiceDraft } from '@/lib/invoices/is-editable-draft'
import { deleteDraftInvoice } from '@/lib/invoices/delete-draft-invoice'
import { replaceInvoiceItems } from '@/lib/invoices/replace-invoice-items'
import type { InvoiceDocumentType } from '@/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'

/**
 * DELETE /api/invoices/[id]
 *
 * Removes a draft invoice. Behaviour depends on whether a number was issued:
 *
 *  - Unnumbered draft (saved via "Spara som utkast", never finalized): hard
 *    deleted. No F-series number was consumed, so there is no gap to document
 *    (ML 17 kap 24§). invoice_items cascade via the FK.
 *  - Numbered draft (created directly, or finalized via "Granska och skapa"):
 *    makulerad: the row and its number are retained and status flips to
 *    'cancelled', keeping the F-series gap-free per ML 17 kap 24§ / BFNAR 2013:2.
 *
 * Only drafts may be removed either way. Sent / paid invoices are immutable per
 * BFL and must be reversed via a credit note instead.
 *
 * The fetch / guard / delete-or-cancel logic lives in
 * lib/invoices/delete-draft-invoice.ts, shared with the v1 API-key route and
 * the MCP delete_draft_invoice executor. This handler only maps the result to
 * the cookie-session response envelope.
 */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.delete',
  async (_request, { user, supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    const opLog = log.child({ invoiceId: id })

    const result = await deleteDraftInvoice({
      supabase,
      companyId,
      userId: user.id,
      invoiceId: id,
      log: opLog,
    })

    if (!result.ok) {
      return errorResponseFromCode(result.code, opLog, { requestId })
    }

    if (result.outcome === 'deleted') {
      return NextResponse.json({ data: { deleted: true } })
    }

    return NextResponse.json({ data: { cancelled: true, invoice_number: result.invoiceNumber } })
  },
  { requireWrite: true },
)

/**
 * PATCH /api/invoices/[id]
 *
 * Edit a DRAFT invoice (or proforma / delivery note) in place: header fields
 * AND line items. Only drafts are editable: a journal entry (verifikat) is
 * created when an invoice is sent (mark-sent / send) or, for kontantmetoden, at
 * payment, so a draft has no committed entry and BFL immutability (guard rail #1)
 * does not yet apply. Sent / paid / cancelled / credited invoices are immutable
 * and must be reversed via a credit note instead.
 *
 * The invoice's number and status are preserved: editing never (re)allocates a
 * number nor changes lifecycle state, and never emits invoice.created (numbered
 * drafts already emitted it at create; unnumbered ones emit on finalize). The
 * validation + computation is shared with POST /api/invoices via
 * buildInvoiceWriteData so VAT rules, ROT/RUT, accruals and totals stay identical.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.update',
  async (request, { supabase, companyId, log: ctxLog, requestId }, { params }) => {
    const { id } = await params

    const validation = await validateBody(request, UpdateInvoiceSchema, {
      log: ctxLog,
      operation: 'invoice.update',
    })
    if (!validation.success) return validation.response
    const input = validation.data

    // Fetch the target. Only drafts (not sent, no committed verifikat, not a
    // received self-billing document) may be edited.
    const { data: existing, error: fetchError } = await supabase
      .from('invoices')
      .select('id, customer_id, status, invoice_number, journal_entry_id, is_self_billed, credited_invoice_id, document_type, quote_status, deduction_total, deduction_personnummer_encrypted, deduction_personnummer_last4, vat_treatment_override, delivery_country, vat_registration_id, payment_link_url')
      .eq('id', id)
      .eq('company_id', companyId!)
      .single()

    if (fetchError || !existing) {
      return errorResponseFromCode('INVOICE_NOT_FOUND', ctxLog, { requestId })
    }

    // journal_entry_id is belt-and-suspenders: a draft shouldn't carry one,
    // but if some flow ever booked it, refuse the edit (the entry is immutable).
    // Shared predicate (lib/invoices/is-editable-draft): the single source of
    // truth the detail and edit pages also gate on, so the rule can't drift.
    if (!isEditableInvoiceDraft(existing)) {
      return errorResponseFromCode('INVOICE_UPDATE_NOT_DRAFT', ctxLog, { requestId })
    }

    // An omitted document_type means "unchanged", never "invoice": a client
    // that only edits lines on a delivery-note or quote draft must not trip
    // the series lock below.
    const existingType: InvoiceDocumentType = existing.document_type ?? 'invoice'
    const documentType: InvoiceDocumentType = input.document_type ?? existingType

    // Quotes and delivery notes are numbered at insert from their own series,
    // so their type is fixed: turning OF-007 into a faktura would carry a
    // quote number into the F-series (and vice versa). Since 20261012161600 a
    // proforma has its own PF- series too, so a numbered draft keeps its type:
    // F042 becoming a proforma (or PF-003 a faktura) would carry its number
    // into the other series. An unnumbered draft still switches freely.
    const seriesLocked = (t: InvoiceDocumentType) => t === 'quote' || t === 'delivery_note'
    if (
      existingType !== documentType &&
      (seriesLocked(existingType) || seriesLocked(documentType) || Boolean(existing.invoice_number))
    ) {
      return errorResponseFromCode('INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED', ctxLog, {
        requestId,
        details: { from: existingType, to: documentType },
      })
    }

    // A recurring schedule's one-off line names this draft as the invoice that
    // bills it. A proforma bills nothing, and is cancelled when it becomes an
    // invoice or an order: that frees the line, and the schedule's next invoice
    // would bill it again.
    if (existingType !== documentType && documentType === 'proforma') {
      const { data: oneOffLines, error: oneOffError } = await supabase
        .from('recurring_invoice_schedule_items')
        .select('id')
        .eq('one_off_invoice_id', id)
        .limit(1)
      if (oneOffError) return errorResponse(oneOffError, ctxLog, { requestId })
      if (oneOffLines.length > 0) {
        return errorResponseFromCode('INVOICE_UPDATE_ONE_OFF_LINE_NEEDS_INVOICE', ctxLog, { requestId })
      }
    }

    // Resolve the (possibly changed) customer.
    const { data: customer, error: customerError } = await supabase
      .from('customers')
      .select('*')
      .eq('id', input.customer_id)
      .eq('company_id', companyId!)
      .single()

    if (customerError || !customer) {
      return errorResponseFromCode('INVOICE_CUSTOMER_NOT_FOUND', ctxLog, {
        requestId,
        details: { customerId: input.customer_id },
      })
    }

    const build = await buildInvoiceWriteData({
      supabase,
      companyId: companyId!,
      customer,
      documentType,
      input,
      // The stored personnummer exists only as ciphertext (client sees _last4
      // at most), so an edit that leaves the field empty keeps it rather than
      // failing ROT/RUT validation (issue #1175).
      existingPersonnummer: existing.deduction_personnummer_encrypted
        ? {
            encrypted: existing.deduction_personnummer_encrypted,
            last4: existing.deduction_personnummer_last4 ?? null,
          }
        : null,
      customerChanged: existing.customer_id !== input.customer_id,
      existingDeductionBuyers: storedDeductionBuyers(await withDeductionBuyers(supabase, companyId!, existing)),
      existingOwnDeduction: await fetchOwnDeduction(supabase, companyId!, existing),
      // The editor never sends vat_treatment / delivery_country, so a draft
      // that stated its own treatment over the API (#2906) keeps it here.
      existingVatOverride: storedVatOverride(existing),
    })
    if (!build.ok) {
      if ('dbError' in build) {
        ctxLog.error('invoice write build failed on a DB lookup', build.dbError as Error)
        return errorResponse(build.dbError, ctxLog, { requestId })
      }
      return errorResponseFromCode(build.code, ctxLog, { requestId, details: build.details })
    }

    // Payee choice: omitted = unchanged (a partial update must not clear a
    // draft's chosen account); null = back to the per-currency default.
    let payeeFields: Partial<InvoicePayeeFields> = {}
    if (input.payment_cash_account_id !== undefined) {
      const payeeChoice = await resolveInvoicePayeeChoice(
        supabase,
        companyId!,
        input.currency,
        input.payment_cash_account_id,
      )
      if (!payeeChoice.ok) {
        return errorResponseFromCode(payeeChoice.code, ctxLog, { requestId, details: payeeChoice.details })
      }
      payeeFields = payeeChoice.fields
    }

    // Update the draft row. invoice_number + status are intentionally NOT in
    // build.invoiceFields, so they are preserved. The .eq('status','draft')
    // guard turns a concurrent send/finalize into a 0-row update (race), rather
    // than silently rewriting a now-issued invoice.
    // Öresavrundning is optional in the update body. Persist
    // it when the editor sent a value; otherwise strip it so a partial update
    // can't reset a draft's stored flag (build defaults an absent flag to null).
    const updateFields =
      input.ore_rounding === undefined
        ? (() => {
            const { ore_rounding: _oreRounding, ...rest } = build.invoiceFields
            return rest
          })()
        : build.invoiceFields
    // Omitted = the person did not touch the link.
    const linkChanged =
      input.payment_link_url !== undefined && updateFields.payment_link_url !== (existing.payment_link_url ?? null)
    const { data: updated, error: updateError } = await supabase
      .from('invoices')
      .update({
        ...updateFields,
        // The id marks a link we made (holdsPaymentLinkOfEarlierTry), so it
        // goes when the link does. A link left as it was is not written at
        // all: a send can have given the draft another one since it was read.
        payment_link_url: linkChanged ? updateFields.payment_link_url : undefined,
        stripe_payment_link_id: linkChanged ? null : undefined,
        payment_cash_account_id: payeeFields.payment_cash_account_id,
        payment_details: payeeFields.payment_details,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('company_id', companyId!)
      .eq('status', 'draft')
      .select('id')

    // Numbered after it was read above: the database keeps its type (trg_invoices_numbered_keeps_type).
    if (updateError?.code === 'PT409' && updateError.message === 'INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED') {
      return errorResponseFromCode('INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED', ctxLog, {
        requestId,
        details: { from: existingType, to: documentType },
      })
    }
    if (updateError) {
      ctxLog.error('invoice update failed', updateError, { invoiceId: id })
      return errorResponseFromCode('INVOICE_CREATE_INSERT_FAILED', ctxLog, {
        requestId,
        details: { pgCode: updateError.code, pgMessage: getUserErrorMessage(updateError) },
      })
    }
    if (!updated || updated.length === 0) {
      return errorResponseFromCode('INVOICE_UPDATE_NOT_DRAFT', ctxLog, { requestId })
    }

    // Replace line items wholesale (shared helper: the v1 REST route and the
    // update_invoice commit executor use the same delete + reinsert). A draft
    // has no journal entry or linked docs, so full replace is safe and lets
    // the user add / remove / reorder rows freely. invoice_items cascade
    // nothing else.
    const replaced = await replaceInvoiceItems(supabase, id, build.items)
    if (!replaced.ok) {
      if (replaced.stage === 'guard') {
        return errorResponseFromCode(replaced.code, ctxLog, { requestId })
      }
      ctxLog.error(`invoice items ${replaced.stage} failed on update`, replaced.error, { invoiceId: id })
      return errorResponseFromCode('INVOICE_CREATE_ITEMS_FAILED', ctxLog, {
        requestId,
        details: { pgCode: replaced.error.code, pgMessage: getUserErrorMessage(replaced.error) },
      })
    }

    // read-error-ignored: the update is saved by now; the body only echoes the row, and the editor and the send sequence read nothing from it
    const { data: completeInvoice } = await supabase
      .from('invoices')
      .select('*, customer:customers(*), items:invoice_items(*)')
      .eq('id', id)
      .single()

    // Same non-blocking warnings channel as POST /api/invoices (#2749, #2558).
    return NextResponse.json({
      data: completeInvoice,
      ...(build.warnings.length > 0 ? { warnings: build.warnings } : {}),
    })
  },
  { requireWrite: true },
)
