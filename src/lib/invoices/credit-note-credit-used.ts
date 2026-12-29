import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { fetchIssueBookedFacts } from '@/lib/bookkeeping/ledger-carried-sek'
import { dbError } from '@/lib/errors/db-error'
import { equalOre, roundOre } from '@/lib/money'
import {
  creditNoteCreditUsed,
  type CreditNoteLink,
  type CreditNoteSettlementRow,
} from '@/lib/reports/credit-note-settlement'

/**
 * The credit these kronor credit notes have already paid other invoices with
 * (a set-off: payment rows naming the credit note's verifikat on another
 * invoice, link_invoice_to_voucher), keyed by credit note id. The
 * kundreskontra's own reading (creditNoteCreditUsed), so a set-off takes off
 * 1510 here what it does there: the öre the paid invoice's issue booked, and
 * the whole credit when it paid an invoice in another currency. One whose
 * whole credit is used is used to its whole total, which is what the plan
 * reads: 1 000,25 of a credit note that put 1 000 on 1510.
 *
 * The refund door and the credit note's page both plan the refund on it
 * (planCreditNoteRefund). Null when a row can not be read as kronor: nothing
 * is guessed. Throws on a read error. Browser-safe: the page reads with the
 * browser client.
 */
export async function readCreditNoteCreditUsed(
  supabase: Pick<SupabaseClient, 'from' | 'rpc'>,
  companyId: string,
  creditNotes: readonly Omit<CreditNoteSettlementRow, 'credit_links'>[],
): Promise<Map<string, number> | null> {
  const entryIds = creditNotes.flatMap((note) => note.journal_entry_id ?? [])
  if (entryIds.length === 0) return new Map()
  const { data, error } = await supabase
    .from('invoice_payments')
    .select('id, invoice_id, journal_entry_id, amount, currency, payment_exchange_rate, payment_date')
    .eq('company_id', companyId)
    .in('journal_entry_id', entryIds)
    .order('id')
  if (error) throw dbError(error, 'credit note set-offs')
  const links = ((data ?? []) as Omit<CreditNoteLink, 'invoice'>[]).map((row): CreditNoteLink => ({ ...row, invoice: null }))
  if (links.length === 0) return new Map()
  if (links.some((link) => !isLedgerCurrency(link.currency) && link.payment_exchange_rate == null)) return null

  const issueOre = await fetchIssueBookedFacts(supabase, companyId, [
    ...creditNotes.map((note) => note.id),
    ...links.map((link) => link.invoice_id),
  ])
  const used = creditNoteCreditUsed(
    creditNotes.map((note) => ({
      ...note,
      credit_links: links.filter((link) => link.journal_entry_id === note.journal_entry_id),
    })),
    undefined,
    issueOre,
  )
  for (const note of creditNotes) {
    const total = roundOre(Number(note.total) || 0)
    const ore = issueOre.get(note.id)?.ore
    if (ore && equalOre(used.get(note.id) ?? 0, Math.abs(roundOre(total + ore)))) used.set(note.id, Math.abs(total))
  }
  return used
}
