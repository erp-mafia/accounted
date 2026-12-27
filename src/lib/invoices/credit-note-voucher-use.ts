import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { creditNoteRefundedAmount } from '@/lib/invoices/credit-note-refund-plan'
import { AMOUNT_TOLERANCE, type VoucherPaymentUse } from '@/lib/invoices/voucher-matching-shared'
import { chunk } from '@/lib/utils'

/**
 * What a kreditfaktura has paid back of the credit on its own verifikat, per
 * verifikat, as a use of that voucher. The refund has a verifikat of its own,
 * so no payment row on the credit note's shows it. link_invoice_to_voucher
 * counts it the same way (20261227193710), so a credit is never both refunded
 * and used on another invoice. Throws when a read fails.
 */
export async function creditNoteRefundUses(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<Map<string, VoucherPaymentUse>> {
  const byEntry = new Map<string, VoucherPaymentUse>()
  for (const part of chunk([...journalEntryIds], 100)) {
    const { data, error } = await supabase
      .from('invoices')
      .select('id, journal_entry_id, credited_invoice_id, total, paid_amount, currency')
      .eq('company_id', companyId)
      .in('journal_entry_id', part)
      .not('credited_invoice_id', 'is', null)
    if (error) throw dbError(error, 'credit notes on the vouchers')
    for (const row of (data ?? []) as Array<{
      id: string
      journal_entry_id: string | null
      credited_invoice_id: string | null
      total: number | null
      paid_amount: number | null
      currency: string | null
    }>) {
      const refunded = creditNoteRefundedAmount(row)
      if (!row.journal_entry_id || refunded <= AMOUNT_TOLERANCE) continue
      byEntry.set(row.journal_entry_id, {
        invoiceId: row.id,
        amount: refunded,
        currency: row.currency,
        creditTotal: Math.abs(Number(row.total) || 0),
      })
    }
  }
  return byEntry
}
