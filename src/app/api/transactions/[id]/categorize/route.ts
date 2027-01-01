/**
 * POST /api/transactions/{id}/categorize: the dashboard's categorize door.
 *
 * Parses the body and renders the outcome of categorizeTransaction
 * (lib/transactions/categorize-core.ts), the one booking path the v1 routes,
 * the approval executor and the MCP tool share. A row a posted verifikat
 * already books gets its flags updated and keeps its verifikat. A row's one
 * click (review_shown false) on a proposal the direct-booking policy sends to
 * a review is refused with TX_CATEGORIZE_REVIEW_REQUIRED, nothing written.
 *
 * A row dated in a momsperiod whose declaration is filed, booked with lines
 * that declaration reads, is asked about first: 409
 * TX_CATEGORIZE_VAT_PERIOD_FILED with the warning in details.warnings, until
 * the same request comes back with confirm_filed_vat_period
 * (lib/transactions/filed-vat-categorize.ts). A row dated after today,
 * leasing or hire of a personbil booked with more than half its moms, and an
 * underlag booked already from another copy of it, are asked about as a typed
 * verifikat is: 409 VOUCHER_NEEDS_CONFIRMATION with the warnings in
 * details.warnings, until the same request names their codes in
 * acknowledged_warnings (lib/transactions/dated-ahead-booking.ts,
 * lib/transactions/personbil-vat-booking.ts,
 * lib/operations/booked-invoice-warning.ts). A booking made past any of them
 * is recorded on the verifikat, like a typed verifikat booked past a warning.
 */
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { AccountsNotInChartError, accountsNotInChartResponse } from '@/lib/bookkeeping/errors'
import { validateBody } from '@/lib/api/validate'
import { DashboardCategorizeSchema } from '@/lib/api/schemas'
import { categorizeTransaction } from '@/lib/transactions/categorize-core'
import { filedPeriodCategorizeWarning } from '@/lib/transactions/filed-vat-categorize'
import { confirmVoucherWarnings, recordVoucherWarningsAcknowledged } from '@/lib/bookkeeping/voucher-warnings-guard'
import { bookedInvoiceWarnings } from '@/lib/operations/booked-invoice-warning'
import { categorizeBookingLines } from '@/lib/transactions/categorize-booking-lines'
import { categorizeDatedAheadWarning } from '@/lib/transactions/dated-ahead-booking'
import { personbilVatCategorizeWarning } from '@/lib/transactions/personbil-vat-booking'
import { duplicateCheckWarnings } from '@/lib/transactions/duplicate-check-warning'

export const POST = withRouteContext(
  'transaction.categorize',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx

    const validation = await validateBody(request, DashboardCategorizeSchema, {
      log,
      operation: 'transaction.categorize',
    })
    if (!validation.success) return validation.response

    const {
      in_bulk: inBulk,
      confirm_filed_vat_period: confirmedFiledVat,
      acknowledged_warnings: acknowledgedWarnings,
      ...booking
    } = validation.data
    // A selection (in_bulk) is booked without a review, and the box the
    // person chose for it is compared with a cost account's own ruta 20-24
    // as a named box is; a single row's review shows the account's box.
    const coreOptions = { onBooked: 'update_flags' as const, ...(inBulk ? { withoutReview: true, reverseChargeBoxChosen: true } : {}) }

    // Asked on every send, so a booking confirmed past it is known as one. A
    // private marking carries no moms and is never asked. One of a selection
    // (in_bulk) is refused like any other: the page names the reason once
    // for the rows it holds back, and each is confirmed for itself.
    const filedVat = booking.is_business
      ? await filedPeriodCategorizeWarning(supabase, user.id, companyId, id, booking, { ...coreOptions, log })
      : null
    if (filedVat && !confirmedFiledVat) {
      return errorResponseFromCode('TX_CATEGORIZE_VAT_PERIOD_FILED', log, { requestId, details: { warnings: [filedVat] } })
    }

    // A row dated after today, and leasing or hire of a personbil booked with
    // more than half its moms: asked on every send like the warning above,
    // both in one answer. Not for a selection (in_bulk): one question for many
    // rows, each on its own date, is not one the page asks, and a selection
    // books on a category's own account, which is never a personbil's. The
    // row's underlag booked already is asked about in a selection too: that
    // row is left unbooked with the verifikat named, to be booked for itself.
    const [datedAhead, personbil, bookedInvoice] = await Promise.all([
      inBulk ? null : categorizeDatedAheadWarning(supabase, companyId, id, log),
      inBulk || !booking.is_business
        ? null
        : personbilVatCategorizeWarning(supabase, user.id, companyId, id, booking, { ...coreOptions, log }),
      booking.is_business
        ? bookedInvoiceWarnings(
            supabase,
            companyId,
            {
              transactionIds: [id],
              inboxItemId: booking.inbox_item_id,
              // Gone past in the row's own duplicate question. The booking below checks the
              // verifikat named here only when no bank row is named to answer for it.
              dismissedEntryId: booking.force && !booking.expected_duplicate_transaction_id ? booking.expected_duplicate_journal_entry_id : null,
              lines: () => categorizeBookingLines(supabase, user.id, companyId, id, booking, { ...coreOptions, log }),
            },
            log,
          )
        : [],
    ])
    const voucherGuard = confirmVoucherWarnings([datedAhead, personbil, ...bookedInvoice], acknowledgedWarnings)
    if (!voucherGuard.ok) {
      return errorResponseFromCode(voucherGuard.code, log, { requestId, details: voucherGuard.details })
    }

    const outcome = await categorizeTransaction(supabase, user.id, companyId, id, booking, { ...coreOptions, log })

    if (!outcome.ok) {
      // The dashboard reads account_numbers from the top level as well as
      // from details, so this refusal keeps its own envelope.
      if (outcome.code === 'ACCOUNTS_NOT_IN_CHART') {
        return accountsNotInChartResponse(
          new AccountsNotInChartError((outcome.details?.account_numbers as string[] | undefined) ?? []),
        )
      }
      return errorResponseFromCode(outcome.code, log, {
        requestId,
        details: outcome.details,
        // Both locales or neither (errorResponseFromCode's contract).
        ...(outcome.message?.en ? { messageSv: outcome.message.sv, messageEn: outcome.message.en } : {}),
      })
    }
    if (outcome.dryRun) throw new Error('categorize: unexpected dry-run outcome')

    const booked = outcome.booked
    const confirmed = [...(filedVat ? [filedVat] : []), ...voucherGuard.acknowledged]
    if (confirmed.length > 0 && booked.journal_entry_created && booked.journal_entry_id) {
      await recordVoucherWarningsAcknowledged({
        companyId,
        userId: user.id,
        journalEntryId: booked.journal_entry_id,
        warnings: confirmed,
        door: 'dashboard_categorize',
        log,
      })
    }
    return NextResponse.json({
      success: true,
      journal_entry_created: booked.journal_entry_created,
      journal_entry_id: booked.journal_entry_id,
      // Always null: a verifikat that cannot be created is refused with a
      // typed 409 (issue #1947). Kept for client compatibility.
      journal_entry_error: null,
      category: booked.category,
      ...(booked.already_had_journal_entry ? { already_had_journal_entry: true } : {}),
      ...duplicateCheckWarnings(booked.checks),
    })
  },
  { requireWrite: true },
)
