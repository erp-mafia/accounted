import type { SupabaseClient } from '@supabase/supabase-js'
import { REFERENCE_MATCH_RANGE_DAYS, runReconciliation } from '@/lib/reconciliation/bank-reconciliation'
import { DEFAULT_SETTLEMENT_ACCOUNT } from '@/lib/reconciliation/cash-account-scope'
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
 * verifikat). The run is the sweep's own (transfers included), scoped as the sweep scopes it: the
 * row's bank account, or for a row on no account the primary account (which claims unassigned rows),
 * or without any bank account the settlement account. It reads the row's dates ± the reference
 * window (the widest a match reaches; the matcher keeps amount-only matches to its own few days),
 * read only; the write takes a row still open and without a proposal. Returns the verifikat
 * proposed, or null. Best effort: never throws, and a failed read or write is logged.
 */
export async function proposeMatchForRow(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  transactionId: string,
): Promise<string | null> {
  try {
    const { data: row, error: rowError } = await supabase.from('transactions')
      .select('id, date, currency, cash_account_id, journal_entry_id, is_ignored, potential_journal_entry_id')
      .eq('company_id', companyId).eq('id', transactionId).maybeSingle()
    if (rowError) throw rowError
    const tx = row as { id: string; date: string; currency: string | null; cash_account_id: string | null; journal_entry_id: string | null; is_ignored: boolean; potential_journal_entry_id: string | null } | null
    if (!tx || tx.journal_entry_id || tx.is_ignored || tx.potential_journal_entry_id) return null
    // The row's own account, or for an unassigned row the primary one, which claims those.
    const accounts = supabase.from('cash_accounts').select('id, ledger_account, currency, is_primary').eq('company_id', companyId)
    const { data: account, error: accountError } = await (tx.cash_account_id
      ? accounts.eq('id', tx.cash_account_id)
      : accounts.eq('is_primary', true)).limit(1).maybeSingle()
    if (accountError) throw accountError
    const acc = account as { id: string; ledger_account: string; currency: string | null; is_primary: boolean | null } | null
    if (!acc && tx.cash_account_id) return null
    if (!acc) {
      // A company with no bank account at all: the sweep's own legacy scope.
      const { count, error: countError } = await supabase.from('cash_accounts').select('id', { count: 'exact', head: true }).eq('company_id', companyId)
      if (countError) throw countError
      if ((count ?? 0) > 0) return null
    }

    const run = await runReconciliation(supabase, companyId, userId, {
      dryRun: true,
      accountNumber: acc?.ledger_account ?? DEFAULT_SETTLEMENT_ACCOUNT,
      currency: acc?.currency ?? tx.currency ?? 'SEK',
      cashAccountId: acc?.id,
      includeUnassigned: acc ? Boolean(acc.is_primary) : true,
      dateFrom: addDays(tx.date, -REFERENCE_MATCH_RANGE_DAYS),
      dateTo: addDays(tx.date, REFERENCE_MATCH_RANGE_DAYS),
    })
    const match = run.matches.find((m) => m.transaction.id === tx.id)
    if (!match) return null
    const { data: written, error: writeError } = await supabase.from('transactions')
      .update({
        potential_journal_entry_id: match.glLine.journal_entry_id,
        potential_match_method: match.method,
        potential_match_confidence: match.confidence,
      })
      .eq('company_id', companyId).eq('id', tx.id)
      .is('journal_entry_id', null).is('potential_journal_entry_id', null).eq('is_ignored', false)
      .select('id')
    if (writeError) throw writeError
    return written && written.length > 0 ? match.glLine.journal_entry_id : null
  } catch (error) {
    // A suggestion only: the restored row stays open and the next sweep proposes again.
    log.warn('Match proposal for a restored bank row failed', { transactionId, error })
    return null
  }
}
