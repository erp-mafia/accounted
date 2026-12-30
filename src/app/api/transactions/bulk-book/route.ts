import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { DashboardBulkBookSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bookedInvoiceWarnings } from '@/lib/operations/booked-invoice-warning'
import { bulkBookTransactions } from '@/lib/transactions/bulk-book'
import { bulkBookLines } from '@/lib/transactions/bulk-book-lines'
import { filedPeriodBulkBookWarning } from '@/lib/transactions/filed-vat-bulk-book'
import { confirmVoucherWarnings, recordVoucherWarningsAcknowledged } from '@/lib/bookkeeping/voucher-warnings-guard'
import { bulkBookDatedAheadWarning } from '@/lib/transactions/dated-ahead-booking'
import { personbilVatBulkBookWarning } from '@/lib/transactions/personbil-vat-booking'

/**
 * POST /api/transactions/bulk-book
 *
 * Bulk-book N bank transactions on the same date into one combined
 * verifikat (samlingsverifikation per BFL 5 kap 6§): link them to an
 * existing voucher, expand a booking template, or pass manual lines. The
 * rules (currency, duplicate guard, chart allowlist, template visibility,
 * dimension rules, the RPC, underlag propagation and events) live in
 * lib/transactions/bulk-book.ts, shared with
 * POST /api/v1/companies/{companyId}/transactions/bulk-book.
 *
 * A new samlingsverifikat dated in a momsperiod whose declaration is filed,
 * with lines that declaration reads, is asked about first: 409
 * BULK_BOOK_VAT_PERIOD_FILED with the warning in details.warnings, until the
 * same request comes back with confirm_filed_vat_period
 * (lib/transactions/filed-vat-bulk-book.ts). A new samlingsverifikat dated
 * after today (lib/transactions/dated-ahead-booking.ts), one that deducts
 * more than half the moms on leasing or hiring a personbil
 * (lib/transactions/personbil-vat-booking.ts), and one of rows whose underlag
 * is booked already from another copy of it
 * (lib/operations/booked-invoice-warning.ts), are asked about as a typed
 * verifikat is: 409 VOUCHER_NEEDS_CONFIRMATION with the warnings in
 * details.warnings, until the same request names their codes in
 * acknowledged_warnings. A booking made past any of them is recorded on the
 * verifikat, like a typed verifikat booked past a warning.
 */
export const POST = withRouteContext(
  'transaction.bulk_book',
  async (request, ctx) => {
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, DashboardBulkBookSchema, {
      log,
      operation: 'transaction.bulk_book',
    })
    if (!validation.success) return validation.response

    const { confirm_filed_vat_period: confirmedFiledVat, acknowledged_warnings: acknowledgedWarnings, ...body } = validation.data
    const opCtx = { supabase, companyId: companyId!, userId: user.id, log }

    // Asked on every send, so a booking confirmed past it is known as one.
    const filedVat = await filedPeriodBulkBookWarning(opCtx, body)
    if (filedVat && !confirmedFiledVat) {
      return errorResponseFromCode('BULK_BOOK_VAT_PERIOD_FILED', log, { requestId, details: { warnings: [filedVat] } })
    }

    // The rows' one date after today, lines that deduct too much of a
    // personbil's moms, and an underlag booked already: asked on every send
    // like the warning above.
    const [datedAhead, personbil, bookedInvoice] = await Promise.all([
      bulkBookDatedAheadWarning(opCtx, body),
      personbilVatBulkBookWarning(opCtx, body),
      bookedInvoiceWarnings(supabase, companyId!, { transactionIds: body.tx_ids, lines: () => bulkBookLines(opCtx, body) }, log),
    ])
    const voucherGuard = confirmVoucherWarnings([datedAhead, personbil, ...bookedInvoice], acknowledgedWarnings)
    if (!voucherGuard.ok) {
      return errorResponseFromCode(voucherGuard.code, log, { requestId, details: voucherGuard.details })
    }

    const outcome = await bulkBookTransactions(opCtx, body, { via: 'bulk_book_force' })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })

    const confirmed = [...(filedVat ? [filedVat] : []), ...voucherGuard.acknowledged]
    if (confirmed.length > 0 && outcome.data.mode === 'create_new') {
      await recordVoucherWarningsAcknowledged({
        companyId: companyId!,
        userId: user.id,
        journalEntryId: outcome.data.journal_entry_id,
        warnings: confirmed,
        door: 'dashboard_bulk_book',
        log,
      })
    }

    const warnings = (outcome.warnings ?? []).map((w) => ({ code: w.code, message: w.message_sv, message_en: w.message_en }))
    return NextResponse.json({ data: outcome.data, ...(warnings.length > 0 ? { warnings } : {}) })
  },
  { requireWrite: true },
)
