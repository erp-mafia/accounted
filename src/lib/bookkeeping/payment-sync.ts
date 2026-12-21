import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { roundOre, sumOre } from '@/lib/money'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { invoiceOpenAmount, type CreditNoteAgainstInvoice } from '@/lib/bookkeeping/invoice-open-amount'
import { settleOriginalAfterPartialCredit } from '@/lib/bookkeeping/settle-original-after-credit'
import type { JournalEntry } from '@/types'
import { scheduleCollectionForwardDrain } from '@/lib/collections/forward-hook'
import { isPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import { resolveUnsettledStatus } from '@/lib/bookkeeping/supplier-invoice-rest-status'
import { UnexplainedPaidStornoError } from '@/lib/bookkeeping/errors'

const log = createLogger('payment-sync')

export const PAYMENT_SOURCE_TYPES = [
  'invoice_paid',
  'invoice_cash_payment',
  'supplier_invoice_paid',
  'supplier_invoice_cash_payment',
] as const

export function isPaymentSourceType(sourceType: string | null | undefined): boolean {
  if (!sourceType) return false
  return (PAYMENT_SOURCE_TYPES as readonly string[]).includes(sourceType)
}

/**
 * Customer-side payment vouchers only. The DELETE voucher route syncs these in
 * TS; supplier payments and utlägg are reverted inside delete_last_voucher
 * itself (migration 20260920190000), in the same transaction as the delete.
 * Running this module's supplier branch after that RPC would apply the
 * reversal a second time: on a part payment it takes paid_amount from the
 * already-reverted value down to zero and wipes the payment that should stand.
 */
export function isCustomerPaymentSourceType(sourceType: string | null | undefined): boolean {
  if (!sourceType || !isPaymentSourceType(sourceType)) return false
  return !sourceType.startsWith('supplier_invoice')
}

/**
 * The subledger rows a payment voucher is tied to, read while the voucher still
 * exists. Everything below is addressed by these ids, never by journal_entry_id:
 * supplier_invoice_payments.journal_entry_id, invoice_payments.journal_entry_id
 * and transactions.journal_entry_id are all ON DELETE SET NULL, so once
 * delete_last_voucher has removed the entry, a lookup by entry id finds nothing.
 */
export interface PaymentEntryLinks {
  /** This invoice's payment rows on the entry (one in practice; summed). */
  paymentRows: Array<{ id: string; amount: number; transaction_id: string | null; source?: string | null }>
  /** Bank rows whose journal_entry_id pointer names the entry. */
  transactionIds: string[]
  /**
   * A payment verifikat with no source_id: the samlingsverifikat
   * match_batch_allocate posts for one bank row paying one or more invoices,
   * all customer or all supplier (it refuses a mix). It names no invoice, so
   * its payment rows do: each invoice it paid, with its own rows on the entry.
   * paymentRows is empty then.
   */
  batchInvoices?: BatchInvoiceLinks[]
}

export interface BatchInvoiceLinks {
  invoiceId: string
  paymentRows: PaymentEntryLinks['paymentRows']
}

/**
 * Read the payment rows and bank rows a payment entry is linked to. Returns
 * null for an entry that is not a payment (nothing to sync). Read-only.
 *
 * The DELETE voucher route calls this BEFORE delete_last_voucher and passes the
 * result to syncInvoiceStatusFromPaymentEntry afterwards; storno calls the sync
 * without it, which loads the links itself (the reversed entry still exists).
 * Throws on a read error, so the route refuses the delete instead of deleting
 * with links it could not see.
 */
export async function loadPaymentEntryLinks(
  supabase: SupabaseClient,
  companyId: string,
  entry: Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>
): Promise<PaymentEntryLinks | null> {
  if (!isPaymentSourceType(entry.source_type)) return null

  const isSupplier = entry.source_type.startsWith('supplier_invoice')
  if (!entry.source_id) return loadBatchPaymentEntryLinks(supabase, companyId, entry.id, isSupplier)

  // Scoped to THIS invoice: a batch voucher (match_batch_allocate) carries one
  // payment row per invoice under the same journal_entry_id, and this call only
  // restores the source invoice's status (PR #666 review, SOC 2 CC6.3).
  // source (who collected the payment, e.g. 'collections') exists on
  // invoice_payments only; asking supplier_invoice_payments for it is a
  // PostgREST 42703 that would fail every supplier payment storno's mirror.
  const { data: paymentRows, error: paymentRowsError } = isSupplier
    ? await supabase
        .from('supplier_invoice_payments')
        .select('id, amount, transaction_id')
        .eq('journal_entry_id', entry.id)
        .eq('supplier_invoice_id', entry.source_id)
        .eq('company_id', companyId)
    : await supabase
        .from('invoice_payments')
        .select('id, amount, transaction_id, source')
        .eq('journal_entry_id', entry.id)
        .eq('invoice_id', entry.source_id)
        .eq('company_id', companyId)
  // An unread link is not an absent one: treated as empty, the sync would
  // revert the whole paid_amount and strand the row once the entry is gone.
  if (paymentRowsError) throw paymentRowsError

  return {
    paymentRows: (paymentRows ?? []) as PaymentEntryLinks['paymentRows'],
    transactionIds: await loadEntryTransactionIds(supabase, companyId, entry.id),
  }
}

/**
 * The links of a samlingsverifikat: every payment row on the entry, grouped
 * by the invoice each row paid. The side is the source_type's, as for a
 * verifikat of one invoice: match_batch_allocate books a supplier batch as
 * supplier_invoice_paid and a customer batch as invoice_paid or
 * invoice_cash_payment.
 */
async function loadBatchPaymentEntryLinks(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
  isSupplier: boolean,
): Promise<PaymentEntryLinks> {
  const { data, error } = isSupplier
    ? await supabase
        .from('supplier_invoice_payments')
        .select('id, amount, transaction_id, invoice_id:supplier_invoice_id')
        .eq('journal_entry_id', entryId)
        .eq('company_id', companyId)
    : await supabase
        .from('invoice_payments')
        .select('id, amount, transaction_id, source, invoice_id')
        .eq('journal_entry_id', entryId)
        .eq('company_id', companyId)
  if (error) throw error

  const batchInvoices = new Map<string, BatchInvoiceLinks>()
  for (const { invoice_id: invoiceId, ...row } of (data ?? []) as Array<
    PaymentEntryLinks['paymentRows'][number] & { invoice_id: string }
  >) {
    const invoice = batchInvoices.get(invoiceId) ?? { invoiceId, paymentRows: [] }
    invoice.paymentRows.push(row)
    batchInvoices.set(invoiceId, invoice)
  }

  return {
    paymentRows: [],
    transactionIds: await loadEntryTransactionIds(supabase, companyId, entryId),
    batchInvoices: [...batchInvoices.values()],
  }
}

/** Bank rows whose journal_entry_id pointer names the entry. */
async function loadEntryTransactionIds(supabase: SupabaseClient, companyId: string, entryId: string): Promise<string[]> {
  const { data: transactions, error } = await supabase
    .from('transactions')
    .select('id')
    .eq('company_id', companyId)
    .eq('journal_entry_id', entryId)
  if (error) throw error
  return ((transactions ?? []) as Array<{ id: string }>).map((t) => t.id)
}

export interface PaymentSyncOptions {
  /**
   * Leave the payment rows the collections provider collected (source
   * 'collections'): the collections rebook removes them itself, inside the
   * window block_delete_collected_payment opens for it.
   */
  leaveCollectedPaymentRows?: boolean
  /**
   * Change nothing unless a payment row of the invoice names the entry: the
   * storno of a correction, whose payment rows followed it from the
   * original (lib/core/bookkeeping/correction-payment-relink.ts). A row
   * left on the reversed original means the payment did not follow, and
   * the full paid amount a voucher without a row reverts is not this one's.
   */
  requirePaymentRow?: boolean
}

/**
 * Revert the business-level paid status on the invoice or supplier invoice
 * that a payment journal entry was attached to. Used by both reverseEntry()
 * (storno) and the DELETE journal entry route: both paths leave the GL in a
 * consistent state but the invoice's status/paid_amount/paid_at would otherwise
 * stay stuck on "paid".
 *
 * `links` must be loaded before the entry is deleted (see loadPaymentEntryLinks);
 * when omitted they are loaded here, which is only correct while the entry
 * still exists (storno).
 *
 * Safe to call with any entry: returns early if source_type is not a payment.
 */
export async function syncInvoiceStatusFromPaymentEntry(
  supabase: SupabaseClient,
  companyId: string,
  entry: Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>,
  links?: PaymentEntryLinks | null,
  options: PaymentSyncOptions = {},
): Promise<void> {
  if (!isPaymentSourceType(entry.source_type)) return
  if (!entry.source_id) return syncBatchPaymentEntry(supabase, companyId, entry, links, options)

  const entryId = entry.id
  let resolved = links ?? null
  if (!resolved) {
    try {
      resolved = await loadPaymentEntryLinks(supabase, companyId, entry)
    } catch (loadError) {
      // Same contract as an unreadable invoice below: change nothing, so the
      // invoice, payment row and bank line stay mutually consistent.
      log.error('Failed to read payment links for payment reversal: aborting status sync', loadError, {
        companyId,
        journalEntryId: entryId,
      })
      return
    }
  }
  if (!resolved) return
  if (options.requirePaymentRow && resolved.paymentRows.length === 0) return
  const paymentRowIds = resolved.paymentRows.map((r) => r.id)
  // null when no payment row names the entry: some cash payments book none,
  // and a verifikat whose answer was lost was never linked.
  const reversedAmount = resolved.paymentRows.length > 0
    ? roundOre(resolved.paymentRows.reduce((sum, r) => sum + Number(r.amount), 0))
    : null
  const releaseTransactionIds = [
    ...resolved.transactionIds,
    ...resolved.paymentRows.map((r) => r.transaction_id),
  ]
  const release = async (invoiceColumn: 'invoice_id' | 'supplier_invoice_id') => {
    await releaseLinkedTransactions(supabase, companyId, entryId, releaseTransactionIds, invoiceColumn)
    if (reversedAmount === null) await releaseRowsLeftNamingInvoice(supabase, companyId, entry)
  }

  if (entry.source_type.startsWith('supplier_invoice')) {
    // Column is `total`, not `total_amount` (supplier_invoices has never had a
    // total_amount column). Selecting the wrong name made PostgREST reject the
    // whole query, so `supplierInvoice` was always null: the restore below was
    // silently skipped while the payment-row delete and the bank-line release
    // still ran. The invoice then stayed 'paid' with a stale paid_amount and
    // nothing behind it, so the AP ledger (leverantörsreskontra) showed money
    // as paid that was never paid.
    const { data: supplierInvoice, error: supplierInvoiceError } = await supabase
      .from('supplier_invoices')
      .select('paid_amount, total, due_date, approved_at, status')
      .eq('id', entry.source_id)
      .eq('company_id', companyId)
      .single()

    // PGRST116 = no row: the invoice itself is gone, so there is nothing to
    // restore and the cleanup below is still the right thing to do. Any OTHER
    // error means we could not read the state we are about to overwrite.
    // Deleting the payment row and releasing the bank line at that point would
    // destroy the only evidence of the payment while the invoice stays 'paid':
    // exactly the wrong-AP-ledger outcome above. Abort instead, at ERROR level
    // so the failure is observable: the storno is already committed and both
    // callers (reverseEntry, the DELETE voucher route) treat this sync as
    // best-effort, so bailing out leaves invoice + payment row + bank line
    // mutually consistent and the operation safely re-runnable.
    if (supplierInvoiceError && supplierInvoiceError.code !== 'PGRST116') {
      log.error(
        'Failed to read supplier invoice for payment reversal: aborting status sync',
        supplierInvoiceError,
        { companyId, journalEntryId: entryId, supplierInvoiceId: entry.source_id }
      )
      return
    }

    if (supplierInvoice) {
      // Same fallback semantics as the customer branch below. The old
      // `&& payment` guard skipped the restore entirely for a cash payment
      // without a row, leaving the supplier invoice deadlocked on 'paid'.
      let paymentAmount = reversedAmount
      if (paymentAmount === null) {
        const unrowed = await paidWithoutRow(supabase, companyId, entry, supplierInvoice.paid_amount)
        // Nothing paid on an invoice that is not paid (credited since, say):
        // the restore would reopen it at its full total.
        const neverPaid = unrowed === 0 && !['paid', 'partially_paid'].includes(supplierInvoice.status)
        if (unrowed === 'nothing_to_revert' || neverPaid) {
          await release('supplier_invoice_id')
          return
        }
        if (unrowed === 'unread') return
        // The invoice keeps what it cannot explain; only the bank row goes
        // free (the DELETE route reaches this, the storno is refused first).
        if (unrowed === 'unexplained') {
          await release('supplier_invoice_id')
          return
        }
        paymentAmount = unrowed
      } else {
        const counted = await countedOfRows(supabase, companyId, entry, supplierInvoice.paid_amount, paymentRowIds, paymentAmount)
        if (counted === 'unread') return
        paymentAmount = counted
      }
      const unclampedPaid = roundOre(supplierInvoice.paid_amount - paymentAmount)
      // Clamped at zero on the invoice's own side: an invoice below zero (a
      // supplier's credit) is settled by rows below zero, so what is left of
      // a partly settled one is below zero too.
      const newPaidAmount = (isCreditNoteDocument(supplierInvoice) ? unclampedPaid < 0 : unclampedPaid > 0) ? unclampedPaid : 0
      const newRemaining = roundOre(supplierInvoice.total - newPaidAmount)
      // Nothing paid: the attest mark decides 'approved', so an invoice paid
      // before anyone attested it waits for attest again (crm#2165).
      const newStatus = newPaidAmount !== 0
        ? 'partially_paid'
        : resolveUnsettledStatus(
            { due_date: supplierInvoice.due_date, remaining_amount: newRemaining, approved_at: supplierInvoice.approved_at },
            todayIsoStockholm(),
          )

      // Credited since, or its registration undone: nothing is left to pay
      // whatever was paid on it. Only the paid amount goes back; undoing the
      // credit (restoredAfterUncredit) reads the payment rows for the rest.
      // delete_last_voucher does the same.
      const closed = ['credited', 'reversed'].includes(supplierInvoice.status)
      const restore = supabase
        .from('supplier_invoices')
        .update({
          ...(closed ? {} : { status: newStatus, remaining_amount: newRemaining }),
          paid_amount: newPaidAmount,
          paid_at: null,
          payment_journal_entry_id: null,
        })
        .eq('id', entry.source_id)
        .eq('company_id', companyId)
      const { data: restored, error: supplierUpdateError } = await (closed
        ? restore.eq('status', supplierInvoice.status).select('id')
        : restore)
      // Its credit was undone in between: what was read no longer holds.
      const movedOn = closed && !supplierUpdateError && restored?.length === 0
      // The row delete and bank release below are the rest of this restore:
      // without the restore they leave the invoice paid with nothing behind it.
      if (supplierUpdateError || movedOn) {
        log.error('Failed to restore supplier invoice for payment reversal: aborting status sync', supplierUpdateError ?? undefined, {
          companyId,
          journalEntryId: entryId,
          supplierInvoiceId: entry.source_id,
        })
        return
      }
    }

    // Remove THIS invoice's payment row tied to the reversed voucher so a
    // re-match of the same bank line doesn't double-count or trip the unique
    // index on supplier_invoice_payments. By id: after delete_last_voucher the
    // row's journal_entry_id is already NULL (ON DELETE SET NULL), and deleting
    // by entry id left it behind in the invoice's payment history.
    await deletePaymentRows(supabase, companyId, 'supplier_invoice_payments', paymentRowIds, entryId)

    await release('supplier_invoice_id')
  } else {
    const { data: customerInvoice, error: customerInvoiceError } = await supabase
      .from('invoices')
      .select(
        'status, paid_amount, total, due_date, deduction_total, deduction_reclaimed_total, credited_invoice_id, credit_notes:invoices!credited_invoice_id(status, creation_complete, total, deduction_total, paid_amount)',
      )
      .eq('id', entry.source_id)
      .eq('company_id', companyId)
      .single()

    // Same contract as the supplier branch: PGRST116 (invoice gone) still
    // cleans up; any other read error changes nothing.
    if (customerInvoiceError && customerInvoiceError.code !== 'PGRST116') {
      log.error('Failed to read invoice for payment reversal: aborting status sync', customerInvoiceError, {
        companyId,
        journalEntryId: entryId,
        invoiceId: entry.source_id,
      })
      return
    }

    // The original of a credit note whose refund this storno undid.
    let creditBackTo: string | null = null
    if (customerInvoice && (customerInvoice as { credited_invoice_id?: string | null }).credited_invoice_id) {
      // A refund of a kreditfaktura (lib/invoices/refund-credit-note.ts): the
      // credit note keeps its status, and its paid_amount (negative, like its
      // total) moves back by the refund's row, so the reskontra shows the
      // credit as owed again exactly when 1510 does. Without a row there is
      // no refund to undo.
      if (reversedAmount !== null) {
        const counted = await countedOfRows(supabase, companyId, entry, customerInvoice.paid_amount, paymentRowIds, reversedAmount)
        if (counted === 'unread') return
        const restoredPaid = Math.min(0, roundOre(Number(customerInvoice.paid_amount ?? 0) - counted))
        const { error: creditNoteUpdateError } = await supabase
          .from('invoices')
          .update({ paid_amount: restoredPaid, paid_at: null })
          .eq('id', entry.source_id)
          .eq('company_id', companyId)
          .in('status', ['sent', 'overdue'])
        if (creditNoteUpdateError) {
          log.error('Failed to restore credit note for refund reversal: aborting status sync', creditNoteUpdateError, {
            companyId,
            journalEntryId: entryId,
            invoiceId: entry.source_id,
          })
          return
        }
        creditBackTo = (customerInvoice as { credited_invoice_id: string }).credited_invoice_id
      }
    } else if (customerInvoice) {
      // For a partial reversal we take the exact amount from the payment row,
      // as far as the invoice ever counted it. Without one, only what no other
      // payment row accounts for goes back: the whole paid_amount for a
      // payment that booked no row, nothing for a verifikat the invoice never
      // counted.
      let paymentAmount = reversedAmount
      if (paymentAmount === null) {
        const unrowed = await paidWithoutRow(supabase, companyId, entry, customerInvoice.paid_amount)
        if (unrowed === 'nothing_to_revert') {
          await release('invoice_id')
          return
        }
        if (unrowed === 'unread') return
        // The invoice keeps what it cannot explain; only the bank row goes
        // free (the DELETE route reaches this, the storno is refused first).
        if (unrowed === 'unexplained') {
          await release('invoice_id')
          return
        }
        paymentAmount = unrowed
      } else {
        const counted = await countedOfRows(supabase, companyId, entry, customerInvoice.paid_amount, paymentRowIds, paymentAmount)
        if (counted === 'unread') return
        paymentAmount = counted
      }
      const newPaidAmount = roundOre(customerInvoice.paid_amount - paymentAmount)
      const safePaidAmount = Math.max(0, newPaidAmount)
      // The supplier branch already resets remaining_amount; the customer branch
      // never did, leaving it stale (= total) after a reversal so the invoice
      // showed fully unpaid yet stuck on 'paid'. Recompute from total. (The
      // .in('status', …) guard below can leave status/remaining un-updated if
      // the invoice isn't paid/partially_paid: only reachable on a non-storno
      // path; the payment-row delete + tx release still run, freeing the line.)
      //
      // remaining_amount is the CUSTOMER share: net of the ROT/RUT deduction,
      // exactly as build-invoice-write stores it at creation (total -
      // deduction_total) and as the invoices_remaining_amount_guard trigger
      // derives it. Recomputing gross here inflated remaining on ROT/RUT
      // invoices after a storno, which made them permanently un-settleable
      // once mark-paid started comparing the net customer settlement against
      // remaining (a net payment can never reach a gross remaining, and the
      // cash-partial block rejects the "partial"). The share comes from the
      // one shared definition (lib/bookkeeping/customer-share.ts); the
      // Math.max(0, ...) mirrors the guard's GREATEST(0, ...) because this
      // value is persisted into the column.
      // A refused deduction that a rot_rut_reclaim voucher moved back onto
      // the customer is the customer's again: without this term a storno of
      // any payment on a reopened invoice wrote a remaining short by the
      // reclaimed share and no path could settle it (skeptic #2397 R1).
      // A partial credit stays out of it: the open amount nets the active
      // credit notes (invoice-open-amount.ts), so a storno of a payment on a
      // partly credited invoice reopens what was paid, not the credited part.
      const {
        deduction_total: deductionTotal = 0,
        deduction_reclaimed_total: reclaimedTotal = 0,
        credit_notes: creditNotes = null,
      } = customerInvoice as {
        deduction_total?: number | null
        deduction_reclaimed_total?: number | null
        credit_notes?: CreditNoteAgainstInvoice[] | null
      }
      const newRemaining = Math.max(
        0,
        invoiceOpenAmount(
          {
            total: customerInvoice.total,
            deduction_total: deductionTotal ?? 0,
            deduction_reclaimed_total: reclaimedTotal ?? 0,
          },
          safePaidAmount,
          creditNotes,
        ),
      )
      // What is open decides, not what is paid alone: the payments left and
      // the credit notes can still settle the invoice together (a credit
      // issued after it was paid), and then it stays paid, paid_at kept.
      const stillSettled = safePaidAmount > 0 && newRemaining <= 0
      const revertStatus = stillSettled
        ? 'paid'
        : newPaidAmount > 0
          ? 'partially_paid'
          : customerInvoice.due_date && isPastDue(customerInvoice.due_date, todayIsoStockholm())
            ? 'overdue'
            : 'sent'

      // Credited in full since: nothing is left to pay whatever was paid on
      // it, as in the supplier branch. Only the paid amount goes back, so the
      // refund of the credit note (credit-note-refund-plan.ts) reads what the
      // customer still has paid.
      const credited = customerInvoice.status === 'credited'
      const { data: restored, error: customerUpdateError } = credited
        ? await supabase
            .from('invoices')
            .update({ paid_amount: safePaidAmount, paid_at: null })
            .eq('id', entry.source_id)
            .eq('company_id', companyId)
            .eq('status', 'credited')
            .select('id')
        : await supabase
            .from('invoices')
            .update({
              status: revertStatus,
              ...(stillSettled ? {} : { paid_at: null }),
              paid_amount: safePaidAmount,
              remaining_amount: newRemaining,
            })
            .eq('id', entry.source_id)
            .eq('company_id', companyId)
            .in('status', ['paid', 'partially_paid'])
      // Its credit was undone in between: what was read no longer holds, and
      // the row delete and bank release below would leave it paid with
      // nothing behind it.
      const movedOn = credited && !customerUpdateError && restored?.length === 0
      if (customerUpdateError || movedOn) {
        log.error('Failed to restore invoice for payment reversal: aborting status sync', customerUpdateError ?? undefined, {
          companyId,
          journalEntryId: entryId,
          invoiceId: entry.source_id,
        })
        return
      }
    }

    // Remove THIS invoice's payment row tied to the reversed voucher so a
    // re-match of the same bank line doesn't trip the (transaction_id,
    // invoice_id) / (journal_entry_id, invoice_id) unique indexes on
    // invoice_payments. By id, for the same reason as the supplier branch.
    const removedPaymentRowIds = options.leaveCollectedPaymentRows
      ? resolved.paymentRows.filter((r) => r.source !== 'collections').map((r) => r.id)
      : paymentRowIds
    await deletePaymentRows(supabase, companyId, 'invoice_payments', removedPaymentRowIds, entryId)
    // A removed payment on an invoice under collection must be dropped at the provider too.
    if (removedPaymentRowIds.length > 0) scheduleCollectionForwardDrain(companyId)

    await release('invoice_id')

    // The credit is the customer's again, so it lowers what is open on the
    // original again (invoice-open-amount.ts). Nothing moves while payments
    // cover the original; after a payment storno it does.
    if (creditBackTo) {
      const settle = await settleOriginalAfterPartialCredit(supabase, companyId, creditBackTo)
      if (settle.error) {
        log.error('Failed to write the open amount of the original after a refund reversal', settle.error, {
          companyId,
          journalEntryId: entryId,
          invoiceId: creditBackTo,
        })
      }
    }
  }
}

/**
 * Frees the bank rows a stopped match left naming the invoice: it claimed the
 * row for its verifikat and wrote no payment row, and the storno has already
 * taken the verifikat off the row (release_reversed_entry_transactions), so
 * nothing but the invoice on it is left. Unbooked and naming an invoice, the
 * row could be matched to nothing again. One statement, on a row still in
 * that state: a booking made since is left alone. Best-effort, as the release.
 */
async function releaseRowsLeftNamingInvoice(
  supabase: SupabaseClient,
  companyId: string,
  entry: Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>,
): Promise<void> {
  const { error } = entry.source_type.startsWith('supplier_invoice')
    ? await supabase
        .from('transactions')
        .update({ supplier_invoice_id: null })
        .eq('company_id', companyId)
        .eq('supplier_invoice_id', entry.source_id)
        .is('journal_entry_id', null)
        .is('is_business', null)
    : await supabase
        .from('transactions')
        .update({ invoice_id: null })
        .eq('company_id', companyId)
        .eq('invoice_id', entry.source_id)
        .is('journal_entry_id', null)
        .is('is_business', null)
  if (error) {
    log.error('Failed to free the bank rows a reversed payment left on its invoice', error, {
      companyId,
      journalEntryId: entry.id,
    })
  }
}

/**
 * What a reversed payment verifikat that no payment row names had put on its
 * invoice: the part of paid_amount the invoice's payment rows do not account
 * for. Nothing when the rows explain it all, as when the verifikat was posted
 * but its answer was lost: the payments in the rows stand, so the invoice
 * keeps them. The whole of it when the invoice has no rows: a payment that
 * booked none cannot be told from one the invoice never counted. 'unread'
 * changes nothing, as an unreadable invoice.
 *
 * 'unexplained' when the invoice came from another system: the paid amount
 * the migration brought has no rows either, so what is unexplained may be
 * that payment and not this verifikat's. Nothing is taken back then;
 * assertPaymentStornoTakesBackItsOwn refuses the storno before it is posted.
 */
async function paidWithoutRow(
  supabase: SupabaseClient,
  companyId: string,
  entry: Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>,
  paidAmount: number,
): Promise<number | 'nothing_to_revert' | 'unread' | 'unexplained'> {
  const supplier = entry.source_type.startsWith('supplier_invoice')
  const { data, error } = supplier
    ? await supabase
        .from('supplier_invoice_payments')
        .select('amount')
        .eq('supplier_invoice_id', entry.source_id)
        .eq('company_id', companyId)
    : await supabase
        .from('invoice_payments')
        .select('amount')
        .eq('invoice_id', entry.source_id)
        .eq('company_id', companyId)
  if (error) {
    log.error('Failed to read the other payments for payment reversal: aborting status sync', error, {
      companyId,
      journalEntryId: entry.id,
      invoiceId: entry.source_id,
    })
    return 'unread'
  }
  const rows = (data ?? []) as Array<{ amount: number }>
  const unrowed = rows.length === 0
    ? Number(paidAmount)
    : roundOre(Number(paidAmount) - sumOre(rows.map((row) => Number(row.amount))))
  // Toward the invoice's own sign: a supplier's credit is settled below zero.
  const onOwnSide = Number(paidAmount) < 0 ? unrowed < 0 : unrowed > 0
  if (onOwnSide) {
    const migrated = await supabase
      .from('migration_source_records')
      .select('id')
      .eq('company_id', companyId)
      .eq('resource', supplier ? 'supplierInvoices' : 'salesInvoices')
      .eq('target_id', entry.source_id)
      .limit(1)
    if (migrated.error) {
      log.error('Failed to read where the invoice came from for payment reversal: aborting status sync', migrated.error, {
        companyId,
        journalEntryId: entry.id,
        invoiceId: entry.source_id,
      })
      return 'unread'
    }
    if (((migrated.data ?? []) as unknown[]).length > 0) {
      log.warn('Payment reversal cannot tell its own share from a migrated paid amount: invoice left as it is', {
        companyId,
        journalEntryId: entry.id,
        invoiceId: entry.source_id,
      })
      return 'unexplained'
    }
  }
  if (rows.length === 0) return paidAmount
  return onOwnSide ? unrowed : 'nothing_to_revert'
}

/**
 * Refuses, before anything is written, the storno of a payment verifikat that
 * no payment row names when it cannot tell what that verifikat put on its
 * invoice (paidWithoutRow answers 'unexplained'): the invoice came from
 * another system with a paid amount no payment row records, and a storno
 * that took it back would show the invoice as less paid than it is. Linked to
 * the invoice as its payment first, the verifikat has a row, and its storno
 * takes back exactly that row's amount.
 *
 * A verifikat a payment row names, a samlingsverifikat, a credit note's
 * refund and any other source type pass, as does an invoice that is gone. Throws on a read error: a
 * storno whose effect on the invoice cannot be read is not posted.
 */
export async function assertPaymentStornoTakesBackItsOwn(
  supabase: SupabaseClient,
  companyId: string,
  entry: Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>,
): Promise<void> {
  if (!isPaymentSourceType(entry.source_type) || !entry.source_id) return
  const links = await loadPaymentEntryLinks(supabase, companyId, entry)
  if (!links || links.paymentRows.length > 0) return
  const supplier = entry.source_type.startsWith('supplier_invoice')
  const { data, error } = supplier
    ? await supabase
        .from('supplier_invoices')
        .select('paid_amount, number:supplier_invoice_number')
        .eq('id', entry.source_id)
        .eq('company_id', companyId)
        .maybeSingle()
    : await supabase
        .from('invoices')
        .select('paid_amount, total, number:invoice_number, credited_invoice_id')
        .eq('id', entry.source_id)
        .eq('company_id', companyId)
        .maybeSingle()
  if (error) throw new Error(`payment storno: invoice lookup failed: ${error.message}`)
  if (!data) return
  const invoice = data as { paid_amount: number | null; total?: number | null; number: string | null; credited_invoice_id?: string | null }
  // A credit note's refund without a row undoes nothing on it (the sync above).
  if (!supplier && isCreditNoteDocument(invoice)) return
  const share = await paidWithoutRow(supabase, companyId, entry, Number(invoice.paid_amount ?? 0))
  if (share === 'unread') throw new Error('payment storno: the payments of the invoice could not be read')
  if (share === 'unexplained') {
    throw new UnexplainedPaidStornoError(entry.source_id, invoice.number, supplier ? 'supplier' : 'customer')
  }
}

/**
 * How much of its payment rows' amount a reversed verifikat had put on the
 * invoice. All of it, except for a payment that stopped between its
 * row and paid_amount (unlinkedVerifikatRefusal names it, and this storno is
 * the way out): then only what the other payments leave unexplained, so they
 * keep their share. Only rows on a posted verifikat are other payments.
 */
async function countedOfRows(
  supabase: SupabaseClient,
  companyId: string,
  entry: Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>,
  paidAmount: number | null,
  ownRowIds: readonly string[],
  ownAmount: number,
): Promise<number | 'unread'> {
  const { data, error } = entry.source_type.startsWith('supplier_invoice')
    ? await supabase
        .from('supplier_invoice_payments')
        .select('id, amount, journal_entry:journal_entries!journal_entry_id(status)')
        .eq('supplier_invoice_id', entry.source_id)
        .eq('company_id', companyId)
    : await supabase
        .from('invoice_payments')
        .select('id, amount, journal_entry:journal_entries!journal_entry_id(status)')
        .eq('invoice_id', entry.source_id)
        .eq('company_id', companyId)
  if (error) {
    log.error('Failed to read the other payments for payment reversal: aborting status sync', error, {
      companyId,
      journalEntryId: entry.id,
      invoiceId: entry.source_id,
    })
    return 'unread'
  }
  const others = ((data ?? []) as unknown as Array<{ id: string; amount: number; journal_entry: { status: string } | null }>)
    .filter((row) => !ownRowIds.includes(row.id) && row.journal_entry?.status === 'posted')
  const left = roundOre(Number(paidAmount ?? 0) - sumOre(others.map((row) => Number(row.amount))))
  // Between nothing and the rows' own amount, on its side of zero.
  return ownAmount < 0 ? Math.max(ownAmount, Math.min(0, left)) : Math.min(ownAmount, Math.max(0, left))
}

/**
 * A samlingsverifikat names no invoice (source_id is null), so each invoice
 * its payment rows paid is reverted on its own, by exactly its rows' share,
 * through the single-invoice path above: the same status, amount and bank
 * row rules as a payment verifikat of one invoice. Without this, its storno
 * left every invoice paid with a payment row on a reversed verifikat, and the
 * bank row could not be matched again (the row still named the old invoice).
 */
async function syncBatchPaymentEntry(
  supabase: SupabaseClient,
  companyId: string,
  entry: Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>,
  links: PaymentEntryLinks | null | undefined,
  options: PaymentSyncOptions,
): Promise<void> {
  let resolved = links ?? null
  if (!resolved) {
    try {
      resolved = await loadPaymentEntryLinks(supabase, companyId, entry)
    } catch (loadError) {
      log.error('Failed to read payment links for batch payment reversal: aborting status sync', loadError, {
        companyId,
        journalEntryId: entry.id,
      })
      return
    }
  }
  if (!resolved?.batchInvoices) return
  // One at a time: every invoice's release updates the same bank row.
  for (const invoice of resolved.batchInvoices) {
    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      companyId,
      { id: entry.id, source_type: entry.source_type, source_id: invoice.invoiceId },
      { paymentRows: invoice.paymentRows, transactionIds: resolved.transactionIds },
      options,
    )
  }
}

