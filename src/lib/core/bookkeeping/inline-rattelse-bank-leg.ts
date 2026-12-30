/**
 * The bank side of an inline rättelse, asked before the commit.
 *
 * A verifikat linked to bank rows keeps its bank accounts' net on what the
 * bank says: correct_entry_lines_inline allows a change of a bank account
 * only when the net after it equals the linked bank amount on that account
 * (the reconciliation guard, migration 20261210142317). The dry run said that
 * the commit would check it, so an agent's proposal that broke the rule was
 * staged, approved by a person and refused only then. This module asks the
 * same question with the same reads; the RPC stays the authority.
 *
 * tests/pg/inline-rattelse-bank-leg.pg.test.ts holds the two answers together.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isBankLedgerAccount } from '@/lib/core/bookkeeping/correction-bank-leg'
import { roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'

/** The ledger account of a bank row without a cash account in a company without a primary one, as the RPC reads it (1930). */
const DEFAULT_BANK_LEDGER = resolveAccountRole(PINNED_JURISDICTION, 'bank')

export interface BankAnchor {
  /** A bank row or a bank link points at the verifikat, or it was booked from one. */
  linked: boolean
  /** Booked from a bank row that no longer points back at it: no change of a bank account is allowed. */
  originUnlinked: boolean
  /** The ledger accounts of the company's cash accounts, read only when linked. */
  cashLedgerAccounts: string[]
  /** The linked bank amount per ledger account; positive is money in. */
  amounts: ReadonlyMap<string, number>
}

interface BankRow {
  id: string
  amount: number | string
  cash_account_id: string | null
}

interface CashAccount {
  id: string
  ledger_account: string | null
  is_primary: boolean | null
  created_at: string | null
}

/** What the bank says of a verifikat, or null when any of it could not be read. */
export async function loadBankAnchor(
  supabase: SupabaseClient,
  companyId: string,
  entry: { id: string; source_type: string; source_id: string | null },
): Promise<BankAnchor | null> {
  const [direct, links, origin] = await Promise.all([
    supabase.from('transactions').select('id, amount, cash_account_id').eq('company_id', companyId).eq('journal_entry_id', entry.id),
    supabase
      .from('transaction_voucher_links')
      .select('transaction_id, allocated_amount, role')
      .eq('company_id', companyId)
      .eq('journal_entry_id', entry.id),
    supabase.from('journal_entries').select('bank_booking_context').eq('company_id', companyId).eq('id', entry.id).maybeSingle(),
  ])
  if (direct.error || links.error || origin.error) return null

  const directRows = (direct.data ?? []) as BankRow[]
  const allLinks = (links.data ?? []) as Array<{ transaction_id: string; allocated_amount: number | string | null; role: string }>
  const allocated = new Map<string, number>()
  for (const link of allLinks) {
    if (link.role !== 'bank_line') continue
    allocated.set(link.transaction_id, roundOre((allocated.get(link.transaction_id) ?? 0) + Number(link.allocated_amount ?? 0)))
  }

  const pointsBack = new Set([...directRows.map((row) => row.id), ...allocated.keys()])
  const context = (origin.data as { bank_booking_context?: unknown } | null)?.bank_booking_context
  const origins = [
    ...(entry.source_type === 'bank_transaction' ? [entry.source_id] : []),
    ...(Array.isArray(context) ? context.map((c) => (c as { transaction_id?: string | null } | null)?.transaction_id ?? null) : []),
  ]
  const originUnlinked = origins.some((id) => !id || !pointsBack.has(id))
  const linked = originUnlinked || directRows.length > 0 || allLinks.length > 0
  if (!linked) return { linked, originUnlinked, cashLedgerAccounts: [], amounts: new Map() }

  const directIds = new Set(directRows.map((row) => row.id))
  const linkedOnly = [...allocated.keys()].filter((id) => !directIds.has(id))
  const [cash, linkedRows] = await Promise.all([
    supabase.from('cash_accounts').select('id, ledger_account, is_primary, created_at').eq('company_id', companyId),
    linkedOnly.length > 0
      ? supabase.from('transactions').select('id, amount, cash_account_id').eq('company_id', companyId).in('id', linkedOnly)
      : Promise.resolve({ data: [], error: null }),
  ])
  if (cash.error || linkedRows.error) return null

  const cashAccounts = (cash.data ?? []) as CashAccount[]
  const ledgerById = new Map(cashAccounts.map((account) => [account.id, account.ledger_account]))
  const primary = cashAccounts
    .filter((account) => account.is_primary)
    .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))[0]
  const amounts = new Map<string, number>()
  for (const row of [...directRows, ...((linkedRows.data ?? []) as BankRow[])]) {
    const ledger = (row.cash_account_id && ledgerById.get(row.cash_account_id)) || primary?.ledger_account || DEFAULT_BANK_LEDGER
    amounts.set(ledger, roundOre((amounts.get(ledger) ?? 0) + (allocated.get(row.id) ?? Number(row.amount))))
  }
  return {
    linked,
    originUnlinked,
    cashLedgerAccounts: cashAccounts.map((account) => account.ledger_account).filter((ledger): ledger is string => !!ledger),
    amounts,
  }
}

/**
 * Why the rättelse may not change the bank account `account`, in the words
 * correct_entry_lines_inline refuses with, or null when it may. `netAfter` is
 * the account's debit less credit on the verifikat after the rättelse.
 */
export function bankLegRefusal(anchor: BankAnchor, account: string, netAfter: number): string | null {
  if (!anchor.linked || !isBankLedgerAccount(account, anchor.cashLedgerAccounts)) return null
  const bankAmount = anchor.amounts.get(account)
  if (anchor.originUnlinked || bankAmount === undefined) {
    return `Raden mot konto ${account} kan inte ändras: verifikationen är kopplad till en banktransaktion eller betalning. Använd rättelseverifikat (storno).`
  }
  if (roundOre(netAfter - bankAmount) !== 0) {
    return (
      `Raden mot konto ${account} kan inte ändras så: verifikationen är kopplad till en banktransaktion på ${formatCurrency(bankAmount)}, ` +
      `och kontots belopp efter rättelsen skulle bli ${formatCurrency(netAfter)}. Rättelsen måste få bankkontot att stämma med banken, ` +
      'annars: använd rättelseverifikat (storno).'
    )
  }
  return null
}
