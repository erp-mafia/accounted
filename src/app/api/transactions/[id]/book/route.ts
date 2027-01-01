import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { bankBookingContext, booksBankLineInBankDirection, booksForeignAmountAsKronor } from '@/lib/bookkeeping/bank-booking-context'
import { NextResponse } from 'next/server'
import { eventBus } from '@/lib/events'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankLineBookingBusinessEvent, bankLineStornoBusinessEvent } from '@/lib/bookkeeping/bank-line-business-events'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { postingPort } from '@/lib/posting/port'
import { resolveCashAccountVoucherSeries } from '@/lib/bookkeeping/cash-account-voucher-series'
import { firstVoucherSeries, resolveReceiptVoucherSeries } from '@/lib/bookkeeping/receipt-voucher-series'
import { guardBookedCounterLines } from '@/lib/cash-accounts/service'
import { reverseOrphanedJournalEntry } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { isCashAccountBusy, retryWhileCashAccountBusy } from '@/lib/bookkeeping/cash-account-busy'
import { bookkeepingErrorResponse } from '@/lib/bookkeeping/errors'
import { validateBody } from '@/lib/api/validate'
import { BookTransactionSchema } from '@/lib/api/schemas'
import { detectKonteringBookingDuplicate } from '@/lib/transactions/skattekonto-tax-double'
import { bookingTargetOf } from '@/lib/transactions/booking-target'
import { assertTransactionBookable } from '@/lib/transactions/is-booked'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { linkOtherAccountRows } from '@/lib/reconciliation/voucher-bank-link'
import { learnFromBankLink } from '@/lib/transactions/link-learning'
import { clearingBookingFor, releaseClearingAfterOrphan, settleClearing, typedLinesBookClearing } from '@/lib/transactions/clearing-booking-steps'
import type { ClearingBooking } from '@/lib/transactions/clearing-proposals'
import { finalFromLines, linesOf, recordDecisions, snapshotSuggestions } from '@/lib/suggestion-log/record'
import { duplicateCheck, passed, type DecisionCheck, type DuplicateVerdict } from '@/lib/suggestion-log/checks'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { formatCurrency } from '@/lib/utils'
import type { Transaction } from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'
import { refuseImportVatWithoutBase } from '@/lib/bookkeeping/import-vat-base'
import { recordVoucherWarningsAcknowledged, runVoucherWarningsGuard } from '@/lib/bookkeeping/voucher-warnings-guard'
import { bookedInvoiceWarnings } from '@/lib/operations/booked-invoice-warning'
import { duplicateCheckWarnings } from '@/lib/transactions/duplicate-check-warning'

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'transaction.book',
  async (request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params

    const validation = await validateBody(request, BookTransactionSchema)
    if (!validation.success) return validation.response
    const { fiscal_period_id, entry_date, description, lines, force, expected_duplicate_transaction_id, expected_duplicate_journal_entry_id, acknowledged_warnings, clearing_ref } = validation.data

    // Fetch transaction (validates ownership)
    const { data: transaction, error: fetchError } = await supabase
      .from('transactions')
      .select('*')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    if (fetchError || !transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }

    // Reject if already booked: the pointer OR a bank_line voucher link names a
    // posted verifikat (a bulk-booked, split or correction-relinked row has a
    // NULL pointer). A stale pointer at a reversed verifikat does not block;
    // the locked UPDATE below replaces exactly that observed value.
    const bookable = await assertTransactionBookable(supabase, companyId, transaction)
    if (!bookable.ok) {
      return errorResponseFromCode(bookable.code, log, {
        requestId,
        details: {
          journal_entry_id: bookable.journalEntryId,
          via: bookable.via,
          ...(bookable.voucher ? { voucher: bookable.voucher } : {}),
        },
      })
    }
    // A clearing proposal's lines filled in on the booking screen or in the
    // dialog (a payout: bank net, fees, clearing account gross): the lines
    // post as the person typed them, and the record itself is claimed and
    // settled as categorize does, so the payout counts as booked and its
    // specification is filed. Refused before anything is written when the
    // record does not fit this row or another booking holds it.
    let clearingBooking: ClearingBooking | null = null
    if (clearing_ref) {
      const proposed = clearingBookingFor(clearing_ref)
      if (!proposed || !(transaction.amount > 0)) {
        return errorResponseFromCode('VALIDATION_ERROR', log, {
          requestId,
          details: { field: 'clearing_ref', message: 'clearing_ref names no clearing booking, or the row is not money in.' },
        })
      }
      const { data: settings, error: settingsError } = await supabase
        .from('company_settings')
        .select('vat_registered')
        .eq('company_id', companyId)
        .maybeSingle()
      // Unread settings are not unknown ones: the registration decides the
      // clearing lines' VAT.
      if (settingsError) return errorResponse(settingsError, log, { requestId })
      const fits = await proposed.lines(
        supabase,
        companyId,
        { id, date: transaction.date, amount: transaction.amount, currency: transaction.currency ?? null },
        clearing_ref.ref,
        // An unknown registration counts as registered, as categorize does.
        { vatRegistered: (settings as { vat_registered?: boolean | null } | null)?.vat_registered !== false },
      )
      if (!fits.ok) return errorResponseFromCode(fits.code, log, { requestId, details: fits.details })
      // Lines that no longer clear the record (the clearing line replaced by
      // a template or by hand) book something else: they post as typed and
      // the record stays open.
      if (typedLinesBookClearing(fits.lines, lines)) clearingBooking = proposed
      else log.info('clearing record left open: the typed lines do not clear it', { proposer: clearing_ref.proposer })
    }

    // The guards this booking runs, in order, for its decision record.
    const checks: DecisionCheck[] = [passed('already_booked')]
    let duplicateVerdict: DuplicateVerdict = { kind: 'clear' }

    // Booking-time duplicate guard: if another transaction with the same
    // date+amount+account is already booked, booking this one would double-count
    // one real event (two verifikationer: felaktig bokföring per BFL). Warn; the
    // user confirms with force=true bound to the reviewed sibling. Mirrors the
    // match-invoice soft-duplicate guard.
    const dupLog = log
    try {
      const candidate = await detectKonteringBookingDuplicate(supabase, companyId, {
        // The FX trio, the provider identity (crm#1271, crm#1312) and the
        // bank's balance after the row, all selected above via select('*').
        ...bookingTargetOf(transaction),
        id,
        // The lines this booking posts: a tax account booked straight from
        // the bank after the skattekonto booked the same tax warns too
        // (issue #50, lib/transactions/skattekonto-tax-double.ts).
        counter_lines: lines.map((line) => ({
          account_number: line.account_number,
          net: Number(line.debit_amount || 0) - Number(line.credit_amount || 0),
        })),
      })
      if (!force) {
        if (candidate) {
          return errorResponseFromCode('TRANSACTION_BOOK_POSSIBLE_DUPLICATE', dupLog, {
            details: { candidate },
          })
        }
      } else if (
        // force=true is bound to the reviewed candidate. A sibling-transaction
        // candidate carries a transaction_id; a ledger-only voucher candidate does
        // not, so both are bound by journal_entry_id. Either echoed id confirms.
        // Re-detect and refuse the bypass unless it still matches, so a guessed id
        // can't wave the guard.
        !candidate ||
        !(
          (candidate.journal_entry_id && candidate.journal_entry_id === expected_duplicate_journal_entry_id) ||
          (candidate.transaction_id && candidate.transaction_id === expected_duplicate_transaction_id)
        )
      ) {
        return errorResponseFromCode('TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH', dupLog, {
          details: {
            expected_duplicate_transaction_id: expected_duplicate_transaction_id ?? null,
            expected_duplicate_journal_entry_id: expected_duplicate_journal_entry_id ?? null,
            detected_transaction_id: candidate?.transaction_id ?? null,
            detected_journal_entry_id: candidate?.journal_entry_id ?? null,
          },
        })
      } else {
        duplicateVerdict = {
          kind: 'forced',
          journal_entry_id: candidate.journal_entry_id ?? null,
          transaction_id: candidate.transaction_id ?? null,
        }
        dupLog.warn('booking-time duplicate guard bypassed', {
          reason: 'force=true',
          transactionId: id,
          dismissedTransactionId: candidate.transaction_id,
        })
        // Persist the dismissal to behandlingshistorik (BFNAR 2013:2 kap 8): the
        // decision to book over a DETECTED possible double-booking is a
        // bookkeeping act that must leave a durable, queryable record; a warn in
        // the application log is ephemeral and does not satisfy the requirement.
        // Best-effort: a logging failure must never block a legitimate booking.
        try {
          await appendProcessingHistory({
            companyId,
            correlationId: id,
            aggregateType: 'BankTransaction',
            aggregateId: id,
            eventType: 'BankTransactionDuplicateDismissed',
            payload: {
              transaction_id: id,
              dismissed_transaction_id: candidate.transaction_id,
              dismissed_journal_entry_id: candidate.journal_entry_id,
              // Null when the candidate's SEK value could not be established
              // (a rateless foreign sibling); the foreign figures below then
              // carry the durable record instead of a fabricated kr amount.
              amount_ore: candidate.amount != null ? Math.round(candidate.amount * 100) : null,
              dismissed_currency: candidate.currency,
              dismissed_amount_in_currency: candidate.amount_in_currency,
              entry_date: candidate.entry_date,
              // Whether the user dismissed a confirmed same-amount twin or a
              // candidate whose amounts could never be compared (BFNAR 2013:2
              // kap 8: the behandlingshistorik has to say which).
              amount_verified: candidate.amount_verified,
              unverified_reason: candidate.unverified_reason,
            },
            actor: { type: 'user', id: user.id },
            occurredAt: new Date(),
          })
        } catch (logErr) {
          dupLog.error('failed to append duplicate-dismissal behandlingshistorik', logErr as Error)
        }
      }
    } catch (err) {
      // Detection is fail-open for the non-force path; force requires a confirmed
      // candidate, so a detection failure under force is rejected as a mismatch.
      if (force) {
        return errorResponseFromCode('TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH', dupLog, {
          details: { detection_failed: true },
        })
      }
      dupLog.warn('booking-time duplicate detection failed (continuing)', err as Error)
      duplicateVerdict = { kind: 'detection_failed' }
    }
    checks.push(duplicateCheck(duplicateVerdict))

    // A 19xx counter line that is a twin of the transaction's own cash account
    // (same IBAN, same currency: the other ledger of one connection, or a
    // stale row left by a broken reconnect) or an orphaned ledger books one
    // physical account against itself or onto a junk balance-sheet account.
    // The dialog pre-fills such lines from learned templates (issue #1643
    // problem 4); this is the same refusal the categorize paths apply. A
    // booking whose single 19xx line is a sibling ledger the row should move
    // to (the live twin of a stranded row) instead re-points the transaction
    // there in the locked UPDATE below, as manualLink does for the same
    // voucher (see guardBookedCounterLines).
    const { refusedLedger, repointCashAccountId } = await guardBookedCounterLines(
      supabase,
      companyId,
      lines.map((line) => line.account_number),
      transaction.cash_account_id ?? null,
    )
    if (refusedLedger) {
      return errorResponseFromCode('TX_CATEGORIZE_ORPHANED_COUNTER_ACCOUNT', log, {
        requestId,
        details: { accountNumber: refusedLedger },
      })
    }
    checks.push(passed('counter_legs'))

    // Importmoms on 2615/2625/2635 with no ruta 50 line: the shape a
    // company's own mall books when its fiktiv moms sits on the import
    // account (#83). Refused while no draft exists, naming what to change.
    const importVat = await refuseImportVatWithoutBase(supabase, companyId, lines)
    if (importVat) {
      return errorResponseFromCode(importVat.code, log, {
        requestId,
        messageSv: importVat.messageSv,
        messageEn: importVat.messageEn,
        details: importVat.details,
      })
    }

    // Series (receipt-voucher-series.ts): the dialog's explicit pick wins;
    // otherwise the bank account the row will sit on after this booking (the
    // live sibling when the guard re-points a stranded row, else its own) may
    // carry its own verifikationsserie; otherwise a row whose underlag is a
    // receipt takes the receipts series when the company has one; otherwise
    // the engine falls back to the per-source-type default.
    const voucherSeries = (
      await firstVoucherSeries({
        explicit: validation.data.voucher_series,
        bankAccount: () =>
          resolveCashAccountVoucherSeries(
            supabase,
            companyId,
            repointCashAccountId ?? (transaction as Transaction).cash_account_id,
          ),
        receipt: () => resolveReceiptVoucherSeries(supabase, companyId, { transactionId: id }),
      })
    )?.series

    const settlementAccount = await resolveSettlementAccount(
      supabase, companyId, repointCashAccountId ?? transaction.cash_account_id, log, transaction.currency,
    )

    // The commit trigger refuses a bank line on the wrong side with a bare
    // name; say which account and which side while no draft exists yet.
    if (!booksBankLineInBankDirection(lines, settlementAccount, transaction.amount)) {
      const withdrawal = transaction.amount < 0
      const amount = formatCurrency(Math.abs(transaction.amount), transaction.currency)
      return errorResponseFromCode('TRANSACTION_BOOK_BANK_LINE_DIRECTION', log, {
        requestId,
        messageSv: withdrawal
          ? `Transaktionen är ett uttag på ${amount} från bankkontot, så konto ${settlementAccount} ska stå i kredit. Lägg beloppet i kredit på ${settlementAccount}, eller kontrollera transaktionen om pengarna i själva verket kom in på kontot.`
          : `Transaktionen är en insättning på ${amount} till bankkontot, så konto ${settlementAccount} ska stå i debet. Lägg beloppet i debet på ${settlementAccount}, eller kontrollera transaktionen om pengarna i själva verket gick ut från kontot.`,
        messageEn: withdrawal
          ? `The transaction is a withdrawal of ${amount} from the bank account, so account ${settlementAccount} must be credited. Credit ${settlementAccount}, or check the transaction if the money in fact came into the account.`
          : `The transaction is a deposit of ${amount} into the bank account, so account ${settlementAccount} must be debited. Debit ${settlementAccount}, or check the transaction if the money in fact left the account.`,
        details: { settlement_account: settlementAccount, required_side: withdrawal ? 'credit' : 'debit' },
      })
    }
    checks.push(passed('bank_line_direction'))

    // A foreign row with no SEK value: the dialog prefills its foreign amount
    // as kronor when the rate is missing, and the lines are posted as they
    // come. Refuse that signature before any draft; kronor typed from the
    // bank statement still book (accounted#58).
    if (booksForeignAmountAsKronor(lines, settlementAccount, transaction)) {
      const amount = formatCurrency(Math.abs(transaction.amount), transaction.currency)
      return errorResponseFromCode('TX_MISSING_SEK_VALUE', log, {
        requestId,
        messageSv: `Transaktionen är på ${amount} men saknar SEK-belopp och växelkurs, och bankraden på konto ${settlementAccount} står på beloppet i ${transaction.currency} som om det vore kronor. Ange beloppet i kronor enligt kontoutdraget, eller hämta växelkursen för transaktionsdatumet och försök igen.`,
        messageEn: `The transaction is ${amount} but has neither a SEK amount nor an exchange rate, and the bank line on account ${settlementAccount} carries the ${transaction.currency} amount as if it were SEK. Enter the SEK amount from the bank statement, or fetch the exchange rate for the transaction date and retry.`,
        details: { currency: transaction.currency, settlement_account: settlementAccount },
      })
    }

    // The lines are the person's own: the booking-time VAT and revenue
    // warnings apply (lib/bookkeeping/voucher-warnings-guard.ts). Duplicates
    // are this door's own guard above, so only the plausibility half runs,
    // and the row's underlag booked already from another copy of it
    // (lib/operations/booked-invoice-warning.ts), which that guard cannot see:
    // on any other verifikat than the one the person just went past there.
    const dismissedEntryId = duplicateVerdict.kind === 'forced' ? duplicateVerdict.journal_entry_id : null
    const voucherGuard = await runVoucherWarningsGuard(supabase, companyId, { entry_date, description, lines }, log, {
      acknowledged: acknowledged_warnings,
      checkDuplicates: false,
      extra: await bookedInvoiceWarnings(supabase, companyId, { transactionIds: [id], lines, dismissedEntryId }, log),
    })
    if (!voucherGuard.ok) {
      return errorResponseFromCode(voucherGuard.code, log, { requestId, details: voucherGuard.details })
    }

    // What was on offer, taken before the booking.
    const suggestionSnapshot = await snapshotSuggestions(supabase, companyId, [id])

    // The storno of a verifikat this door posted and could not link to the
    // bank line: ledger.storno of the bank line, system_derived (no one chose
    // it), dated the day, while POSTING_EVENTS is on.
    const stornoEvent = () => bankLineStornoBusinessEvent(id, todayIsoStockholm(), linkBasisColumns('system_derived'))

    // The record is claimed for this row before its verifikat is written, so
    // two rows cannot both book one payout; a booking that writes no
    // verifikat lets go of it below.
    if (clearingBooking && clearing_ref) {
      let claimed: boolean
      try {
        claimed = await clearingBooking.claim(supabase, companyId, clearing_ref.ref, id)
      } catch (err) {
        log.warn('clearing claim failed', { error: err instanceof Error ? err.message : String(err) })
        return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
      }
      if (!claimed) return errorResponseFromCode('CLEARING_RECORD_TAKEN', log, { requestId, details: { clearing_ref } })
    }

    // Create the journal entry through the posting port (step 2e): it hands
    // the input to the engine unchanged and, while POSTING_EVENTS is shadow
    // or strict, records bank.categorized of the bank line first, linked to
    // the draft before a voucher number is drawn.
    let journalEntry
    try {
      journalEntry = await postingPort.postJournalEntry({
        supabase,
        companyId,
        userId: user.id,
        // The person booked this verifikat from the bank line, on their own rows.
        event: () => bankLineBookingBusinessEvent(transaction as Transaction, { linkBasis: linkBasisColumns('user_created') }),
        input: {
          fiscal_period_id,
          entry_date,
          description,
          source_type: 'bank_transaction',
          source_id: id,
          bank_booking_context: [bankBookingContext(transaction, settlementAccount, repointCashAccountId)],
          lines,
          ...(voucherSeries ? { voucher_series: voucherSeries } : {}),
        },
        // The voucher carries the rules its decision was made under.
        rubricVersion: suggestionSnapshot.ruleVersion,
      })
    } catch (err) {
      if (clearingBooking && clearing_ref) {
        await clearingBooking.release(supabase, companyId, clearing_ref.ref, id).catch((releaseErr: unknown) =>
          log.warn('failed to release the clearing record (it stays claimed)', {
            error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
          }),
        )
      }
      const typed = bookkeepingErrorResponse(err)
      if (typed) return typed
      // Untyped errors map to Swedish via getErrorMessage: the raw message is
      // logged here and must never reach the user verbatim (issue #337).
      log.error('failed to create journal entry on book', err as Error)
      return NextResponse.json(
        { error: getErrorMessage(err, { context: 'transaction' }) },
        { status: 400 }
      )
    }
    await recordVoucherWarningsAcknowledged({
      companyId,
      userId: user.id,
      journalEntryId: journalEntry.id,
      warnings: voucherGuard.acknowledged,
      door: 'bank_row_booking',
      log,
    })

    // Link transaction to the journal entry. CAS on the pointer value read
    // above (NULL, or a stale pointer at a reversed verifikat), like the
    // categorize core: a concurrent booking that changed it wins.
    const linkTransaction = async () => {
      const linkQuery = supabase
        .from('transactions')
        .update({
          journal_entry_id: journalEntry.id,
          is_business: true,
          is_ignored: false,
          category: 'uncategorized',
          ...(repointCashAccountId ? { cash_account_id: repointCashAccountId } : {}),
          // The person booked this verifikat from the bank line.
          ...linkBasisColumns('user_created'),
        })
        .eq('id', id)
        .eq('company_id', companyId)
      return await (transaction.journal_entry_id
        ? linkQuery.eq('journal_entry_id', transaction.journal_entry_id)
        : linkQuery.is('journal_entry_id', null)
      ).select('*')
    }
    // The link's guard refuses with CASH_ACCOUNT_OPERATION_BUSY while another
    // booking of the company is being numbered, and changes nothing: tried
    // again before the posted verifikat is given up, as categorize does. A
    // storno refused by the same lock left the verifikat posted beside a row
    // that still read open, which the person then booked again (#203).
    const { data: updateResult, error: updateError } = await retryWhileCashAccountBusy(
      linkTransaction,
      (outcome) => isCashAccountBusy(outcome.error),
    )

    // A verifikat whose storno did not go through still books the row's event:
    // said so, never answered as a plain race or a retry.
    const orphanStandsResponse = () =>
      errorResponseFromCode('VOUCHER_POSTED_NOT_LINKED', log, {
        requestId,
        details: { journal_entry_id: journalEntry.id, transaction_id: id },
      })

    if (updateError) {
      const storno = await reverseOrphanedJournalEntry(
        supabase,
        companyId,
        user.id,
        journalEntry.id,
        'Bokföringsverifikation utan transaktionskoppling; den kunde inte återföras automatiskt. Stäm av den för hand.',
        stornoEvent,
      )
      if (clearingBooking && clearing_ref) {
        await releaseClearingAfterOrphan(supabase, companyId, clearingBooking, clearing_ref, id, journalEntry.id, log)
      }
      if (storno === 'stands') return orphanStandsResponse()
      return errorResponse(updateError, log, { requestId })
    }

    if (!updateResult || updateResult.length === 0) {
      // CAS guard: another request linked this transaction after our read. The
      // posted orphan is immutable, so compensate through the engine with a
      // storno entry instead of overwriting the winning journal entry link.
      const storno = await reverseOrphanedJournalEntry(
        supabase,
        companyId,
        user.id,
        journalEntry.id,
        'Bokföringsverifikation utan transaktionskoppling; den kunde inte återföras automatiskt. Stäm av den för hand.',
        stornoEvent,
      )
      if (clearingBooking && clearing_ref) {
        await releaseClearingAfterOrphan(supabase, companyId, clearingBooking, clearing_ref, id, journalEntry.id, log)
      }
      if (storno === 'stands') return orphanStandsResponse()
      return errorResponseFromCode('TX_CATEGORIZE_RACE', log, { requestId })
    }

    const updatedTransaction = updateResult[0] as Transaction

    // A hunt- or hand-matched inbox item is consumed by this booking even
    // though the dialog never saw it: link its underlag to the verifikat and
    // stamp it so it leaves the active inbox (best-effort, logged inside).
    await recordDecisions(suggestionSnapshot, [{
      transactionId: id,
      final: finalFromLines(journalEntry.id, linesOf(journalEntry), [settlementAccount]),
      checks,
    }], user.id)

    await propagateUnderlagForBookedTransaction(supabase, companyId, id, journalEntry.id)

    // The record now points at this verifikat, which also gets its underlag
    // (a payout's specification). Never fails the booking.
    if (clearingBooking && clearing_ref) {
      await settleClearing(supabase, companyId, user.id, clearingBooking, clearing_ref, id, journalEntry.id, log)
    }

    await Promise.all([
      // A typed line on another bank-fed account (a transfer to the savings
      // account) meets that account's open row. Best-effort.
      linkOtherAccountRows(
        supabase,
        companyId,
        user.id,
        { journalEntryId: journalEntry.id, entryDate: journalEntry.entry_date, lines },
        [settlementAccount],
        log,
      ),
      // What the person typed is the proposal for the counterparty's next row,
      // as after a categorize booking (crm#3127). A clearing booking teaches
      // nothing: its lines are one payout's. Before the answer, so an undo
      // always finds what this booking taught; never fails the booking.
      clearingBooking ? null : learnFromBankLink(supabase, companyId, { transactionId: id, journalEntryId: journalEntry.id }, 'explicit'),
    ])

    // Emit event (non-blocking)
    try {
      await eventBus.emit({
        type: 'transaction.categorized',
        payload: {
          transaction: updatedTransaction,
          account: lines[0]?.account_number || '',
          taxCode: '',
          userId: user.id,
          companyId,
        },
      })
    } catch {
      // Non-critical
    }

    return NextResponse.json({
      data: journalEntry,
      journal_entry_id: journalEntry.id,
      success: true,
      ...duplicateCheckWarnings(checks),
    })
  },
  { requireWrite: true },
)
