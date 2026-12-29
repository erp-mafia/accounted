/**
 * Book an invoice-inbox item straight to a verifikat ("Bokför direkt"): the
 * underlag booked on the person's own lines, optionally against a bank row,
 * with no supplier invoice in between. For kontantmetoden companies, ad-hoc
 * receipts, a private outlay, and the Inkorg's one click for a purchase paid
 * at purchase (lib/operations/inkorg-book.ts). The source document is
 * attached to the new entry (BFL 5 kap 6 §).
 *
 * One implementation behind the invoice-inbox extension route
 * (POST /api/extensions/ext/invoice-inbox/items/:id/book-direct) and the
 * Inkorg's POST /api/inkorg/items/:id/book. Core never imports the
 * extension, so the rules live here and the extension calls them:
 *   - an item already registered or booked is refused, and so is one whose
 *     other half of the purchase is booked (the pair guard);
 *   - a bank row named, or the item's matched row, must be unbooked; a
 *     foreign document's total is never booked as kronor, and what was bought
 *     never on the account that paid it alone (./inbox-paying-account.ts);
 *   - the verifikat posts through the posting port, then the bank row and
 *     the item are claimed for it by compare-and-set (a lost race is
 *     reversed with a storno), the document is linked, the decision logged,
 *     and the receipt the invoice came with follows it onto the booking;
 *   - booked with no bank row, the verifikat meets an open row it books, as
 *     every typed verifikat does; booked against a bank row, its lines on
 *     other bank-fed accounts meet those accounts' open rows, as on every
 *     booking of a bank row (lib/reconciliation/voucher-bank-link.ts).
 *
 * Failures answer the response the door has always answered (their shapes
 * predate the error envelope for some), so both doors return it as is.
 */
