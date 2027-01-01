/**
 * GET /api/supplier-invoices/[id]/mark-paid/preview?amount=...&payment_account=...&amount_sek=...
 *
 * Read-only preview of the journal entries mark-paid would post. Mirrors the
 * POST handler's routing: if the SI has a registration JE, payment clears
 * 2440. Under kontantmetoden a never-booked invoice books expense + input VAT
 * here. A deferring company's unbooked invoice (defer_invoice_booking) is
 * booked first by the Bokför step: `registration_entry` is that verifikat, as
 * its dry run builds it, and `lines` the payment that clears it
 * (lib/supplier-invoices/registration-first.ts). `amount` is in the
 * invoice's currency; the lines are SEK, and `clearing_sek` / `paid_sek` say
 * what leaves 2440 and the payment account.
 *
 * Every refusal is the POST's own: both run planSupplierSettlement
 * (lib/invoices/settle-supplier-payment.ts), so the dialog says why before
 * anything is typed. The rows are lib/invoices/supplier-settlement-rows.ts,
 * from the builders the POST books with.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { coerceDimensionsBag } from '@/lib/bookkeeping/dimension-resolver'
import { planSupplierSettlement, type SettleableSupplierInvoice } from '@/lib/invoices/settle-supplier-payment'
import { supplierSettlementRows } from '@/lib/invoices/supplier-settlement-rows'
import { sessionFailureResponse } from '@/lib/operations/session'
import { ISO_DATE_RE } from '@/lib/invariants'
import type { CreateJournalEntryLineInput } from '@/types'

type PreviewLine = {
  account_number: string
  debit_amount: number
  credit_amount: number
  description: string
  /** The line's dimension bag, as the POST books it; absent when untagged. */
  dimensions?: Record<string, string>
}

// What the grid holds is what gets booked: a row the user edits keeps the
// bag it came with.
function toPreviewLine(l: CreateJournalEntryLineInput): PreviewLine {
  return {
    account_number: l.account_number,
    debit_amount: l.debit_amount,
    credit_amount: l.credit_amount,
    description: l.line_description ?? '',
    ...(l.dimensions && Object.keys(l.dimensions).length > 0 ? { dimensions: l.dimensions } : {}),
  }
}

const QuerySchema = z.object({
  amount: z.coerce.number().positive(),
  payment_account: z.string().min(1).optional(),
  // The SEK that left the payment account, as the POST body's amount_sek.
  amount_sek: z.coerce.number().positive().optional(),
  // The POST body's payment_date; omitted, today, as in the POST.
  payment_date: z.string().regex(ISO_DATE_RE).optional(),
})

export const GET = withRouteContext(
  'supplier_invoice.mark_paid_preview',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, user, log, requestId } = ctx

    const url = new URL(request.url)
    const parsed = QuerySchema.safeParse({
      amount: url.searchParams.get('amount'),
      payment_account: url.searchParams.get('payment_account') ?? undefined,
      amount_sek: url.searchParams.get('amount_sek') ?? undefined,
      payment_date: url.searchParams.get('payment_date') ?? undefined,
    })
    if (!parsed.success) {
      return errorResponseFromCode('VALIDATION_ERROR', log, { requestId })
    }
    const { amount, payment_account, amount_sek, payment_date } = parsed.data

    const { data: invoice, error: invErr } = await supabase
      .from('supplier_invoices')
      // supplier_type drives the reverse-charge lines of the cash entry and the
      // name goes into its line text, as in the POST handler.
      .select('*, supplier:suppliers(supplier_type, name), items:supplier_invoice_items(*)')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()
    if (invErr || !invoice) {
      return errorResponseFromCode('MATCH_INVOICE_NOT_FOUND', log, { requestId })
    }

    // The two questions a person can answer (a bank row that may be this
    // payment, one of the same amount and date on the invoice) are the POST's
    // alone: it shows them, and the rows stay worth showing beside them.
    const planned = await planSupplierSettlement(
      { supabase, companyId: companyId!, userId: user.id, log },
      invoice as SettleableSupplierInvoice,
      { amount, amountSek: amount_sek, paymentDate: payment_date, paymentAccount: payment_account || undefined, rowsOnly: true },
    )
    if (!planned.ok) return sessionFailureResponse(planned, log, requestId)
    const { plan } = planned

    const built = await supplierSettlementRows({ supabase, companyId: companyId! }, plan)
    if (!built.ok) return sessionFailureResponse(built, log, requestId)
    const { rows } = built

    return NextResponse.json({
      entry_type: rows.entryType,
      lines: rows.lines.map(toPreviewLine),
      invoice_already_booked: plan.invoiceAlreadyBooked,
      accounting_method: plan.accountingMethod,
      // The registration verifikat the POST books before the payment, or null.
      books_registration_first: plan.registration.required,
      registration_entry: plan.registration.required ? plan.registration.entry : null,
      // The amount is in the invoice's currency; every line is SEK.
      currency: invoice.currency,
      clearing_sek: rows.clearingSek,
      paid_sek: rows.paidSek,
      // The settled invoice's bag, for a row the user adds while editing.
      document_dimensions: coerceDimensionsBag(invoice.default_dimensions),
    })
  },
)
