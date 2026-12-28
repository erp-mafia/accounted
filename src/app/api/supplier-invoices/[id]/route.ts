import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { supplierInvoiceUnderlagDocument } from '@/lib/core/documents/payment-underlag'
import { UpdateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { deleteSupplierInvoice } from '@/lib/supplier-invoices/manage'
import { updateSupplierInvoiceHeader } from '@/lib/supplier-invoices/update-header'
import { sessionFailureResponse } from '@/lib/operations/session'
import { unlinkedVerifikat } from '@/lib/invoices/unlinked-verifikat'
import { unlinkablePaymentIds, type UnlinkablePaymentRow } from '@/lib/invoices/supplier-voucher-unlink'
import { releasesItsUnderlag, releasesItsUnderlagNow } from '@/lib/supplier-invoices/released-underlag'
import { readAttestHold } from '@/lib/supplier-invoices/attest-hold'
import { SETTLED_SUPPLIER_INVOICE_STATUSES } from '@/lib/supplier-invoices/stages'
import { registrationWasReversed } from '@/lib/supplier-invoices/standing-registration'

export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'supplier_invoice.get',
  async (_request, { supabase, companyId, log }, { params }) => {
  const { id } = await params

  const { data: invoice, error } = await supabase
    .from('supplier_invoices')
    .select('*, supplier:suppliers(*), items:supplier_invoice_items(*), payments:supplier_invoice_payments(*)')
    .eq('id', id)
    .eq('company_id', companyId)
    .single()

  if (error || !invoice) {
    return NextResponse.json({ error: 'Supplier invoice not found' }, { status: 404 })
  }

  // The invoice a credit note reverses, fetched separately. credited_invoice_id
  // is a self-reference, and PostgREST cannot pick a direction for a
  // self-referencing embed from the column hint: the old
  // `credited_original:supplier_invoices!credited_invoice_id(...)` resolved to
  // the one-to-many side and came back as an empty array, which the detail
  // page rendered as "Krediterar: Ankomst #" with no number.
  let creditedOriginal: { id: string; supplier_invoice_number: string | null; arrival_number: number } | null = null
  if (invoice.credited_invoice_id) {
    // read-error-ignored: the credited invoice's number on the page only; unread, the page shows the credit note without it
    const { data: original } = await supabase
      .from('supplier_invoices')
      .select('id, supplier_invoice_number, arrival_number')
      .eq('id', invoice.credited_invoice_id)
      .eq('company_id', companyId)
      .maybeSingle()
    creditedOriginal = original ?? null
  }

  // Which payment rows are a plain link to an existing verifikat, the kind
  // "Koppla bort" takes back (unlink-voucher). A hint for the page: the RPC
  // behind the action decides.
  const payments = (invoice.payments ?? []) as Array<UnlinkablePaymentRow & Record<string, unknown>>
  const unlinkable = new Set(await unlinkablePaymentIds(supabase, companyId, invoice, payments))

  // A credited invoice's underlag can be registered again
  // (released-underlag.ts): the page starts from the inbox item it came from,
  // while that item still names this invoice. A hint: the conversion decides.
  let registerAgainInboxItemId: string | null = null
  if (releasesItsUnderlag(invoice) && (await releasesItsUnderlagNow(supabase, companyId, invoice))) {
    // read-error-ignored: a hint for the page's "register again" link; the conversion decides, and unread the page offers no link
    const { data: item } = await supabase
      .from('invoice_inbox_items')
      .select('id')
      .eq('company_id', companyId)
      .eq('created_supplier_invoice_id', id)
      .limit(1)
      .maybeSingle()
    registerAgainInboxItemId = (item as { id: string } | null)?.id ?? null
  }

  // What the attest policy holds back from payment (paymentWaitsForAttest,
  // the payment file's attest_required), as the list says it per row: the
  // page's bank-app code waits for the same attest. Null when the policy
  // cannot be read: the page then offers no code.
  let waitsForAttest: boolean | null = false
  // A payment verifikat the invoice does not know of: it may be paid already,
  // so the page's bank-app code waits for this too. Null as above.
  let paymentAlreadyBooked: boolean | null = false
  if (!SETTLED_SUPPLIER_INVOICE_STATUSES.has(invoice.status)) {
    try {
      waitsForAttest = (await readAttestHold(supabase, companyId, { strict: true }))(invoice)
    } catch {
      waitsForAttest = null
    }
    try {
      paymentAlreadyBooked = (await unlinkedVerifikat(supabase, companyId, [invoice.id], 'supplier_payment')).size > 0
    } catch {
      paymentAlreadyBooked = null
    }
  }

  // An invoice whose registration a storno took out of the books: crediting it
  // books it first, which the page's confirm says. A hint: the credit decides,
  // and unread the confirm speaks of the credit alone.
  let registrationReversed = false
  if (!invoice.registration_journal_entry_id && !invoice.is_credit_note && !SETTLED_SUPPLIER_INVOICE_STATUSES.has(invoice.status)) {
    try {
      registrationReversed = await registrationWasReversed(supabase, companyId, invoice.id)
    } catch {
      registrationReversed = false
    }
  }

  // The file the page shows as the invoice: its own, or the one on its
  // registration verifikat. Unread, the page shows the invoice's own.
  let underlagDocumentId: string | null = invoice.document_id ?? null
  try {
    underlagDocumentId = await supplierInvoiceUnderlagDocument(supabase, companyId, invoice)
  } catch (error) {
    log.warn('supplier_invoice underlag read failed', { error: error instanceof Error ? error.message : String(error) })
  }

  return NextResponse.json({
    data: {
      ...invoice,
      payments: payments.map((p) => (unlinkable.has(p.id) ? { ...p, can_unlink_voucher: true } : p)),
      credited_original: creditedOriginal,
      register_again_inbox_item_id: registerAgainInboxItemId,
      waits_for_attest: waitsForAttest,
      payment_already_booked: paymentAlreadyBooked,
      registration_reversed: registrationReversed,
      underlag_document_id: underlagDocumentId,
    },
  })
  },
)

/**
 * Edit the header of an unsettled supplier invoice (numbers, dates, reference,
 * notes; never amounts or accounts). The rules live in
 * lib/supplier-invoices/update-header.ts, shared with the v1 PATCH and the
 * MCP tool (operation supplier-invoices.update): the fields a posted
 * registration verifikat carries are refused there (#1230), and the overdue
 * label follows the new due date (#1206).
 */
export const PUT = withRouteContext<{ params: Promise<{ id: string }> }>(
  'supplier_invoice.update',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params

    const validation = await validateBody(request, UpdateSupplierInvoiceSchema)
    if (!validation.success) return validation.response

    const outcome = await updateSupplierInvoiceHeader(
      { supabase, companyId, userId: user.id, log },
      id,
      validation.data,
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data, ...(outcome.warnings ? { warnings: outcome.warnings } : {}) })
  },
  { requireWrite: true },
)

/**
 * Delete an unbooked supplier invoice. Rules (never a credit note, only
 * unpaid states, no verifikat / payment / accrual / payment-batch row) live
 * in lib/supplier-invoices/manage.ts, shared with v1 supplier-invoices.delete.
 */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'supplier_invoice.delete',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const outcome = await deleteSupplierInvoice({ supabase, companyId, userId: user.id, log }, id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ success: true })
  },
  { requireWrite: true },
)
