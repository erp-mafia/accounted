/**
 * Supplier-invoice actions outside the booking verbs: delete an unbooked
 * invoice, undo a credit ("Ångra kreditering"), and the "inlagd i banken"
 * mark. One implementation behind the dashboard routes
 * (/api/supplier-invoices/[id] DELETE, /uncredit, /bank-entered) and the v1
 * operations and MCP tools (lib/operations/supplier-invoice-actions.ts), so
 * every door applies the same rules:
 *
 * Delete:
 *   - never a credit note: deleting only the row would orphan its posted
 *     reversal verifikat; the original's "Ångra kreditering" is the path;
 *   - only unsettled, unpaid states (registered, approved, overdue);
 *   - never an invoice with a registration verifikat, a payment row, an
 *     accrual schedule, a year-end carry or a set-off (even stornoed), a
 *     payment-batch row or payment match history (each lookup fails CLOSED:
 *     a read error blocks the delete instead of reading as "none"); every
 *     table that would refuse the DELETE is asked before the first write, so
 *     a refusal never leaves the unsent payment drafts deleted;
 *   - one statement removes the invoice, its rows going with it (ON DELETE
 *     CASCADE), so a delete the database refuses leaves the invoice whole;
 *   - a posted verifikat is never deleted here: a booked invoice is withdrawn
 *     with a credit note (BFL 5 kap 5 §).
 *
 * Uncredit:
 *   - only from the original: a credit note's own id is refused, whatever
 *     its status (it rests at 'credited' too, so the status alone cannot
 *     tell the two apart);
 *   - never once the underlag the credit released was registered again on a
 *     live invoice (released-underlag.ts): the purchase would be booked twice;
 *   - the credit's standing verifikat (the credit note's own, or the
 *     rättelse of it: liveEntryOf) is cancelled with a storno (reverseEntry,
 *     through the posting port), never edited or deleted; a credit with no
 *     standing verifikat (stornoed by hand, never posted) needs none and the
 *     row cleanup continues;
 *   - the credit note row is kept and marked 'reversed' (BFL 7 kap retention,
 *     unbroken ankomstnummer series, sambandskravet);
 *   - the original's status and remaining amount are recomputed from its
 *     payments; an invoice that is not credited is an idempotent no-op;
 *   - the periodiseringar the credit ended are planned again, the months that
 *     have begun booked at once (accruals/supplier-invoice-plans.ts).
 *
 * Bank-entered:
 *   - a mark, not a payment: it books nothing and moves no amount or status;
 *   - setting it needs an unpaid, payable invoice (compare-and-set on the
 *     eligibility read), clearing it is allowed in any status.
 *
 * A dry run reads and checks; it writes nothing (it is also the MCP staging
 * preview).
 */
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import type { SupplierInvoice, SupplierInvoicePayment } from '@/types'
import { roundOre } from '@/lib/money'
import { eventBus } from '@/lib/events'
import { planSupplierInvoiceAgain } from '@/lib/bookkeeping/accruals/supplier-invoice-plans'
import { supplierInvoiceStornoBusinessEvent } from '@/lib/bookkeeping/supplier-invoice-business-events'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingPort } from '@/lib/posting/port'
import {
  CannotReverseNonPostedError,
  EntryAlreadyReversedError,
  isBookkeepingError,
} from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { liveEntryOf } from '@/lib/core/bookkeeping/correction-chain'
import { createServiceClient } from '@/lib/supabase/server'
import { findSignedBankPayment, signedBankPaymentDetails } from '@/lib/payments/orders/signed-payment'
import { loadOpenProviderHandoffs, wasHandedToProvider } from '@/lib/payments/provider-handoffs'
import {
  canMarkSupplierInvoiceBankEntered,
  payableSupplierInvoiceStatuses,
  resolveUnsettledStatus,
} from '@/lib/supplier-invoices/lifecycle'
import { loadAttestPolicyOn } from '@/lib/supplier-invoices/attest-policy-read'
import { registeredAgainAs, type UnderlagHolder } from '@/lib/supplier-invoices/released-underlag'
import { findStandingRegistration } from '@/lib/supplier-invoices/standing-registration'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

