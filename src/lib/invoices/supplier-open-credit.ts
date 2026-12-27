import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { isStandaloneSupplierCredit } from '@/lib/invoices/supplier-credit-setoff/plan'
import { chunk } from '@/lib/utils'

/**
 * The vouchers among `journalEntryIds` that register a supplier's credit kept
 * as an invoice of its own (isStandaloneSupplierCredit). Such a verifikat pays
 * no other invoice: the credit is that invoice's open balance, and the set-off
 * settles both. link_supplier_invoice_to_voucher refuses it the same way
 * (20261227193710). Throws when a read fails.
 */
export async function openCreditRegistrationIds(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const part of chunk([...journalEntryIds], 200)) {
    const { data, error } = await supabase
      .from('supplier_invoices')
      .select('registration_journal_entry_id, total, is_credit_note')
      .eq('company_id', companyId)
      .in('registration_journal_entry_id', part)
      .lt('total', 0)
    if (error) throw dbError(error, 'supplier credits on the vouchers')
    for (const row of (data ?? []) as Array<{
      registration_journal_entry_id: string | null
      total: number
      is_credit_note: boolean | null
    }>) {
      if (row.registration_journal_entry_id && isStandaloneSupplierCredit(row)) ids.add(row.registration_journal_entry_id)
    }
  }
  return ids
}