async function deletePaymentRows(
  supabase: SupabaseClient,
  companyId: string,
  table: 'invoice_payments' | 'supplier_invoice_payments',
  paymentRowIds: string[],
  entryId: string,
): Promise<void> {
  if (paymentRowIds.length === 0) return
  const { error } = await supabase
    .from(table)
    .delete()
    .eq('company_id', companyId)
    .in('id', paymentRowIds)
  if (error) {
    log.error('Failed to delete payment rows of reversed payment voucher', error, {
      companyId,
      journalEntryId: entryId,
      table,
      paymentRowIds,
    })
  }
}

/**
 * Detach any bank transactions still pointing at a reversed payment voucher so
 * the bank line returns to the inbox and becomes re-matchable. Without this, a
 * standalone storno (the reverse route / MCP reverse tool / delete-last-voucher)
 * leaves transactions.journal_entry_id pointing at a reversed JE: the match
 * POST refuses (invoice no longer matchable once we also fix its status) and the
 * line can't be re-booked or deleted. The match-invoice route already clears the
 * tx when IT stornos a conflicting auto-categorization JE; this covers every
 * other reversal path. After delete_last_voucher the pointer is already NULL
 * (ON DELETE SET NULL) but invoice_id/category/is_business are not, which kept
 * the line out of the inbox.
 *
 * Releases by id: the rows whose pointer named the entry (covers the link even
 * when the payment row was missing) and the payment rows' transaction ids
 * (covers a partial match that cleared journal_entry_id but left
 * invoice_id/category set), both loaded by loadPaymentEntryLinks. Only the
 * link/categorization columns are reset; the transaction row is preserved.
 */
async function releaseLinkedTransactions(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
  transactionIds: Array<string | null>,
  invoiceColumn: 'invoice_id' | 'supplier_invoice_id',
): Promise<void> {
  const txIds = [...new Set(transactionIds.filter((id): id is string => !!id))]
  if (txIds.length === 0) return

  const { data: released, error } = await supabase
    .from('transactions')
    .update({
      journal_entry_id: null,
      [invoiceColumn]: null,
      is_business: null,
      category: null,
    })
    .eq('company_id', companyId)
    .in('id', txIds)
    .select('id')
  if (error) {
    // Best-effort like the rest of the sync: the storno itself already
    // committed, but a failed release leaves the bank line stuck on a
    // reversed JE, so it must be observable.
    log.error('Failed to release transactions of reversed payment voucher', error, {
      companyId,
      journalEntryId: entryId,
      transactionIds: txIds,
    })
  } else if (released && released.length > 0) {
    // transactions has no write_audit_log trigger, so the clearing of the
    // link/categorization columns is logged here for incident reconstruction.
    log.info('Released bank transactions from reversed payment voucher', {
      companyId,
      journalEntryId: entryId,
      invoiceColumn,
      transactionIds: released.map((r) => (r as { id: string }).id),
    })
  }
}