const NOT_FOUND: Failure = { ok: false, code: 'SI_NOT_FOUND' }

function failed(error: unknown): Failure {
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

/** Lifecycle labels an unbooked, unpaid invoice can carry (the overdue cron moves registered/approved to overdue). */
const DELETABLE_STATUSES = ['registered', 'approved', 'overdue'] as const

export interface DeleteSupplierInvoiceResult {
  supplier_invoice_id: string
  deleted: true
}

export async function deleteSupplierInvoice(
  ctx: OperationContext,
  supplierInvoiceId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<DeleteSupplierInvoiceResult>> {
  const { supabase, companyId, log } = ctx

  const { data: existing, error: existingError } = await supabase
    .from('supplier_invoices')
    .select('status, registration_journal_entry_id, is_credit_note, is_self_billed, arrival_number, supplier_invoice_number, total, currency')
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (existingError) return failed(existingError)
  if (!existing) return NOT_FOUND

  if (existing.is_credit_note) return { ok: false, code: 'SI_DELETE_CREDIT_NOTE' }
  // An issued self-billing invoice holds a number of our own series and a
  // document the seller may have: correct it with a credit note (crm#1367).
  if (existing.is_self_billed) return { ok: false, code: 'SI_DELETE_SELF_BILLED' }

  if (!(DELETABLE_STATUSES as readonly string[]).includes(existing.status as string)) {
    return { ok: false, code: 'SI_DELETE_INVALID_STATUS', details: { currentStatus: existing.status } }
  }

  if (existing.registration_journal_entry_id) {
    return { ok: false, code: 'SI_DELETE_HAS_BOOKING', details: { reason: 'registration_journal_entry' } }
  }

  const { data: linkedPayment, error: paymentLookupError } = await supabase
    .from('supplier_invoice_payments')
    .select('id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .limit(1)
    .maybeSingle()
  if (paymentLookupError) return failed(paymentLookupError)
  if (linkedPayment) {
    return { ok: false, code: 'SI_DELETE_HAS_BOOKING', details: { reason: 'payments', paymentId: linkedPayment.id } }
  }

  const { data: linkedSchedule, error: scheduleLookupError } = await supabase
    .from('accrual_schedules')
    .select('id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .limit(1)
    .maybeSingle()
  if (scheduleLookupError) return failed(scheduleLookupError)
  if (linkedSchedule) {
    return {
      ok: false,
      code: 'SI_DELETE_HAS_BOOKING',
      details: { reason: 'accrual_schedule', scheduleId: linkedSchedule.id },
    }
  }

  // A kontantmetod year-end carry booked the invoice at period end; a storno
  // of the carry releases registration_journal_entry_id but keeps the marker,
  // ON DELETE RESTRICT: the invoice stays the carry verifikat's underlag.
  const { data: carryMarker, error: carryLookupError } = await supabase
    .from('kontantmetod_cutoff_entries')
    .select('journal_entry_id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .limit(1)
    .maybeSingle()
  if (carryLookupError) return failed(carryLookupError)
  if (carryMarker) {
    return {
      ok: false,
      code: 'SI_DELETE_HAS_BOOKING',
      details: { reason: 'kontantmetod_carry', journalEntryId: carryMarker.journal_entry_id },
    }
  }

  // A set-off (kvittning) row outlives its storno and is never deleted
  // (counterparty_setoffs_guard), so the cascade from the invoice is refused:
  // the invoice stays the set-off verifikat's underlag.
  const { data: setoff, error: setoffLookupError } = await supabase
    .from('counterparty_setoffs')
    .select('id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .limit(1)
    .maybeSingle()
  if (setoffLookupError) return failed(setoffLookupError)
  if (setoff) {
    return { ok: false, code: 'SI_DELETE_HAS_BOOKING', details: { reason: 'setoff', setoffId: setoff.id } }
  }

  // supplier_payment_batch_items.supplier_invoice_id is ON DELETE RESTRICT:
  // the invoice DELETE would fail after the items were already deleted.
  const { data: linkedBatchItem, error: batchLookupError } = await supabase
    .from('supplier_payment_batch_items')
    .select('id, batch_id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .limit(1)
    .maybeSingle()
  if (batchLookupError) return failed(batchLookupError)
  if (linkedBatchItem) {
    return { ok: false, code: 'SI_DELETE_IN_PAYMENT_BATCH', details: { batchId: linkedBatchItem.batch_id } }
  }

  // supplier_invoice_provider_handoffs.supplier_invoice_id is ON DELETE RESTRICT
  // as well, whatever became of the hand-over.
  try {
    if (await wasHandedToProvider(supabase, companyId, supplierInvoiceId)) return { ok: false, code: 'SI_DELETE_AT_PAYMENT_PROVIDER' }
  } catch (handoffLookupError) {
    return failed(handoffLookupError)
  }

  // payment_orders.supplier_invoice_id is ON DELETE RESTRICT too. An order
  // that was ever claimed for a bank documents a payment instruction and keeps
  // the invoice; orders that never left the app (a draft, an approval, a
  // cancel, nothing sent) go with it, so a wrong invoice can still be deleted.
  // Checked before anything is deleted.
  const { data: orderRows, error: orderLookupError } = await supabase
    .from('payment_orders')
    .select('id, status, submitted_at, provider_payment_id, batch_id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
  if (orderLookupError) return failed(orderLookupError)
  const orders = (orderRows ?? []) as Array<{ id: string; status: string; submitted_at: string | null; provider_payment_id: string | null; batch_id: string | null }>
  const sentOrder = orders.find(
    (o) => o.submitted_at || o.provider_payment_id || o.batch_id || !['draft', 'approved', 'cancelled'].includes(o.status),
  )
  if (sentOrder) {
    return { ok: false, code: 'SI_DELETE_HAS_BANK_PAYMENT', details: { paymentOrderId: sentOrder.id } }
  }

  // payment_match_log is the append-only trail of the bank matcher's
  // suggestions and matches (räkenskapsinformation, BFL 7 kap). Its
  // supplier_invoice_id is ON DELETE SET NULL and its trigger refuses that
  // UPDATE, so the invoice DELETE would fail. Most log rows carry no
  // company_id, which RLS hides from a session: read with the service
  // client, by this invoice's id (its company was checked above).
  const { data: matchLogRow, error: matchLogLookupError } = await createServiceClient()
    .from('payment_match_log')
    .select('id')
    .eq('supplier_invoice_id', supplierInvoiceId)
    .limit(1)
    .maybeSingle()
  if (matchLogLookupError) return failed(matchLogLookupError)
  if (matchLogRow) return { ok: false, code: 'SI_DELETE_HAS_MATCH_HISTORY' }

  // A verifikat can stand while the invoice names none (standing-registration.ts).
  try {
    if (await findStandingRegistration(supabase, companyId, supplierInvoiceId)) {
      return { ok: false, code: 'SI_DELETE_HAS_BOOKING', details: { reason: 'registration_journal_entry' } }
    }
  } catch (registrationLookupError) {
    return failed(registrationLookupError)
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: supplierInvoiceId,
        arrival_number: existing.arrival_number ?? null,
        supplier_invoice_number: existing.supplier_invoice_number ?? null,
        status: existing.status,
        total: existing.total ?? null,
        currency: existing.currency ?? null,
        will:
          orders.length > 0
            ? `delete the unbooked supplier invoice, its rows and ${orders.length} unsent bank payment draft(s); no verifikat exists, so nothing in the books changes`
            : 'delete the unbooked supplier invoice and its rows; no verifikat exists, so nothing in the books changes',
      },
    }
  }

  // Unsent bank payment drafts first: only server code writes payment orders.
  if (orders.length > 0) {
    const { error: orderDeleteError } = await createServiceClient()
      .from('payment_orders')
      .delete()
      .eq('company_id', companyId)
      .eq('supplier_invoice_id', supplierInvoiceId)
      .in('id', orders.map((o) => o.id))
    if (orderDeleteError) {
      log.error('unsent payment orders could not be deleted with their invoice', orderDeleteError as unknown as Error, { supplierInvoiceId })
      return failed(orderDeleteError)
    }
  }

  // The rows go with the invoice in this one statement (ON DELETE CASCADE):
  // a refused delete keeps the invoice and its rows.
  const { error } = await supabase
    .from('supplier_invoices')
    .delete()
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
  if (error) {
    // A match-log row written after the check above.
    if (/Audit log entries cannot be modified or deleted/i.test((error as { message?: string }).message ?? '')) {
      return { ok: false, code: 'SI_DELETE_HAS_MATCH_HISTORY' }
    }
    log.error('supplier invoice delete failed', error as unknown as Error, { supplierInvoiceId })
    return failed(error)
  }

  return { ok: true, data: { supplier_invoice_id: supplierInvoiceId, deleted: true } }
}

// ---------------------------------------------------------------------------
// Uncredit ("Ångra kreditering")
// ---------------------------------------------------------------------------

type OriginalWithPayments = SupplierInvoice & { payments?: SupplierInvoicePayment[] | null }

/**
 * The status and remaining amount the original returns to once its credit
 * is undone, from what is actually paid. Pure.
 *
 * With nothing paid it rests where resolveUnsettledStatus puts it: the
 * attest mark (approved_at) decides 'approved', never the registration
 * verifikat, which is posted before attest. Reading the verifikat sent a
 * never attested invoice back as 'approved', past attest (crm#2165).
 */
export function restoredAfterUncredit(
  original: Pick<SupplierInvoice, 'total' | 'due_date' | 'approved_at'>,
  payments: ReadonlyArray<Pick<SupplierInvoicePayment, 'amount'>>,
  now: Date = new Date(),
): { status: SupplierInvoice['status']; remaining_amount: number } {
  const paidSum = roundOre(payments.reduce((sum, p) => sum + (p.amount || 0), 0))
  const total = original.total || 0
  const remaining = roundOre(total - paidSum)

  let status: SupplierInvoice['status']
  if (paidSum >= total && total > 0) {
    status = 'paid'
  } else if (paidSum > 0) {
    status = 'partially_paid'
  } else {
    status = resolveUnsettledStatus(
      { due_date: original.due_date, remaining_amount: remaining, approved_at: original.approved_at },
      todayIsoStockholm(now),
    )
  }
  return { status, remaining_amount: remaining }
}

const UNCREDIT_ACCRUAL_FAILED: OperationWarning = {
  code: 'ACCRUAL_SCHEDULE_FAILED',
  message_sv: 'Krediteringen är ångrad, men en eller flera periodiseringar kunde inte startas om. Kontrollera under Bokföring → Periodiseringar.',
  message_en:
    'The credit is undone, but one or more accrual schedules (periodiseringar) could not be started again. Check Bokföring > Periodiseringar.',
}

const UNCREDIT_ACCRUAL_RELEASE_FAILED: OperationWarning = {
  code: 'ACCRUAL_RELEASE_FAILED',
  message_sv:
    'Krediteringen är ångrad, men en eller flera periodiseringsmånader kunde inte bokföras. ' +
    'De står kvar som väntande med orsaken under Bokföring → Periodiseringar: åtgärda den och välj Bokför förfallna.',
  message_en:
    'The credit is undone, but one or more accrual months (periodiseringar) could not be booked. ' +
    'They stay pending with the reason under Bokföring > Periodiseringar: fix it and choose Bokför förfallna.',
}

export interface UncreditSupplierInvoiceResult {
  /** The original invoice row after the undo (unchanged when changed=false). */
  supplier_invoice: SupplierInvoice
  /** The storno that cancelled the credit note's verifikat, when one was posted. */
  reversal_entry_id: string | null
  /** False when the invoice was not credited (idempotent no-op). */
  changed: boolean
  /** The credit note row marked 'reversed', when one was found. */
  reversed_credit_note_id: string | null
}

export async function uncreditSupplierInvoice(
  ctx: OperationContext,
  supplierInvoiceId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<UncreditSupplierInvoiceResult>> {
  const { supabase, companyId, userId, log } = ctx

  const { data: row, error: fetchError } = await supabase
    .from('supplier_invoices')
    .select('*, payments:supplier_invoice_payments(*)')
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (fetchError) {
    log.error('uncredit: reading the original failed', fetchError as unknown as Error, { supplierInvoiceId })
    // Nothing is written yet: at approval the proposal stays pending.
    return { ok: false, code: 'SI_UNCREDIT_FAILED', returnToPending: true }
  }
  if (!row) return NOT_FOUND
  const original = row as OriginalWithPayments

  // A credit is undone on the original, never on the credit note. The
  // credit note rests at 'credited' too, so its id passed the gate below:
  // the dry run (and with it the MCP staging) promised to restore the credit
  // note as an invoice to pay, and the commit tried a write that
  // supplier_invoices_credit_note_not_payable refuses. Refused before any
  // other read, so the dry run and every door answer the same. The details
  // say where to go instead: the original, unless there is none or this
  // credit is already undone (reversed).
  if (original.is_credit_note) {
    return {
      ok: false,
      code: 'SI_UNCREDIT_CREDIT_NOTE',
      details: {
        credit_note_id: original.id,
        credit_note_status: original.status,
        credited_invoice_id: original.credited_invoice_id ?? null,
      },
    }
  }

  // Idempotent no-op: an already-uncredited or never-credited invoice just
  // answers the row, so a client retry can call this blindly.
  if (original.status !== 'credited') {
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          supplier_invoice_id: original.id,
          status: original.status,
          changed: false,
          will: 'change nothing: the invoice is not credited',
        },
      }
    }
    return {
      ok: true,
      data: { supplier_invoice: original, reversal_entry_id: null, changed: false, reversed_credit_note_id: null },
    }
  }

  // The credit released the underlag and it was registered again
  // (released-underlag.ts): undone, the credit would bring this invoice back
  // beside the new one, the purchase booked twice. Credit the new one first.
  // Asked here, so the dry run refuses too, and again right before the storno.
  const registeredAgain = await registeredAgainRefusal(ctx, original)
  if (registeredAgain) return registeredAgain

  // Re-crediting after an earlier uncredit leaves a reversed credit row
  // behind, so only the live (non-reversed) one counts.
  const { data: creditNote, error: creditNoteError } = await supabase
    .from('supplier_invoices')
    .select('id, registration_journal_entry_id')
    .eq('company_id', companyId)
    .eq('credited_invoice_id', supplierInvoiceId)
    .eq('is_credit_note', true)
    .neq('status', 'reversed')
    .maybeSingle()
  // Unread, the invoice would be restored with its credit note's verifikat still standing.
  if (creditNoteError) return { ...failed(creditNoteError), returnToPending: true }

  // The credit's standing verifikat: the credit note's own, or the rättelse of
  // it. The credit note can name a verifikat that was corrected: a rättelse
  // moved out of a locked year writes nothing to it. Taken as already undone,
  // the invoice would be owed again while the rättelse still credits it.
  let standingEntryId: string | null = null
  if (creditNote?.registration_journal_entry_id) {
    try {
      standingEntryId = await standingCreditEntry(ctx, creditNote.registration_journal_entry_id)
    } catch (err) {
      return { ...failed(err), returnToPending: true }
    }
  }

  const payments = (original.payments as SupplierInvoicePayment[] | null) ?? []
  const restored = restoredAfterUncredit(original, payments)

  if (options.dryRun) {
    let postsStorno = false
    let creditEntry: { entry_date: string; voucher: string | null } | null = null
    if (standingEntryId) {
      const { data: entry, error: entryError } = await supabase
        .from('journal_entries')
        .select('status, entry_date, voucher_series, voucher_number')
        .eq('id', standingEntryId)
        .eq('company_id', companyId)
        .maybeSingle()
      if (entryError) return failed(entryError)
      if (entry?.status === 'posted') {
        // The storno is dated on the standing verifikat's own date; a locked
        // or closed period refuses it at commit, so refuse the stage too.
        const verdict = await checkPeriodLock(supabase, companyId, entry.entry_date as string)
        if (verdict.locked) {
          return {
            ok: false,
            code: 'PERIOD_LOCKED',
            details: {
              reason: verdict.reason,
              ...(verdict.fiscal_period_id ? { fiscal_period_id: verdict.fiscal_period_id } : {}),
              entry_date: entry.entry_date,
            },
          }
        }
        postsStorno = true
        creditEntry = {
          entry_date: entry.entry_date as string,
          voucher: entry.voucher_number ? formatVoucher(entry) : null,
        }
      }
    }
    let plansAgain = false
    if (original.registration_journal_entry_id) {
      const { data: accrualItems, error: accrualError } = await supabase
        .from('supplier_invoice_items')
        .select('id')
        .eq('supplier_invoice_id', original.id)
        .not('accrual_period_start', 'is', null)
        .limit(1)
      if (accrualError) return failed(accrualError)
      plansAgain = (accrualItems ?? []).length > 0
    }
    const accrualsNote = plansAgain ? '; its periodisering starts again and the months that have begun are booked' : ''
    return {
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: original.id,
        arrival_number: original.arrival_number ?? null,
        supplier_invoice_number: original.supplier_invoice_number ?? null,
        changed: true,
        credit_note_id: creditNote?.id ?? null,
        credit_journal_entry_id: standingEntryId ?? creditNote?.registration_journal_entry_id ?? null,
        credit_voucher: creditEntry?.voucher ?? null,
        posts_storno: postsStorno,
        storno_date: creditEntry?.entry_date ?? null,
        restored_status: restored.status,
        remaining_amount: restored.remaining_amount,
        will: (postsStorno
          ? 'post a storno cancelling the credit note\'s verifikat, mark the credit note reversed (kept for the archive) and restore the invoice'
          : 'mark the credit note reversed (kept for the archive) and restore the invoice; no verifikat to cancel') + accrualsNote,
      },
    }
  }

  // The last read before the first write: a registration of the underlag
  // that landed since the check above still stops the undo. The two are
  // separate requests and nothing locks across them, so a registration in
  // the milliseconds between this read and the restore below is not seen
  // here; the restore logs it (registeredAgainAfterRestore).
  const registeredSince = await registeredAgainRefusal(ctx, original)
  if (registeredSince) return registeredSince

  let reversalEntryId: string | null = null
  if (creditNote && standingEntryId) {
    try {
      // Through the posting port: while POSTING_EVENTS is on, the storno
      // records ledger.storno of the credit note, dated the day it is undone.
      const reversal = await postingPort.reverseJournalEntry({
        supabase,
        companyId,
        userId,
        entryId: standingEntryId,
        event: () => supplierInvoiceStornoBusinessEvent(creditNote.id, todayIsoStockholm(), linkBasisColumns('user_created')),
        role: 'reversal',
      })
      reversalEntryId = reversal.id
    } catch (err) {
      if (!(err instanceof CannotReverseNonPostedError || err instanceof EntryAlreadyReversedError)) {
        if (isBookkeepingError(err)) return { ok: false, code: 'SI_UNCREDIT_FAILED', error: err }
        // Period lock and similar trigger errors: the Swedish sentence says why.
        return {
          ok: false,
          code: 'SI_UNCREDIT_FAILED',
          messageSv: getErrorMessage(err, { context: 'supplier_invoice' }),
        }
      }
      // Reversed since it was read. After a concurrent uncredit nothing stands
      // and the row cleanup follows. Corrected meanwhile, or with the storno
      // taken back, the credit stands: restored now, the invoice would be owed
      // beside it.
      const standing = await standingCreditEntry(ctx, standingEntryId).catch(() => 'unread')
      if (standing !== null) {
        return {
          ok: false,
          code: 'SI_UNCREDIT_FAILED',
          messageSv: 'Krediteringens verifikation ändrades samtidigt. Försök igen.',
          details: { reason: 'credit_entry_changed' },
          returnToPending: true,
        }
      }
    }
  }

  if (creditNote) {
    // Soft-delete: the credit row and its items are kept (BFL 7 kap, the
    // ankomstnummer series, sambandskravet). The partial unique index
    // excludes status='reversed', so the invoice can be credited again.
    const { error: reverseMarkError } = await supabase
      .from('supplier_invoices')
      .update({ status: 'reversed', reversed_at: new Date().toISOString() })
      .eq('id', creditNote.id)
      .eq('company_id', companyId)
    if (reverseMarkError) {
      log.error('uncredit: marking the credit note reversed failed', reverseMarkError as unknown as Error, {
        supplierInvoiceId,
      })
      return {
        ok: false,
        code: 'SI_UNCREDIT_FAILED',
        messageSv: getErrorMessage(reverseMarkError, { context: 'supplier_invoice' }),
        details: { reversal_entry_id: reversalEntryId },
      }
    }
  }

  const { data: updated, error: updateError } = await supabase
    .from('supplier_invoices')
    .update({ status: restored.status, remaining_amount: restored.remaining_amount })
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .select()
    .single()
  if (updateError || !updated) {
    log.error('uncredit: restoring the original failed', updateError as unknown as Error, { supplierInvoiceId })
    return {
      ok: false,
      code: 'SI_UNCREDIT_FAILED',
      ...(updateError ? { messageSv: getErrorMessage(updateError, { context: 'supplier_invoice' }) } : {}),
      details: { reversal_entry_id: reversalEntryId },
    }
  }
  await registeredAgainAfterRestore(ctx, original)

  // The credit ended the invoice's periodiseringar: planned again, or the cost
  // stays on the interim account for good.
  const warnings: OperationWarning[] = []
  const planned = await planSupplierInvoiceAgain(supabase, companyId, userId, supplierInvoiceId)
  if (planned.failed > 0) warnings.push(UNCREDIT_ACCRUAL_FAILED)
  if ((planned.releasesFailed ?? 0) > 0) warnings.push(UNCREDIT_ACCRUAL_RELEASE_FAILED)

  try {
    await eventBus.emit({
      type: 'supplier_invoice.uncredited',
      payload: {
        supplierInvoice: updated as SupplierInvoice,
        reversedCreditNoteId: creditNote?.id ?? '',
        reversalEntryId,
        userId,
        companyId,
      },
    })
  } catch {
    // Non-blocking
  }

  return {
    ok: true,
    data: {
      supplier_invoice: updated as SupplierInvoice,
      reversal_entry_id: reversalEntryId,
      changed: true,
      reversed_credit_note_id: creditNote?.id ?? null,
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/**
 * The verifikat that stands for a credit: the credit note's own, or the
 * rättelse of it. Null when none does (stornoed by hand, never posted). Throws
 * when it cannot be told.
 */
async function standingCreditEntry(ctx: OperationContext, entryId: string): Promise<string | null> {
  const live = await liveEntryOf(ctx.supabase, ctx.companyId, entryId)
  if ('exhausted' in live) throw new Error('credit note verifikat: correction chain too long')
  return 'id' in live ? live.id : null
}

/**
 * SI_UNCREDIT_REGISTERED_AGAIN while something else books the credited
 * invoice's underlag (a live invoice or verifikat, details name it); fails
 * closed.
 */
async function registeredAgainRefusal(
  ctx: OperationContext,
  original: { id: string; document_id?: string | null },
): Promise<Failure | null> {
  let registeredAgain: UnderlagHolder | null
  try {
    registeredAgain = await registeredAgainAs(ctx.supabase, ctx.companyId, original)
  } catch (err) {
    // Asked before the first write: at approval the proposal stays pending.
    return { ...failed(err), returnToPending: true }
  }
  return registeredAgain ? { ok: false, code: 'SI_UNCREDIT_REGISTERED_AGAIN', details: { ...registeredAgain } } : null
}

/**
 * After the restore: a registration of the same underlag that slipped in
 * between the last check and the restore leaves two live invoices for one
 * purchase. Nothing can be undone from here (the storno is posted), so it is
 * logged as an error with both ids, for a person to credit one of them.
 */
async function registeredAgainAfterRestore(
  ctx: OperationContext,
  original: { id: string; document_id?: string | null },
): Promise<void> {
  try {
    const registeredAgain = await registeredAgainAs(ctx.supabase, ctx.companyId, original)
    if (registeredAgain) {
      ctx.log.error('uncredit: the underlag was registered again while the credit was undone', new Error('two live invoices for one underlag'), {
        supplierInvoiceId: original.id,
        registeredAgainAs: registeredAgain,
      })
    }
  } catch (err) {
    ctx.log.warn('uncredit: the check after the restore could not run', { supplierInvoiceId: original.id, reason: err instanceof Error ? err.message : String(err) })
  }
}

// ---------------------------------------------------------------------------
// "Inlagd i banken" mark (#2220)
// ---------------------------------------------------------------------------

export interface BankEnteredResult {
  id: string
  bank_entered_at: string | null
}

export async function setSupplierInvoiceBankEntered(
  ctx: OperationContext,
  supplierInvoiceId: string,
  entered: boolean,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<BankEnteredResult>> {
  const { supabase, companyId, log } = ctx

  const { data: invoice, error: invoiceError } = await supabase
    .from('supplier_invoices')
    .select('id, status, is_credit_note, bank_entered_at')
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (invoiceError) return failed(invoiceError)
  if (!invoice) return NOT_FOUND

  // Whether a registered invoice is payable depends on the company's attest
  // step (companyAttestsSupplierInvoices: kontantmetoden and a company without
  // an attest policy on have none, crm#1141); every other status answers the
  // same for every company, so the method and the policy are read only when
  // they decide. Unread, they answer as the attest step does, so the
  // compare-and-set keeps any other status out of 'registered'.
  let accountingMethod: string | null = null
  let attestPolicyOn = true
  if (entered && invoice.status === 'registered') {
    const { data: settings, error: settingsError } = await supabase
      .from('company_settings')
      .select('accounting_method')
      .eq('company_id', companyId)
      .maybeSingle()
    if (settingsError) return failed(settingsError)
    accountingMethod = (settings?.accounting_method as string | null | undefined) ?? null
    try {
      attestPolicyOn = await loadAttestPolicyOn(supabase, companyId)
    } catch (policyError) {
      return failed(policyError)
    }
  }

  if (entered && !canMarkSupplierInvoiceBankEntered(invoice, accountingMethod, attestPolicyOn)) {
    return { ok: false, code: 'SI_BANK_ENTERED_NOT_PAYABLE', details: { currentStatus: invoice.status } }
  }
  // Typing the payment into the internet bank by hand beside a bank payment
  // signed for the same invoice pays the supplier twice (crm#1243).
  if (entered) {
    const signedBankPayment = await findSignedBankPayment(supabase, companyId, supplierInvoiceId)
    if (signedBankPayment) {
      return { ok: false, code: 'SI_BANK_PAYMENT_UNDER_WAY', details: signedBankPaymentDetails(signedBankPayment) }
    }
    // Nor beside a payment provider that holds it to be paid there.
    let atProvider
    try {
      atProvider = (await loadOpenProviderHandoffs(supabase, companyId, [supplierInvoiceId])).get(supplierInvoiceId)
    } catch (handoffError) {
      return failed(handoffError)
    }
    if (atProvider) return { ok: false, code: 'SI_BANK_ENTERED_AT_PAYMENT_PROVIDER', details: { provider_name: atProvider.provider_name } }
  }

  // Marking an already-marked invoice keeps the first timestamp (that is
  // when it went into the bank). Clearing is allowed in any status: a stale
  // mark on a settled row is never worth refusing.
  const current = (invoice.bank_entered_at as string | null) ?? null

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: invoice.id,
        status: invoice.status,
        entered,
        bank_entered_at_before: current,
        changed: entered ? current === null : current !== null,
      },
    }
  }

  const bankEnteredAt = entered ? (current ?? new Date().toISOString()) : null

  let update = supabase
    .from('supplier_invoices')
    .update({ bank_entered_at: bankEnteredAt })
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
  if (entered) {
    // Compare-and-set on the eligibility just read: a payment landing in
    // between becomes zero matched rows, not a mark on a paid invoice.
    update = update.in('status', [...payableSupplierInvoiceStatuses(accountingMethod, attestPolicyOn)]).eq('is_credit_note', false)
  }
  const { data, error } = await update.select('id, bank_entered_at').maybeSingle()
  if (error) {
    log.error('supplier_invoices bank_entered_at update failed', error as unknown as Error)
    return failed(error)
  }
  if (!data) return { ok: false, code: 'SI_BANK_ENTERED_NOT_PAYABLE', details: { reason: 'race' } }

  return { ok: true, data: data as BankEnteredResult }
}