import { NextResponse } from 'next/server'
import type { z } from 'zod'
import type { BookInboxItemDirectlySchema } from '@/lib/api/schemas'
import { bankBookingContext } from '@/lib/bookkeeping/bank-booking-context'
import {
  bankLineBookingBusinessEvent,
  inboxItemBookingBusinessEvent,
  ownRowsStornoBusinessEvent,
} from '@/lib/bookkeeping/bank-line-business-events'
import { bookDirectDocumentCurrency, bookDirectFxRefusal } from '@/lib/bookkeeping/book-direct-prefill'
import { refuseImportVatWithoutBase } from '@/lib/bookkeeping/import-vat-base'
import { recordVoucherWarningsAcknowledged, runVoucherWarningsGuard } from '@/lib/bookkeeping/voucher-warnings-guard'
import { foreignSellerVoucherWarnings } from '@/lib/vat/voucher-foreign-seller-warning'
import { ownInvoiceTwinWarnings } from '@/lib/inkorg/own-sale-twin'
import { reverseOrphanedJournalEntry } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { isCashAccountBusy, retryWhileCashAccountBusy } from '@/lib/bookkeeping/cash-account-busy'
import { bookkeepingErrorResponse } from '@/lib/bookkeeping/errors'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { resolveCashAccountVoucherSeries } from '@/lib/bookkeeping/cash-account-voucher-series'
import { firstVoucherSeries, resolveReceiptVoucherSeries } from '@/lib/bookkeeping/receipt-voucher-series'
import { linkBookedUnderlag } from '@/lib/documents/link-document'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { renderChannelContextNotes } from '@/lib/documents/channel-context-notes'
import { bankMatchLinkEvidence, type BankMatchItemRow } from '@/lib/documents/inbox-bank-match'
import { claimInboxItemOrReverseEntry } from '@/lib/documents/inbox-item-claim'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { INBOX_ITEM_DOCUMENT_HOLD, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { linkBasisColumns } from '@/lib/links/stamp'
import { createLogger } from '@/lib/logger'
import { postingPort } from '@/lib/posting/port'
import { linkOpenBankRowsToVoucher, linkOtherAccountRows } from '@/lib/reconciliation/voucher-bank-link'
import { passed, type DecisionCheck } from '@/lib/suggestion-log/checks'
import { recordInboxDecision, snapshotInboxExtraction } from '@/lib/suggestion-log/inbox'
import { bookedTotals } from '@/lib/suggestion-log/inbox-classify'
import { finalFromLines, linesOf, recordDecisions, snapshotSuggestions } from '@/lib/suggestion-log/record'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { bankRowRefusalCode, decideBankRowRebooking } from '@/lib/transactions/is-booked'
import type { InboxChannelContext, JournalEntry, Transaction } from '@/types'
import { bookedInvoiceWarnings } from './booked-invoice-warning'
import { followPairedReceipt } from './inbox-companion'
import { refuseWhenPairBooked } from './inbox-pair-guard'
import { refuseOnPayingAccount } from './inbox-paying-account'
import type { OperationContext } from './types'

export type BookInboxItemDirectlyInput = z.infer<typeof BookInboxItemDirectlySchema>

export interface BookDirectContext extends OperationContext {
  requestId?: string
}

export type BookDirectOutcome =
  | { ok: true; journalEntry: JournalEntry; transactionId: string | null }
  | { ok: false; response: NextResponse }

function refused(response: NextResponse): BookDirectOutcome {
  return { ok: false, response }
}

export async function bookInboxItemDirectly(
  ctx: BookDirectContext,
  id: string,
  body: BookInboxItemDirectlyInput,
): Promise<BookDirectOutcome> {
  const { data: item, error: fetchError } = await ctx.supabase
    .from('invoice_inbox_items')
    .select(`id, document_id, status, created_supplier_invoice_id, created_journal_entry_id, matched_transaction_id, correlation_id, channel_context, extracted_data, bank_match_transaction_id, bank_match_basis, ${INBOX_ITEM_DOCUMENT_HOLD}`)
    .eq('id', id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()

  // 22P02: an id that is not a UUID names no item, answered 404 below.
  if (fetchError && fetchError.code !== '22P02') {
    // Surface the real DB error instead of masking as 404. Common cause:
    // the migration adding `created_journal_entry_id` hasn't been
    // applied to this database (e.g. local dev DB lagging staging).
    ctx.log.error('[invoice-inbox/book-direct] Item lookup failed', fetchError)
    return refused(NextResponse.json(
      { error: `Kunde inte slå upp posten: ${fetchError.message}` },
      { status: 500 }
    ))
  }
  if (!item) {
    return refused(NextResponse.json({ error: 'Inbox item not found' }, { status: 404 }))
  }
  if (item.created_supplier_invoice_id) {
    return refused(NextResponse.json(
      { error: 'Posten är redan kopplad till en leverantörsfaktura.' },
      { status: 409 }
    ))
  }
  if (item.created_journal_entry_id) {
    return refused(NextResponse.json(
      { error: 'Posten är redan bokförd.' },
      { status: 409 }
    ))
  }
  // No stamp, and a live verifikat holds the document: the purchase is booked.
  const heldBy = withDocumentHold(item as DocumentHoldRow).document_journal_entry_id
  if (heldBy) {
    return refused(errorResponseFromCode('INBOX_ITEM_ALREADY_BOOKED', ctx.log, {
      requestId: ctx.requestId,
      details: { inbox_item_id: id, journal_entry_id: heldBy },
    }))
  }
  // The other half of this purchase (the invoice or the receipt it came
  // with) is booked already: refused before anything is posted, naming
  // that verifikat, so the purchase is never booked twice.
  const pairBooked = await refuseWhenPairBooked(ctx.supabase, ctx.companyId, item.id)
  if (pairBooked) {
    return refused(errorResponseFromCode(pairBooked.code, ctx.log, {
      requestId: ctx.requestId,
      details: pairBooked.details,
      messageSv: pairBooked.messageSv,
      messageEn: pairBooked.messageEn,
    }))
  }

  // If a transaction is provided, validate it before booking.
  let transaction: Pick<Transaction, 'id' | 'journal_entry_id' | 'cash_account_id' | 'date' | 'amount' | 'currency' | 'amount_sek' | 'exchange_rate'> | null = null
  const sourceTransactionId = body.transaction_id ?? item.matched_transaction_id
  if (sourceTransactionId) {
    const { data: tx, error: txError } = await ctx.supabase
      .from('transactions')
      .select('id, journal_entry_id, reconciliation_method, is_ignored, cash_account_id, date, amount, currency, amount_sek, exchange_rate, transaction_voucher_links(journal_entry_id, role)')
      .eq('id', sourceTransactionId)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (txError || !tx) {
      return refused(NextResponse.json({ error: 'Transaktion hittades inte' }, { status: 404 }))
    }
    // The booking doors' shared answer: the pointer OR a bank_line voucher
    // link naming a posted verifikat (a bulk-booked or split row has a
    // NULL pointer). A stale pointer at a reversed verifikat does not
    // block; the locked link below replaces exactly that observed value. An
    // ignored row is refused before the verifikat posts: the link would fail
    // on the row's CHECK and the verifikat would need a storno.
    const rebooking = await decideBankRowRebooking(ctx.supabase, ctx.companyId, tx, { replace: false })
    if (rebooking.outcome === 'refuse') {
      return refused(errorResponseFromCode(bankRowRefusalCode(rebooking, 'TRANSACTION_ALREADY_CATEGORIZED'), ctx.log, {
        requestId: ctx.requestId,
        details: { journal_entry_id: rebooking.journalEntryId, via: rebooking.via },
      }))
    }
    transaction = tx
  }

  // A foreign-currency underlag has no kronor amount of its own, and the
  // lines arrive as bare numbers the engine stores as SEK: a receipt for
  // 100 EUR used to post as 100 kr (crm#1146). Kronor typed by hand are a
  // real booking (a receipt somebody paid privately has no bank row), so
  // only that signature is refused: a line carrying the document's
  // foreign total as its kronor amount. Same rule the dialog reads, from
  // the same module; nothing is converted here.
  const documentCurrency = bookDirectDocumentCurrency(item.extracted_data)
  const fxRefusal = bookDirectFxRefusal(item.extracted_data, transaction, body.lines)
  if (fxRefusal === 'bank_row_without_sek') {
    return refused(errorResponseFromCode('TX_MISSING_SEK_VALUE', ctx.log, {
      requestId: ctx.requestId,
      details: { currency: documentCurrency, transaction_id: transaction?.id ?? null },
    }))
  }
  if (fxRefusal === 'face_amount') {
    return refused(errorResponseFromCode('INBOX_BOOK_DIRECT_FX_FACE_AMOUNT', ctx.log, {
      requestId: ctx.requestId,
      details: { currency: documentCurrency },
      messageSv: `Beloppen är underlagets belopp i ${documentCurrency}, inte kronor. Ange beloppen i kronor, eller välj banktransaktionen som betalade underlaget. Är valutan fel rättar du den på underlaget.`,
      messageEn: `The amounts are the document's amounts in ${documentCurrency}, not SEK. Enter the amounts in SEK, or pick the bank transaction that paid the document. If the currency is wrong, correct it on the document.`,
    }))
  }

  const onPayingAccount = refuseOnPayingAccount(body.lines)
  if (onPayingAccount) {
    return refused(errorResponseFromCode(onPayingAccount.code, ctx.log, { requestId: ctx.requestId, details: onPayingAccount.details }))
  }

  // Importmoms with no ruta 50 line, as a company's own mall books it when
  // its fiktiv moms sits on 2615 (#83): refused before anything is posted.
  const importVat = await refuseImportVatWithoutBase(ctx.supabase, ctx.companyId, body.lines)
  if (importVat) {
    return refused(errorResponseFromCode(importVat.code, ctx.log, {
      requestId: ctx.requestId,
      details: importVat.details,
      messageSv: importVat.messageSv,
      messageEn: importVat.messageEn,
    }))
  }

  // The person's own lines: the booking-time VAT, revenue and duplicate
  // warnings apply, confirmed through acknowledged_warnings
  // (lib/bookkeeping/voucher-warnings-guard.ts), and so does the item's
  // seller abroad against the lines (no reverse charge, or the wrong box).
  const reading = (item as { extracted_data?: unknown }).extracted_data ?? null
  const foreignSeller = reading
    ? await foreignSellerVoucherWarnings(ctx.supabase, ctx.companyId, body.lines, [reading], ctx.log)
    : []
  // The company's own invoice, already in Försäljning: its sale is booked there (lib/inkorg/own-sale-twin.ts).
  const ownInvoiceTwin = reading ? await ownInvoiceTwinWarnings(ctx.supabase, ctx.companyId, reading, ctx.log) : []
  // The same invoice or receipt, booked already from another copy of it (./booked-invoice-warning.ts).
  const bookedInvoice = await bookedInvoiceWarnings(
    ctx.supabase,
    ctx.companyId,
    { inboxItemId: item.id, transactionIds: transaction ? [transaction.id] : [], lines: body.lines },
    ctx.log,
  )
  const extra = [...foreignSeller, ...ownInvoiceTwin, ...bookedInvoice]
  const voucherGuard = await runVoucherWarningsGuard(ctx.supabase, ctx.companyId, body, ctx.log, {
    acknowledged: body.acknowledged_warnings,
    ...(extra.length > 0 ? { extra } : {}),
  })
  if (!voucherGuard.ok) {
    return refused(errorResponseFromCode(voucherGuard.code, ctx.log, { requestId: ctx.requestId, details: voucherGuard.details }))
  }

  // WhatsApp-sourced items: when the request carries NO notes field at
  // all, default to the rendered chat context (representation deltagare
  // + syfte, sender note) so the audit text reaches the verifikat even
  // through clients that never saw the chat (MCP, older UI).
  //
  // Presence decides, not truthiness: `notes: ""` is the UI saying the
  // user emptied the field, and resurrecting the prefill there would
  // write text onto an immutable verifikat against an explicit user
  // action (removable only via rättelse). So an empty string clears,
  // and only an absent field defaults. The caption is excluded: this
  // path can run without a human ever seeing the string.
  const effectiveNotes =
    body.notes === undefined
      ? renderChannelContextNotes(
          (item as { channel_context?: InboxChannelContext | null }).channel_context,
        ) ?? undefined
      : body.notes.trim() || undefined

  // What was on offer, taken before booking: the model's reading of
  // the underlag, and the bank line's suggestions when one is booked.
  const extractionSnapshot = await snapshotInboxExtraction(ctx.supabase, ctx.companyId, item)
  const settledTransactionId = transaction?.id ?? item.matched_transaction_id ?? null
  const bankSnapshot = settledTransactionId
    ? await snapshotSuggestions(ctx.supabase, ctx.companyId, [settledTransactionId])
    : null

  // Create the journal entry through the posting port (step 2e), which
  // hands the input to the engine unchanged. Source-tracks back to the
  // inbox item so the audit trail is preserved even when no transaction
  // is involved. While POSTING_EVENTS is on, the event its source type
  // names is recorded first and linked to the draft before a voucher
  // number is drawn: bank.categorized of the bank line the person
  // named, else purchase.document_booked of the inbox item; booked from
  // this underlag by the person (user_created).
  const stornoSubject = body.transaction_id
    ? ({ type: 'transaction', id: transaction!.id } as const)
    : ({ type: 'inbox_item', id: item.id } as const)
  let journalEntry
  // The bank row's own ledger account: the booking context names it, and the
  // row holds the verifikat's line on it once claimed below.
  let settlementAccount: string | null = null
  // A receipt takes the receipts series when the company has one, behind the
  // bank account's own series when booked against a bank row
  // (receipt-voucher-series.ts). Anything else posts on its type's series as
  // it always has: this door names no series unless the receipt rule applies.
  const receiptSeries = await resolveReceiptVoucherSeries(ctx.supabase, ctx.companyId, {
    inboxItemIds: [item.id],
    transactionId: transaction?.id ?? null,
  })
  const voucherSeries = receiptSeries
    ? (
        await firstVoucherSeries({
          bankAccount: transaction
            ? () => resolveCashAccountVoucherSeries(ctx.supabase, ctx.companyId, transaction!.cash_account_id)
            : undefined,
          receipt: async () => receiptSeries,
        })
      )?.series
    : undefined
  try {
    if (transaction) {
      settlementAccount = await resolveSettlementAccount(ctx.supabase, ctx.companyId, transaction.cash_account_id,
        createLogger('invoice-inbox.book-direct'), transaction.currency)
    }
    journalEntry = await postingPort.postJournalEntry({
      supabase: ctx.supabase,
      companyId: ctx.companyId,
      userId: ctx.userId,
      event: () => {
        const context = {
          linkBasis: linkBasisColumns('user_created'),
          inboxItemId: item.id,
          documentId: item.document_id ?? null,
        }
        return body.transaction_id
          ? bankLineBookingBusinessEvent(transaction!, context)
          : inboxItemBookingBusinessEvent(item.id, body.entry_date, context)
      },
      input: {
        fiscal_period_id: body.fiscal_period_id,
        entry_date: body.entry_date,
        description: body.description,
        source_type: body.transaction_id ? 'bank_transaction' : 'inbox_item',
        source_id: body.transaction_id ? transaction!.id : item.id,
        ...(transaction && settlementAccount
          ? { bank_booking_context: [bankBookingContext(transaction, settlementAccount)] }
          : {}),
        notes: effectiveNotes,
        lines: body.lines,
        ...(voucherSeries ? { voucher_series: voucherSeries } : {}),
      },
    })
  } catch (err) {
    const typed = bookkeepingErrorResponse(err)
    if (typed) return refused(typed)
    return refused(NextResponse.json(
      { error: err instanceof Error ? err.message : 'Kunde inte skapa verifikation' },
      { status: 400 }
    ))
  }
  await recordVoucherWarningsAcknowledged({
    companyId: ctx.companyId,
    userId: ctx.userId,
    journalEntryId: journalEntry.id,
    warnings: voucherGuard.acknowledged,
    door: 'inbox_book_direct',
    log: ctx.log,
  })

  // The transaction this verifikat settles: the one the caller named, or
  // the one the item was already matched to. Preserving the match without
  // booking it was half a fix, and the worse half: the item then looked
  // resolved while the bank line stayed open forever. Both are read and
  // checked above, so `transaction` is set whenever there is one.
  const bookedTransactionId = transaction?.id ?? null
  // Booking the bank row match on arrival proposed for this item: its
  // links keep the rule that proposed the pair as evidence.
  const proposalEvidence = bankMatchLinkEvidence(item as BankMatchItemRow, bookedTransactionId)

  // A verifikat that could not be tied to the item or the bank row and still
  // stands: said so, never answered as a plain race, which reads as nothing
  // booked and invites a second verifikat.
  const entryStandsResponse = () =>
    errorResponseFromCode('VOUCHER_POSTED_NOT_LINKED', ctx.log, {
      requestId: ctx.requestId,
      details: { journal_entry_id: journalEntry.id, inbox_item_id: id },
    })

  if (transaction) {
    // CAS on the pointer value read above (NULL, or a stale pointer at a
    // reversed verifikat), like the manual book route: a concurrent
    // booking that changed it wins. The losing verifikat is posted and
    // immutable, so it is reversed through the storno service.
    const bankRow = transaction
    const bookedEntryId = journalEntry.id
    const claimBankRow = async () => {
      const linkQuery = ctx.supabase
        .from('transactions')
        .update({
          journal_entry_id: bookedEntryId,
          is_business: true,
          category: 'uncategorized',
          // The verifikat was booked for this bank row from the document.
          ...linkBasisColumns('user_created', proposalEvidence),
        })
        .eq('id', bankRow.id)
        .eq('company_id', ctx.companyId)
      return await (bankRow.journal_entry_id
        ? linkQuery.eq('journal_entry_id', bankRow.journal_entry_id)
        : linkQuery.is('journal_entry_id', null)
      ).select('id')
    }
    // The claim's guard refuses with CASH_ACCOUNT_OPERATION_BUSY while another
    // booking of the company is being numbered (cash-account-busy.ts). Nothing
    // was written then and the verifikat is already posted, so the claim is
    // tried again, as categorize does, before the verifikat is given up: a
    // storno that hit the same lock left it posted beside an open row (#205).
    const { data: linkedRows, error: txUpdateError } = await retryWhileCashAccountBusy(
      claimBankRow,
      (outcome) => isCashAccountBusy(outcome.error),
    )

    if (txUpdateError || !linkedRows || linkedRows.length === 0) {
      const storno = await reverseOrphanedJournalEntry(
        ctx.supabase,
        ctx.companyId,
        ctx.userId,
        journalEntry.id,
        'Bokföringsverifikation utan transaktionskoppling; den kunde inte återföras automatiskt. Stäm av den för hand.',
        // ledger.storno of the verifikat's own record, system_derived
        // (no one chose it), dated the day, while POSTING_EVENTS is on.
        () => ownRowsStornoBusinessEvent(stornoSubject, todayIsoStockholm(), linkBasisColumns('system_derived')),
      )
      if (storno === 'stands') return refused(entryStandsResponse())
      if (txUpdateError) return refused(errorResponse(txUpdateError, ctx.log, { requestId: ctx.requestId }))
      return refused(errorResponseFromCode('TX_CATEGORIZE_RACE', ctx.log, { requestId: ctx.requestId }))
    }
  }

  // Claim the item for this verifikat (accounted#14). The read above is
  // a fast refusal only: two calls for an item without a bank row (a
  // double click, a retry, an agent and a person) both passed it and
  // both posted. The compare-and-set lets exactly one keep its
  // verifikat; the loser's is reversed (storno), which also releases a
  // bank row it linked above. It runs before the document link so a
  // loser never moves the underlag onto its reversed verifikat. The
  // status column is intentionally left at 'received': terminal state
  // is encoded via created_journal_entry_id / matched_transaction_id
  // (see migration 20260504180000_invoice_inbox_remove_ai_columns).
  // matched_transaction_id keeps the existing match when the caller
  // sent no transaction_id: overwriting with null let a caller that
  // merely forgot the field silently unpick a match somebody had
  // already made, and left the bank line unbooked with nothing on
  // screen saying so.
  const claim = await claimInboxItemOrReverseEntry(
    ctx.supabase,
    ctx.companyId,
    ctx.userId,
    id,
    journalEntry.id,
    {
      also: { matched_transaction_id: bookedTransactionId },
      // A lost claim's storno, as the bank line's above.
      stornoEvent: () => ownRowsStornoBusinessEvent(stornoSubject, todayIsoStockholm(), linkBasisColumns('system_derived')),
    },
  )
  if (claim.status !== 'claimed' && claim.entryStands) return refused(entryStandsResponse())
  if (claim.status === 'taken') {
    return refused(errorResponseFromCode('INBOX_ITEM_ALREADY_BOOKED', ctx.log, {
      requestId: ctx.requestId,
      details: { inbox_item_id: id },
    }))
  }
  if (claim.status !== 'claimed') {
    return refused(errorResponse(claim.error, ctx.log, { requestId: ctx.requestId }))
  }

  // Link the source document to the new entry. Best-effort: the
  // entry itself is already posted; surfacing the failure shouldn't
  // roll it back, but log so support can re-link manually.
  if (item.document_id) {
    try {
      await linkBookedUnderlag(
        ctx.supabase,
        ctx.companyId,
        item.document_id,
        journalEntry.id,
        // The verifikat was booked from this document.
        linkBasisColumns('user_created', proposalEvidence)
      )
    } catch (err) {
      ctx.log.error('[invoice-inbox/book-direct] Document link failed', err)
    }
  }

  // The bank row's own underlag, as on every booking of a row: its pinned
  // document and any other item matched to it. Never throws.
  if (transaction) {
    await propagateUnderlagForBookedTransaction(ctx.supabase, ctx.companyId, transaction.id, journalEntry.id)
  }

  // The guards this booking ran: the item and its bank row unbooked,
  // and no foreign total booked as kronor.
  const checks: DecisionCheck[] = [passed('already_booked'), passed('currency')]
  const postedLines = linesOf(journalEntry)
  await recordInboxDecision(extractionSnapshot, {
    journal_entry_id: journalEntry.id,
    fields: bookedTotals(postedLines),
    lines: postedLines,
  }, ctx.userId, checks)
  if (bankSnapshot && bookedTransactionId) {
    await recordDecisions(bankSnapshot, [{
      transactionId: bookedTransactionId,
      final: finalFromLines(journalEntry.id, postedLines),
      checks,
    }], ctx.userId)
  }

  // The receipt this invoice came with as one purchase follows it onto
  // this booking, here on the server, so no surface (a closed tab, the
  // Underlag workspace, a client that never asks) leaves it in the
  // inbox to be booked a second time. Best effort and idempotent: the
  // Inkorg's own follow-up call then answers already_done.
  await followPairedReceipt(ctx, id)

  // Booked on the person's own lines with no bank row named or matched: the
  // verifikat can still book a bank movement whose row is in already (a card
  // receipt paid from 1930 the bank feed brought in last week). It meets that
  // row as every typed verifikat does (lib/reconciliation/voucher-bank-link.ts):
  // an exact, unrivalled pair links, a near date becomes a suggestion. Last,
  // once the claim above is won: a verifikat reversed for a lost claim never
  // takes a row. Booked against a row, claimed above: that row holds the line
  // on its own account, and a line on another bank-fed account (the other leg
  // of a transfer between own accounts, a card bill) meets that account's open
  // row, as on every booking of a bank row (linkOtherAccountRows), so the
  // transfer is not booked a second time from its other row.
  if (!transaction) {
    await linkOpenBankRowsToVoucher(
      ctx.supabase,
      ctx.companyId,
      ctx.userId,
      { journalEntryId: journalEntry.id, entryDate: body.entry_date, lines: body.lines },
      ctx.log,
    )
  } else if (settlementAccount) {
    await linkOtherAccountRows(
      ctx.supabase,
      ctx.companyId,
      ctx.userId,
      { journalEntryId: journalEntry.id, entryDate: body.entry_date, lines: body.lines },
      [settlementAccount],
      ctx.log,
    )
  }

  // The engine already emits journal_entry.committed: no need to
  // re-emit. Transaction categorization is implicit: the entry is
  // already source-linked to the transaction via source_type.

  return { ok: true, journalEntry, transactionId: transaction?.id ?? null }
}
