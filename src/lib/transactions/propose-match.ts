import type { SupabaseClient } from '@supabase/supabase-js'
import { MATCH_DATE_RANGE_DAYS, runReconciliation } from '@/lib/reconciliation/bank-reconciliation'
import { createLogger } from '@/lib/logger'

const log = createLogger('transactions/propose-match')

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/**
 * Give one open bank row the verifikat the matcher proposes for it, as a suggestion to review
 * (never a link). For a row coming back from Ignorerade: it was out of every sweep while ignored,
 * so nothing proposed what the books already hold (a transfer whose other bank row holds the
 * verifikat). The run is the sweep's own (transfers included), on the row's bank
 * account and its dates ± the match window, read only; the write takes a row still open and
 * without a proposal. Returns the verifikat proposed, or null. Best effort: never throws.
 */
export async function proposeMatchForRow(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  transactionId: string,
): Promise<string | null> {
  try {
    const { data: row } = await supabase.from('transactions')
      .select('id, date, currency, cash_account_id, journal_entry_id, is_ignored, potential_journal_entry_id')
      .eq('company_id', companyId).eq('id', transactionId).maybeSingle()
    const tx = row as { id: string; date: string; currency: string | null; cash_account_id: string | null; journal_entry_id: string | null; is_ignored: boolean; potential_journal_entry_id: string | null } | null
    if (!tx || tx.journal_entry_id || tx.is_ignored || tx.potential_journal_entry_id || !tx.cash_account_id) return null
    const { data: account } = await supabase.from('cash_accounts')
      .select('ledger_account, currency, is_primary').eq('company_id', companyId).eq('id', tx.cash_account_id).maybeSingle()
    const acc = account as { ledger_account: string; currency: string | null; is_primary: boolean | null } | null
    if (!acc) return null

    const run = await runReconciliation(supabase, companyId, userId, {
      dryRun: true,
      accountNumber: acc.ledger_account,
      currency: acc.currency ?? tx.currency ?? 'SEK',
      cashAccountId: tx.cash_account_id,
      includeUnassigned: Boolean(acc.is_primary),
      dateFrom: addDays(tx.date, -MATCH_DATE_RANGE_DAYS),
      dateTo: addDays(tx.date, MATCH_DATE_RANGE_DAYS),
    })
    const match = run.matches.find((m) => m.transaction.id === tx.id)
    if (!match) return null
    const { data: written } = await supabase.from('transactions')
      .update({
        potential_journal_entry_id: match.glLine.journal_entry_id,
        potential_match_method: match.method,
        potential_match_confidence: match.confidence,
      })
      .eq('company_id', companyId).eq('id', tx.id)
      .is('journal_entry_id', null).is('potential_journal_entry_id', null).eq('is_ignored', false)
      .select('id')
    return written && written.length > 0 ? match.glLine.journal_entry_id : null
  } catch (error) {
    // A suggestion only: the restored row stays open and the next sweep proposes again.
    log.warn('Match proposal for a restored bank row failed', { transactionId, error })
    return null
  }
}
