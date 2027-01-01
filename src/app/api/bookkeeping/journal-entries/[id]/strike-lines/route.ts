import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { StrikeLinesAppSchema } from '@/lib/api/schemas'
import { recordVoucherWarningsAcknowledged } from '@/lib/bookkeeping/voucher-warnings-guard'
import { strikeJournalEntryLines } from '@/lib/core/bookkeeping/journal-entry-corrections'
import { sessionFailureResponse } from '@/lib/operations/session'
import { linkOpenBankRowsToCorrectedVoucher } from '@/lib/reconciliation/voucher-bank-link'

/**
 * POST /api/bookkeeping/journal-entries/[id]/strike-lines
 *
 * Inline line rättelse (BFL 5 kap 5 §): strike lines inside a POSTED
 * verifikat and add replacement lines in the same verifikat, without a
 * rättelseverifikation. The correct_entry_lines_inline RPC enforces the full
 * envelope (posted status, open/unlocked period, company lock date, effective
 * balance to the öre, at least 2 remaining lines, writer role) and snapshots
 * the struck originals to the immutable journal_entry_rattelse_log. Past a
 * lock/close, the storno correction flow remains the only path. The rules
 * live in lib/core/bookkeeping/journal-entry-corrections.ts, shared with the
 * v1 operation journal-entries.strike-lines and gnubok_correct_entry_lines.
 *
 * A verifikat left deducting more than half the moms on leasing or hiring a
 * personbil is asked about as on /correct: 409 VOUCHER_NEEDS_CONFIRMATION with
 * the warning in details.warnings, until the same request names its code in
 * acknowledged_warnings. One confirmed is recorded on the verifikat.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.strike_lines',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params

    const validation = await validateBody(request, StrikeLinesAppSchema)
    if (!validation.success) return validation.response

    const { acknowledged_warnings: acknowledgedWarnings, ...input } = validation.data
    const outcome = await strikeJournalEntryLines({ supabase, companyId, userId: user.id, log }, id, input, {
      confirm: { acknowledged: acknowledgedWarnings },
    })
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    // The person was asked about these before the lines were written.
    await recordVoucherWarningsAcknowledged({
      companyId,
      userId: user.id,
      journalEntryId: id,
      warnings: outcome.warnings ?? [],
      door: 'dashboard_strike_lines',
      log,
    })
    // The verifikat as the rättelse left it meets an open bank row it books,
    // as a posting does: a line added on a bank account books one from now
    // on (lib/reconciliation/voucher-bank-link.ts).
    await linkOpenBankRowsToCorrectedVoucher(supabase, companyId, user.id, id, log)
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
