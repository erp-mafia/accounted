/**
 * The supplier's credits that are in the register already, asked before a
 * credit note is registered on its own: Kreditera's kreditfakturor
 * (is_credit_note, stored in magnitudes) and the ones registered below zero.
 * The invoice such a credit closed is no longer there to be matched, so a
 * credit note that names no invoice reads as a new one.
 *
 * The same number is the same credit note. The same amount alone may be
 * another one (a fixed fee credited twice), so that is for a person to judge.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { creditAmount, normalizeInvoiceNumber } from './credit-target'

export interface RegisteredCredit {
  id: string
  supplier_invoice_number: string | null
  invoice_date: string
  /** True for Kreditera's kreditfaktura of an invoice, false for one registered on its own. */
  is_credit_note: boolean | null
  created_at: string
}

type CreditRow = RegisteredCredit & { total: number | string; currency: string; status: string }

/** The supplier's registered credits that may be this one, the newest first. No `currency` is kronor, as it is registered. */
export async function findRegisteredCredits(
  supabase: SupabaseClient,
  companyId: string,
  credit: { supplierId: string; number: string | null; total: number | null; currency: string | null },
): Promise<{ sameNumber: RegisteredCredit[]; sameAmount: RegisteredCredit[] }> {
  const rows = await fetchAllRows<CreditRow>(({ from, to }) =>
    supabase
      .from('supplier_invoices')
      .select('id, supplier_invoice_number, invoice_date, total, currency, status, is_credit_note, created_at')
      .eq('company_id', companyId)
      .eq('supplier_id', credit.supplierId)
      .neq('status', 'reversed')
      .or('is_credit_note.eq.true,total.lt.0')
      .order('invoice_date', { ascending: false })
      .order('id')
      .range(from, to),
  )
  // One below zero that was credited itself counts no more, nor does the row that credited it.
  const registered = rows
    .map((row) => ({ ...row, total: Number(row.total) }))
    .filter((row) => (row.is_credit_note ? row.total > 0 : isCreditNoteDocument(row) && row.status !== 'credited'))
  const number = normalizeInvoiceNumber(credit.number)
  const amount = creditAmount(credit.total)
  const sameCurrency = (row: CreditRow) => (isLedgerCurrency(credit.currency) ? isLedgerCurrency(row.currency) : row.currency === credit.currency)
  return {
    sameNumber: number ? registered.filter((row) => normalizeInvoiceNumber(row.supplier_invoice_number) === number) : [],
    sameAmount: amount === null
      ? []
      : registered.filter((row) => creditAmount(row.total) === amount && sameCurrency(row)),
  }
}
