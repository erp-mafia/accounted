/**
 * The original's remaining_amount once its credit notes count: its open amount
 * (invoice-open-amount.ts) written back. The issue of a partial credit writes
 * it (lib/invoices/issue-credit-note.ts), and so do the storno of a kvittning
 * on an invoice credited in part after the set-off paid it
 * (lib/invoices/counterparty-setoff/reversal.ts) and the storno of a credit
 * note's refund (payment-sync.ts), which gives the credit back. In the
 * ledger's folder beside the rule, with no engine import: the engine reaches
 * those stornos through the composition seam.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { invoiceOpenAmount, type CreditNoteAgainstInvoice } from './invoice-open-amount'
import { equalOre, roundOre } from '@/lib/money'

/** The statuses of an original a credit moves: issued and not partly paid (creditNoteRefusal). */
export const ORIGINAL_STATUSES_A_CREDIT_SETTLES = ['sent', 'paid', 'overdue']

/** The statuses settleOriginalAfterPartialCredit writes from: a partly paid original too. */
const SETTLED_FROM = [...ORIGINAL_STATUSES_A_CREDIT_SETTLES, 'partially_paid']

/**
 * How often the original is read and written when another credit's write
 * moved its open amount between the read and the write.
 */
const SETTLE_ATTEMPTS = 3

interface OriginalRow {
  status: string
  total: number
  paid_amount: number | null
  /** NOT NULL in the table. */
  remaining_amount: number
  deduction_total: number | null
  deduction_reclaimed_total: number | null
  credit_notes: CreditNoteAgainstInvoice[] | null
}

const sameAmount = (a: number | null, b: number | null): boolean => (a == null ? b == null : b != null && equalOre(a, b))

/**
 * After a partial credit: the original keeps its payment state and its
 * remaining_amount becomes its open amount (invoice-open-amount.ts): what is
 * left once paid and every issued credit note are counted, floored at zero.
 * A compare-and-set on paid_amount and remaining_amount as read:
 *  - a payment recorded meanwhile is not overwritten (the call then fails and
 *    a retry reads it);
 *  - another credit's write meanwhile (two partial credits of one original at
 *    the same moment, one read before the other's credit note was issued) is
 *    read again and the open amount computed anew, so the write that lands
 *    last counts every issued credit note.
 * A partly paid original (a payment that reached it before the retry) is
 * settled too, and moves to 'paid' when payments and credits leave nothing
 * open. `changed` is false when the stored remaining already was the open
 * amount (a repair).
 */
export async function settleOriginalAfterPartialCredit(
  supabase: SupabaseClient,
  companyId: string,
  originalInvoiceId: string,
): Promise<{ moved: boolean; changed: boolean; error: { message: string; code?: string } | null }> {
  let previous: OriginalRow | null = null
  for (let attempt = 1; ; attempt++) {
    const { data: original, error: readError } = await supabase
      .from('invoices')
      .select(
        'id, status, total, paid_amount, remaining_amount, deduction_total, deduction_reclaimed_total, credit_notes:invoices!credited_invoice_id(status, creation_complete, total, deduction_total, paid_amount)',
      )
      .eq('id', originalInvoiceId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (readError || !original) {
      return { moved: false, changed: false, error: readError ?? { message: 'original invoice not found' } }
    }
    const row = original as OriginalRow
    // An original a credit no longer settles (credited in full, cancelled)
    // is left as it is.
    if (!SETTLED_FROM.includes(row.status)) return { moved: false, changed: false, error: null }
    // Read again for another credit's write only: the same payments and a
    // remaining amount that moved.
    if (
      previous &&
      !(sameAmount(row.paid_amount, previous.paid_amount) && !sameAmount(row.remaining_amount, previous.remaining_amount))
    ) {
      return { moved: false, changed: false, error: null }
    }
    const paid = Number(row.paid_amount ?? 0)
    const open = Math.max(
      0,
      invoiceOpenAmount(
        { total: Number(row.total), deduction_total: row.deduction_total, deduction_reclaimed_total: row.deduction_reclaimed_total },
        paid,
        row.credit_notes,
      ),
    )
    const settled = row.status === 'partially_paid' && open === 0
    const changed = settled || !equalOre(Number(row.remaining_amount), open)
    let write = supabase
      .from('invoices')
      .update({
        remaining_amount: roundOre(open),
        ...(settled ? { status: 'paid', paid_at: new Date().toISOString() } : {}),
      })
      .eq('id', originalInvoiceId)
      .eq('company_id', companyId)
      .in('status', SETTLED_FROM)
      .eq('remaining_amount', row.remaining_amount)
    // paid_amount has no default: an invoice nobody has paid can still carry
    // NULL, which paid_amount = 0 never matches. Compare it as it was read.
    write = row.paid_amount == null ? write.is('paid_amount', null) : write.eq('paid_amount', row.paid_amount)
    const { data, error } = await write.select('id')
    if (error) return { moved: false, changed, error }
    if (data && data.length > 0) return { moved: true, changed, error: null }
    if (attempt >= SETTLE_ATTEMPTS) return { moved: false, changed, error: null }
    previous = row
  }
}
