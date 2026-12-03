/**
 * A storno of an expense claim's verifikat (source_type expense_claim),
 * refused while the claim stands.
 *
 * reverseEntry() (lib/bookkeeping/engine.ts) runs the check through the
 * reversal hook list (lib/composition/reversal-hooks.ts) before anything is
 * written. A storno of the verifikat alone would leave the claim in the
 * register against a cost and a debt the ledger no longer holds: an unpaid
 * claim would still be offered for a payout, and a paid one's payout would
 * clear a debt that is gone.
 *
 * What the refusal names follows what Ta bort (deleteExpenseClaim,
 * expense-claims-service.ts) answers for the claim, so it never names a step
 * that refuses:
 *   - registered, on no payslip or on a draft run's: Ta bort, which reverses
 *     the verifikat and removes the claim together. Its own storno passes the
 *     reverseEntry option expenseClaimRemoval and is let through by the hook
 *     list.
 *   - paid out, or on the payslip of a run past draft (repaid with the
 *     salary): Ta bort refuses both, and no step undoes a payout, so the
 *     verifikat is corrected instead (Rätta); a correction moves the claim's
 *     pointer to the corrected verifikat (correction-payment-relink.ts).
 *
 * The claim is the one whose journal_entry_id names the verifikat. A
 * verifikat no claim points at passes (a removed claim's is reversed already).
 *
 * After the storno, a supplier invoice the verifikat paid goes back to unpaid
 * (reopenSupplierInvoicesPaidByClaimVerifikat).
 *
 * Kept free of engine imports so the engine can reach it through the
 * composition seam without a cycle.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { PaidExpenseClaimStornoError, RegisteredExpenseClaimStornoError } from '@/lib/bookkeeping/errors'
import { syncInvoiceStatusFromPaymentEntry } from '@/lib/bookkeeping/payment-sync'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { readPayslipLinesForClaims } from '@/lib/salary/expense-claim-payout-state'

const log = createLogger('expenses/claim-verifikat-reversal')

/**
 * Throws RegisteredExpenseClaimStornoError when the claim the verifikat books
 * can be removed with Ta bort, and PaidExpenseClaimStornoError when it is paid
 * out or repaid with the salary.
 */
export async function assertExpenseClaimVerifikatReversible(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('expense_claims')
    .select('id, status')
    .eq('company_id', companyId)
    .eq('journal_entry_id', journalEntryId)
  if (error) throw new Error(`expense claim verifikat: lookup by voucher failed: ${error.message}`)
  const claim = ((data ?? []) as Array<{ id: string; status: string }>)[0]
  if (!claim) return
  if (claim.status === 'paid') throw new PaidExpenseClaimStornoError(claim.id)

  // On the payslip of a run past draft the salary repays the claim, and Ta
  // bort refuses it (ON_PAYSLIP); on a draft run's, Ta bort takes the line off.
  const line = (await readPayslipLinesForClaims(supabase, companyId, [claim.id])).get(claim.id)
  const run = line?.salary_run
  if (run && run.status !== 'draft') throw new PaidExpenseClaimStornoError(claim.id)
  throw new RegisteredExpenseClaimStornoError(claim.id)
}

/**
 * After the storno: every supplier invoice the verifikat paid goes back to
 * unpaid.
 *
 * A supplier invoice registered as paid with private funds is booked as an
 * utlägg (supplier-invoices/create.ts): the claim's verifikat is its whole
 * booking and its payment, named by its supplier_invoice_payments row and its
 * payment_journal_entry_id. Ta bort on the claim reverses that verifikat and
 * removes the claim, and the invoice stayed paid by a reversed verifikat: it
 * read as paid with nothing in the books behind it, and could not be removed
 * either, since only an unpaid invoice can.
 *
 * It now takes the revert a reversed payment verifikat runs
 * (syncInvoiceStatusFromPaymentEntry): the payment row goes, nothing is
 * paid, and it rests where its due date and attest put it. That is what
 * delete_last_voucher already does when this verifikat is deleted instead,
 * which also drops "paid with private funds" once nothing is paid, as here.
 * The invoice is then an ordinary unbooked one: Bokför books it again, or it
 * is removed.
 *
 * Read by the rows and the pointer that name the verifikat, so it also finds
 * them on a correction, which they follow (correction-payment-relink.ts). A
 * verifikat no supplier invoice names changes nothing, and neither does one
 * whose invoice is no longer paid. A credited invoice stays credited and
 * only loses the payment (dropPaymentOfCreditedInvoice). Never throws: the
 * storno stands either way, so a failure is logged instead.
 */
