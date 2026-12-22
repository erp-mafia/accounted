/**
 * Reads the supplier voucher link judges beside the verifikat itself, as the
 * RPC (link_supplier_invoice_to_voucher, 20261222120000) judges them. Their
 * own module, so the matcher's tests can stub them without a queue slot.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { isStandaloneSupplierCredit } from '@/lib/invoices/supplier-credit-setoff/plan'

/**
 * The latest year end of a posted payable kontantmetod cut-off, or null when
 * there is none. On the 19xx sides (bank_credit, bank_debit) a row dated on or
 * before it, for an invoice dated on or before it, contradicts what the cut-off
 * counted as a skuld: the RPC refuses it with LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED
 * (20261222120000, same predicate). A failed read throws.
 */
export async function latestPayableCutoffEnd(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const { data: cutoffs, error } = await supabase
    .from('kontantmetod_cutoff_entries')
    .select('journal_entry_id, fiscal_period_id')
    .eq('company_id', companyId)
    .eq('kind', 'payable')
  if (error) throw dbError(error, 'payable cut-offs')
  const rows = (cutoffs ?? []) as Array<{ journal_entry_id: string; fiscal_period_id: string }>
  if (rows.length === 0) return null
  const [{ data: entries, error: entriesError }, { data: periods, error: periodsError }] = await Promise.all([
    supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('status', 'posted')
      .in('id', Array.from(new Set(rows.map((r) => r.journal_entry_id)))),
    supabase.from('fiscal_periods').select('id, period_end')
      .in('id', Array.from(new Set(rows.map((r) => r.fiscal_period_id)))),
  ])
  if (entriesError) throw dbError(entriesError, 'payable cut-off verifikat')
  if (periodsError) throw dbError(periodsError, 'payable cut-off periods')
  const posted = new Set(((entries ?? []) as Array<{ id: string }>).map((e) => e.id))
  const periodEnd = new Map(((periods ?? []) as Array<{ id: string; period_end: string }>).map((p) => [p.id, p.period_end]))
  let latest: string | null = null
  for (const row of rows) {
    const end = periodEnd.get(row.fiscal_period_id)
    if (posted.has(row.journal_entry_id) && end && (latest === null || end > latest)) latest = end
  }
  return latest
}

/** Whether a posted payable cut-off ending `cutoffEnd` covers both dates (the RPC's predicate). */
export function cutoffCovers(cutoffEnd: string | null, voucherDate: string, invoiceDate: string): boolean {
  return cutoffEnd !== null && cutoffEnd >= voucherDate && cutoffEnd >= invoiceDate
}

/**
 * The invoices among `invoiceIds` whose rows are refunds on 19xx (bank_debit: a
 * kontantmetod credit note with no registration verifikat), not 244x credits.
 * Both write negative rows; on ap_credit only the 244x ones use the 244x credit
 * (the RPC's same exclusion), while on bank_debit every refund row uses the
 * 19xx debit. A failed read throws.
 */
export async function bankRefundInvoiceIds(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
): Promise<Set<string>> {
  if (invoiceIds.length === 0) return new Set()
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('accounting_method')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw dbError(settingsError, 'accounting method')
  if ((settings as { accounting_method?: string | null } | null)?.accounting_method !== 'cash') return new Set()
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id, total, is_credit_note, registration_journal_entry_id')
    .eq('company_id', companyId)
    .in('id', Array.from(new Set(invoiceIds)))
  if (error) throw dbError(error, 'linked invoices')
  return new Set(
    ((data ?? []) as Array<{ id: string; total: number; is_credit_note: boolean | null; registration_journal_entry_id: string | null }>)
      .filter((r) => !r.registration_journal_entry_id && isStandaloneSupplierCredit({ total: Number(r.total), is_credit_note: r.is_credit_note }))
      .map((r) => r.id),
  )
}
