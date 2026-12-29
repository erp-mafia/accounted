import { NextResponse } from 'next/server'
import { withAllLines } from '@/lib/bookkeeping/entry-lines'
import { correctionBusinessEvents } from '@/lib/bookkeeping/ledger-business-events'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingPort } from '@/lib/posting/port'
import { voucherOwnerOrNull } from '@/lib/core/bookkeeping/voucher-owner'
import { validateBody } from '@/lib/api/validate'
import { CorrectJournalEntryAppSchema } from '@/lib/api/schemas'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { dbError } from '@/lib/errors/db-error'
import { recordVoucherWarningsAcknowledged, runVoucherWarningsGuard } from '@/lib/bookkeeping/voucher-warnings-guard'
import { correctionLanding } from '@/lib/vat/moved-correction-vat'
import { linkOpenBankRowsToCorrectedVoucher } from '@/lib/reconciliation/voucher-bank-link'

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal-entry.correct',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, CorrectJournalEntryAppSchema)
    if (!validation.success) return validation.response

    // The verifikat being corrected, as posted: a block judges the rättelse
    // as the pair it posts (these lines out on this date, the new lines in),
    // so one that leaves the moms of a filed period as it was is not warned
    // about. A verifikat that is not there is correctEntry's refusal below.
    // An unread verifikat stops here: read as missing, the rättelse would be
    // posted without the warnings it is judged by (a filed momsperiod moved).
    const { data: found, error: foundError } = await supabase
      .from('journal_entries')
      .select('id, entry_date, fiscal_period_id, source_type, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (foundError) return errorResponse(dbError(foundError, 'Journal entry'), log, { requestId })
    const original = found && (await withAllLines(supabase, found, 'account_number, debit_amount, credit_amount'))

    // Where the pair lands: a locked or closed original is corrected in the
    // first open period, and a pair that then changes VAT is told which
    // momsperiod the error belongs to (lib/vat/moved-correction-vat.ts). A
    // refusal here is correctEntry's to give below, with its own message.
    let landing: Awaited<ReturnType<typeof correctionLanding>> | null = null
    if (original) {
      landing = await correctionLanding(supabase, companyId, original, validation.data.lines, validation.data.entry_date).catch(
        () => {
          // Refused or unread: correctEntry runs the same check and answers.
          return null
        },
      )
    }
    const stornoDate = landing?.target.moved ? landing.target.date : original?.entry_date

    // The corrected lines are typed: the booking-time VAT and revenue
    // warnings apply. A rättelse mirrors its original on purpose, so the
    // duplicate half stays out (lib/bookkeeping/voucher-warnings-guard.ts).
    const voucherGuard = await runVoucherWarningsGuard(
      supabase,
      companyId,
      {
        entry_date: validation.data.entry_date ?? (landing?.target.moved ? landing.target.date : ''),
        description: validation.data.description ?? '',
        lines: validation.data.lines,
        replaces: original && stornoDate ? { id: original.id, entry_date: stornoDate, lines: original.lines ?? [] } : null,
        opening_balance: original?.source_type === 'opening_balance',
      },
      log,
      {
        acknowledged: validation.data.acknowledged_warnings,
        checkDuplicates: false,
        ...(landing?.vatWarning ? { extra: [landing.vatWarning] } : {}),
      },
    )
    if (!voucherGuard.ok) {
      return errorResponseFromCode(voucherGuard.code, log, { requestId, details: voucherGuard.details })
    }
    // Posting port (step 2i): while POSTING_EVENTS is on, ledger.storno and
    // ledger.correction of the verifikat, which the person asked for
    // (user_created), each linked to its own new verifikat.
    const result = await postingPort.correctJournalEntry({
      supabase,
      companyId,
      userId: user.id,
      entryId: id,
      ...correctionBusinessEvents({ entryId: id, occurredOn: todayIsoStockholm, linkBasis: () => linkBasisColumns('user_created') }),
      correction: {
        lines: validation.data.lines,
        options: {
          description: validation.data.description,
          allowDeepChain: validation.data.allow_deep_chain,
          // The "Debet och kredit var omkastade" confirm (crm#1397).
          ...(validation.data.sides_swapped ? { sidesSwapped: true } : {}),
          // The rättelse's own date; the storno keeps the original's.
          // correctEntry finds its period and refuses a closed or locked one
          // (crm#1368).
          ...(validation.data.entry_date ? { newEntryDate: validation.data.entry_date } : {}),
          // A locked or closed original: the storno (and, without a date of
          // its own, the rättelse) is dated in the first open period.
          inFirstOpenPeriodWhenLocked: true,
        },
      },
    })
    const correctedId = (result as { corrected?: { id?: string } } | null)?.corrected?.id
    if (correctedId) {
      await recordVoucherWarningsAcknowledged({
        companyId,
        userId: user.id,
        journalEntryId: correctedId,
        warnings: voucherGuard.acknowledged,
        door: 'dashboard_correction',
        log,
      })
      // The corrected verifikat meets an open bank row it books
      // (lib/reconciliation/voucher-bank-link.ts).
      await linkOpenBankRowsToCorrectedVoucher(supabase, companyId, user.id, correctedId, log)
    }
    // The object the verifikat books, if any: the correction is a new
    // verifikat the object does not point at, so the answer names it.
    const ownedBy = await voucherOwnerOrNull(supabase, companyId, { id })
    return NextResponse.json({ data: result, owned_by: ownedBy })
  },
  { requireWrite: true },
)