export async function reopenSupplierInvoicesPaidByClaimVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
): Promise<void> {
  const [rows, pointers] = await Promise.all([
    supabase
      .from('supplier_invoice_payments')
      .select('supplier_invoice_id')
      .eq('company_id', companyId)
      .eq('journal_entry_id', journalEntryId),
    supabase
      .from('supplier_invoices')
      .select('id')
      .eq('company_id', companyId)
      .eq('payment_journal_entry_id', journalEntryId),
  ])
  const readError = rows.error ?? pointers.error
  if (readError) {
    log.error('supplier invoices paid by a reversed utlägg verifikat could not be read', readError as unknown as Error, {
      companyId,
      journalEntryId,
    })
    return
  }
  const namedIds = new Set([
    ...((rows.data ?? []) as Array<{ supplier_invoice_id: string }>).map((row) => row.supplier_invoice_id),
    ...((pointers.data ?? []) as Array<{ id: string }>).map((invoice) => invoice.id),
  ])
  if (namedIds.size === 0) return
  // An invoice the verifikat left paid goes back to unpaid. A credited one
  // stays credited with nothing remaining, since its credit note stands:
  // reopened, it would read as owed in full beside it.
  const named = await supabase
    .from('supplier_invoices')
    .select('id, status')
    .eq('company_id', companyId)
    .in('id', [...namedIds])
    .in('status', ['paid', 'partially_paid', 'credited'])
  if (named.error) {
    log.error('supplier invoices paid by a reversed utlägg verifikat could not be read', named.error as unknown as Error, {
      companyId,
      journalEntryId,
    })
    return
  }
  for (const { id: invoiceId, status } of (named.data ?? []) as Array<{ id: string; status: string }>) {
    if (status === 'credited') {
      await dropPaymentOfCreditedInvoice(supabase, companyId, journalEntryId, invoiceId)
    } else {
      // The verifikat is the invoice's payment verifikat, read as one.
      await syncInvoiceStatusFromPaymentEntry(supabase, companyId, {
        id: journalEntryId,
        source_type: 'supplier_invoice_paid',
        source_id: invoiceId,
      })
    }
    const { error } = await supabase
      .from('supplier_invoices')
      .update({ paid_with_private_funds: false })
      .eq('company_id', companyId)
      .eq('id', invoiceId)
      .eq('paid_with_private_funds', true)
      .eq('paid_amount', 0)
    if (error) {
      log.error('reopened supplier invoice still reads paid with private funds', error as unknown as Error, {
        companyId,
        journalEntryId,
        supplierInvoiceId: invoiceId,
      })
    }
  }
}

/**
 * A credited invoice the reversed verifikat paid: it stays 'credited' with
 * nothing remaining, and only the payment that no longer stands leaves it
 * (its row, its share of paid_amount, the pointer). Left on the invoice, that
 * row would be counted by Ångra kreditering (restoredAfterUncredit), which
 * would put the invoice back to paid by the reversed verifikat.
 */
async function dropPaymentOfCreditedInvoice(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
  invoiceId: string,
): Promise<void> {
  const [rows, invoice] = await Promise.all([
    supabase
      .from('supplier_invoice_payments')
      .select('id, amount')
      .eq('company_id', companyId)
      .eq('supplier_invoice_id', invoiceId)
      .eq('journal_entry_id', journalEntryId),
    supabase
      .from('supplier_invoices')
      .select('paid_amount')
      .eq('company_id', companyId)
      .eq('id', invoiceId)
      .single(),
  ])
  const readError = rows.error ?? invoice.error
  if (readError || !invoice.data) {
    log.error('credited supplier invoice paid by a reversed utlägg verifikat could not be read', readError as unknown as Error, {
      companyId,
      journalEntryId,
      supplierInvoiceId: invoiceId,
    })
    return
  }
  const paymentRows = (rows.data ?? []) as Array<{ id: string; amount: number }>
  const paidAmount = Number((invoice.data as { paid_amount: number | null }).paid_amount ?? 0)
  // Without a row the verifikat paid it in full, as the payment revert reads it.
  const reversedAmount = paymentRows.length > 0
    ? roundOre(paymentRows.reduce((sum, row) => sum + Number(row.amount), 0))
    : paidAmount
  const { error: updateError } = await supabase
    .from('supplier_invoices')
    .update({ paid_amount: Math.max(0, roundOre(paidAmount - reversedAmount)), paid_at: null, payment_journal_entry_id: null })
    .eq('company_id', companyId)
    .eq('id', invoiceId)
    .eq('status', 'credited')
  if (updateError) {
    log.error('credited supplier invoice could not drop the reversed payment', updateError as unknown as Error, {
      companyId,
      journalEntryId,
      supplierInvoiceId: invoiceId,
    })
    return
  }
  if (paymentRows.length === 0) return
  const { error: deleteError } = await supabase
    .from('supplier_invoice_payments')
    .delete()
    .eq('company_id', companyId)
    .in('id', paymentRows.map((row) => row.id))
  if (deleteError) {
    log.error('payment row of a reversed utlägg verifikat could not be removed', deleteError as unknown as Error, {
      companyId,
      journalEntryId,
      supplierInvoiceId: invoiceId,
    })
  }
}
