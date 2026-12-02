/**
 * Whether an agent's send (gnubok_send_invoice, its staging and its approval)
 * may email a kreditfaktura to the customer.
 *
 * It emails one that is issued (status sent), linked to its original and
 * finished: the original credited and, where the credit books, the credit's
 * own verifikat linked. That is a credit note the dashboard's send route
 * delivers as it stands (its delivery of a credit note already sent), after
 * that route first completes an unfinished issue, which books. An agent's
 * send books nothing, so it refuses an unfinished one instead and the person
 * completes it on the credit note's page.
 *
 * The rest keeps the refusals every send door gives a credit note
 * (creditNoteSendRefusal in lib/pending-operations/commit.ts): a draft is
 * issued and sent from its page, one without a link is not issued as an
 * invoice, a cancelled one is no document, and one past sent (refunded)
 * keeps its PDF download.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { creditNoteNeedsJournalEntry } from '@/lib/bookkeeping/booking-mode'
import { isAccountingMethod } from '@/lib/company/accounting-method'
import { dbError } from '@/lib/errors/db-error'
import type { Invoice } from '@/types'

export type CreditNoteEmailRefusalCode =
  | 'INVOICE_SEND_CANCELLED'
  | 'INVOICE_SEND_CREDIT_NOTE_DRAFT'
  | 'INVOICE_CREDIT_NOTE_NOT_ISSUABLE'
  | 'INVOICE_SEND_CREDIT_NOTE_ISSUED'
  | 'INVOICE_CREDIT_ORIGINAL_NOT_FOUND'
  | 'INVOICE_SEND_CREDIT_NOTE_INCOMPLETE'

/** The original a credit note's email reads: its number for the PDF, its state for the check. */
export interface CreditNoteEmailOriginal {
  id: string
  invoice_number: string | null
  external_invoice_number: string | null
  status: string
  journal_entry_id: string | null
  paid_at: string | null
  paid_amount: number | null
  total: number | null
}

type CreditNoteRow = Pick<Invoice, 'status' | 'credited_invoice_id' | 'journal_entry_id'>

/** The code that says why the credit note is not emailed, or null when it is. Pure. */
export function creditNoteEmailRefusal(
  creditNote: CreditNoteRow,
  original: Pick<CreditNoteEmailOriginal, 'status' | 'journal_entry_id' | 'paid_at' | 'paid_amount'> | null,
  accountingMethod: string | null | undefined,
): CreditNoteEmailRefusalCode | null {
  if (creditNote.status === 'cancelled') return 'INVOICE_SEND_CANCELLED'
  const originalId = creditNote.credited_invoice_id
  if (creditNote.status === 'draft') {
    return originalId ? 'INVOICE_SEND_CREDIT_NOTE_DRAFT' : 'INVOICE_CREDIT_NOTE_NOT_ISSUABLE'
  }
  if (creditNote.status !== 'sent' || !originalId) return 'INVOICE_SEND_CREDIT_NOTE_ISSUED'
  if (!original) return 'INVOICE_CREDIT_ORIGINAL_NOT_FOUND'
  // An unreadable method asks for the verifikat, as faktureringsmetoden
  // does: the stricter answer.
  const needsEntry =
    !isAccountingMethod(accountingMethod) || creditNoteNeedsJournalEntry(accountingMethod, original)
  const finished = original.status === 'credited' && (!needsEntry || !!creditNote.journal_entry_id)
  return finished ? null : 'INVOICE_SEND_CREDIT_NOTE_INCOMPLETE'
}

/**
 * The original of an issued, linked credit note, or null when there is none
 * to read (not issued, no link, or the row is gone). A failed read throws.
 */
export async function readCreditNoteEmailOriginal(
  supabase: SupabaseClient,
  companyId: string,
  creditNote: CreditNoteRow,
): Promise<CreditNoteEmailOriginal | null> {
  const originalId = creditNote.credited_invoice_id
  if (creditNote.status !== 'sent' || !originalId) return null
  const { data, error } = await supabase
    .from('invoices')
    .select('id, invoice_number, external_invoice_number, status, journal_entry_id, paid_at, paid_amount, total')
    .eq('id', originalId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw dbError(error)
  return (data as CreditNoteEmailOriginal | null) ?? null
}
