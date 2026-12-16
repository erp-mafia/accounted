import { NextResponse } from 'next/server'
import { rattelseDatedAheadWarning, redateJournalEntry } from '@/lib/core/bookkeeping/journal-entry-corrections'
import { confirmVoucherWarnings, recordVoucherWarningsAcknowledged } from '@/lib/bookkeeping/voucher-warnings-guard'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { validateBody } from '@/lib/api/validate'
import { RecordateJournalEntrySchema } from '@/lib/api/schemas'
import { withRouteContext } from '@/lib/api/with-route-context'
import { linkBasisColumns } from '@/lib/links/stamp'
import { sessionFailureResponse } from '@/lib/operations/session'
import { linkOpenBankRowsToCorrectedVoucher } from '@/lib/reconciliation/voucher-bank-link'

/**
 * POST /api/bookkeeping/journal-entries/[id]/recordate
 *
 * Move a posted verifikat to another date by storno + re-post
 * (recordateEntry). Shared with the v1 operation journal-entries.redate and
 * gnubok_redate_entry through lib/core/bookkeeping/journal-entry-corrections.ts.
 *
 * A new date after today is asked as a typed verifikat's is: 409
 * VOUCHER_NEEDS_CONFIRMATION with the warning in details.warnings, until the
 * same request names its code in acknowledged_warnings. The verifikat posted
 * on that date past it records the confirmation.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal-entry.recordate',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, RecordateJournalEntrySchema)
    if (!validation.success) return validation.response
    const { acknowledged_warnings: acknowledgedWarnings, ...input } = validation.data
    const ctx = { supabase, companyId, userId: user.id, log }

    const dateGuard = confirmVoucherWarnings([await rattelseDatedAheadWarning(ctx, id, input.new_entry_date)], acknowledgedWarnings)
    if (!dateGuard.ok) {
      return errorResponseFromCode(dateGuard.code, log, { requestId, details: dateGuard.details })
    }

    // The posting port's events, while POSTING_EVENTS is on: the person moved the verifikat.
    const outcome = await redateJournalEntry(ctx, id, input, {
      posting: () => ({ linkBasis: linkBasisColumns('user_created') }),
    })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    const correctedId = (outcome.data as { corrected?: { id?: string } | null }).corrected?.id
    if (correctedId) {
      // Posted on a date past the warning (none: nothing is recorded).
      await recordVoucherWarningsAcknowledged({
        companyId,
        userId: user.id,
        journalEntryId: correctedId,
        warnings: dateGuard.acknowledged,
        door: 'dashboard_recordate',
        log,
      })
      // The verifikat posted on its new date meets an open bank row it books
      // (lib/reconciliation/voucher-bank-link.ts).
      await linkOpenBankRowsToCorrectedVoucher(supabase, companyId, user.id, correctedId, log)
    }
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
