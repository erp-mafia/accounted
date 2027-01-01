import type { SupabaseClient } from '@supabase/supabase-js'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { formatAccountWithName } from '@/lib/bookkeeping/client-account-names'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { accountProposal, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { normalizeIban } from '@/lib/cash-accounts/ledger-slots'
import { findPairableCashAccountByIban, loadCounterLegTopology } from '@/lib/cash-accounts/service'
import type { Logger } from '@/lib/logger'
import type { Transaction } from '@/types'

/** How sure an IBAN of the company's own makes the move: the bank named the account, the person still reviews it. */
const OWN_ACCOUNT_CONFIDENCE = 0.95

/**
 * A move between two of the company's own accounts, for each open kronor row
 * whose counterparty IBAN is another of the company's cash accounts: the
 * same pairing the import's mapping engine uses (own-account-detector.ts,
 * findPairableCashAccountByIban), here for a row already in the list, whose
 * counterparty IBAN may have arrived after it (a Northmill sync names the
 * other account of an own-account transfer). Never to or from an account in
 * another currency, its own ledger, a twin of the row's account or a ledger
 * a reconnected account left behind: the same guards as a precedent transfer
 * (loadPrecedentTransfers). Throws on a failed read.
 */
export async function loadOwnAccountTransfers(
  supabase: SupabaseClient,
  companyId: string,
  transactions: ReadonlyArray<Pick<Transaction, 'id' | 'amount' | 'currency' | 'cash_account_id' | 'counterparty_iban' | 'journal_entry_id'>>,
  log: Logger,
): Promise<Map<string, BookingProposal>> {
  const out = new Map<string, BookingProposal>()
  const open = transactions.filter((tx) => !tx.journal_entry_id && isKronorCurrency(tx.currency) && normalizeIban(tx.counterparty_iban))
  if (open.length === 0) return out
  // Most counterparty IBANs are a supplier's or a customer's: only rows naming one of the company's own go further.
  const { data, error } = await supabase.from('cash_accounts').select('iban').eq('company_id', companyId).not('iban', 'is', null)
  if (error) throw error
  const own = new Set(((data ?? []) as { iban: string | null }[]).map((row) => normalizeIban(row.iban)))
  const rows = open.filter((tx) => own.has(normalizeIban(tx.counterparty_iban)))
  if (rows.length === 0) return out

  const topology = await loadCounterLegTopology(supabase, companyId)
  const ledgers = new Map<string | null, string>()
  for (const tx of rows) {
    const counter = await findPairableCashAccountByIban(supabase, companyId, tx.counterparty_iban as string, { excludeCashAccountId: tx.cash_account_id ?? null })
    if (!counter || !isKronorCurrency(counter.currency)) continue
    const key = tx.cash_account_id ?? null
    if (!ledgers.has(key)) ledgers.set(key, await resolveSettlementAccount(supabase, companyId, key, log))
    const account = counter.ledger_account, rowLedger = ledgers.get(key) as string
    if (account === rowLedger || !isCashLedger(account)) continue
    if (topology?.foreignLedgers.has(account) || topology?.orphaned.has(account)) continue
    if (topology?.contextFor(tx.cash_account_id).twins.has(account)) continue
    const name = counter.name ? `${account} ${counter.name}` : formatAccountWithName(account)
    out.set(tx.id, {
      ...accountProposal({
        id: `own_account:${account}`,
        source: 'own_account',
        account,
        label: tx.amount < 0 ? `Överföring till ${name}` : `Överföring från ${name}`,
        category: tx.amount < 0 ? 'expense_other' : 'income_other',
        vat_treatment: 'exempt',
        amount: tx.amount,
        confidence: OWN_ACCOUNT_CONFIDENCE,
        description: 'Motpartens IBAN är ett av företagets egna konton',
      }),
      // Both legs as booked: the row's own ledger, not the 1930 placeholder (a savings row moves money from 1935).
      debit_account: tx.amount < 0 ? account : rowLedger,
      credit_account: tx.amount < 0 ? rowLedger : account,
      requires_review: true,
    })
  }
  return out
}

/** An own-account move leads the row: it is no cost and no income, whatever else the text looks like. */
export function leadWithOwnAccount(list: BookingProposal[], transfer: BookingProposal): BookingProposal[] {
  return [transfer, ...list.filter((p) => p.template_id !== transfer.template_id && p.transfer_account !== transfer.transfer_account)]
}
