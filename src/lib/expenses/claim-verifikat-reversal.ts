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
 *     list, unless the claim was paid out since Ta bort read it.
 *   - paid out, or on the payslip of a run past draft (repaid with the
 *     salary): Ta bort refuses both, so the verifikat is corrected instead
 *     (Rätta); a correction moves the claim's pointer to the corrected
 *     verifikat (correction-payment-relink.ts). A claim whose payout is
 *     reversed is registered again (payout-reversal.ts), as above.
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
import { readPayslipLinesForClaims } from '@/lib/salary/expense-claim-payout-state'

const log = createLogger('expenses/claim-verifikat-reversal')

async function claimOfVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
): Promise<{ id: string; status: string } | null> {
  const { data, error } = await supabase
    .from('expense_claims')
    .select('id, status')
    .eq('company_id', companyId)
    .eq('journal_entry_id', journalEntryId)
  if (error) throw new Error(`expense claim verifikat: lookup by voucher failed: ${error.message}`)
  return ((data ?? []) as Array<{ id: string; status: string }>)[0] ?? null
}

/**
 * Ta bort's own storno, asked right before it is written: throws
 * PaidExpenseClaimStornoError when the claim was paid out after Ta bort read it
 * as registered. Reversed all the same, the payout would clear a debt that is
 * gone.
 */
export async function assertRemovedClaimIsUnpaid(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
): Promise<void> {
  const claim = await claimOfVerifikat(supabase, companyId, journalEntryId)
  if (claim?.status === 'paid') throw new PaidExpenseClaimStornoError(claim.id)
}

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
  const claim = await claimOfVerifikat(supabase, companyId, journalEntryId)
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
 * only loses the payment, as in every payment revert. Never throws: the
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
    .select('id')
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
  for (const { id: invoiceId } of (named.data ?? []) as Array<{ id: string }>) {
    // The verifikat is the invoice's payment verifikat, read as one.
    await syncInvoiceStatusFromPaymentEntry(supabase, companyId, {
      id: journalEntryId,
      source_type: 'supplier_invoice_paid',
      source_id: invoiceId,
    })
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
