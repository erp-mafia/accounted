import type { SupabaseClient } from '@supabase/supabase-js'
import { hasOreToRound } from '@/lib/bookkeeping/invoice-rounding'
import { readLiveVoucherLines } from '@/lib/bookkeeping/live-voucher-lines'
import { creditNoteBookedOre } from '@/lib/invoices/credit-note-refund-plan'

/**
 * The öresavrundning a kreditfaktura's own verifikat booked
 * (creditNoteBookedOre), read off the verifikat as the ledger holds it now
 * (readLiveVoucherLines). The refund door and its dialog ask here, so both
 * pay back the same figure.
 *
 * Only a kronor credit note with öre in its total, or one that takes back its
 * original's (credited_ore_rounding), can have booked an öresavrundning; any
 * other costs no read. A verifikat that is not live
 * (reversed with no single correction) answers 0: the refund then pays back
 * the credit note's own figure, as it always did. Throws on a read error.
 * Browser-safe: the dialog reads with the browser client.
 */
export async function readCreditNoteBookedOre(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  creditNote: {
    total: number | string | null
    currency?: string | null
    journal_entry_id?: string | null
    credited_ore_rounding?: number | null
  },
): Promise<number> {
  if (!creditNote.journal_entry_id || !hasOreToRound(creditNote)) return 0
  const lines = await readLiveVoucherLines(supabase, companyId, creditNote.journal_entry_id, 'credit note verifikat')
  return lines ? creditNoteBookedOre(Number(creditNote.total), lines) : 0
}
