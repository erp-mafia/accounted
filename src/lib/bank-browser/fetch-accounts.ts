import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { FETCH_BANKS, type FetchBank } from '@/lib/cash-accounts/fetch-banks'

export type FetchBankId = FetchBank

/** A company bank account whose rows come in through the BankID fetch of `bank`. */
export interface FetchAccount {
  id: string
  name: string
  /** The bank's account number, digits only, without clearing (a savings account: its OCR); '' when not entered. */
  number: string
  /** Known by its OCR (Northmill's Sparkonto), not an account number. */
  savings: boolean
}

type Ctx = { supabase: SupabaseClient; companyId: string | null }

/**
 * The company's enabled accounts at the bank (its bank name names it, no PSD2
 * connection, not a card). A bank with accountNumberRequired (Avanza) lists only accounts with
 * their number: the worker keeps only that account's rows, so a personal login never hands
 * private accounts to the app.
 */
export async function listFetchAccounts(ctx: Ctx, bank: FetchBankId): Promise<{ accounts: FetchAccount[] } | { error: 'ACCOUNT_LOOKUP_FAILED' }> {
  const { data, error } = await ctx.supabase.from('cash_accounts')
    .select('id, name, bank_name, account_number, kind, bank_connection_id, ledger_account, external_uid')
    .eq('company_id', ctx.companyId)
    .eq('enabled', true)
    .order('ledger_account', { ascending: true })
  if (error) return { error: 'ACCOUNT_LOOKUP_FAILED' }
  type Row = { id: string; name: string | null; bank_name: string | null; account_number: string | null; kind: string | null; bank_connection_id: string | null; ledger_account: string; external_uid: string | null }
  const accounts = ((data ?? []) as Row[])
    .filter((row) => row.kind !== 'card' && !row.bank_connection_id && (row.bank_name ?? '').toLowerCase().includes(bank))
    .map((row) => {
      const ocr = /^ocr:(\d{4,25})$/.exec(row.external_uid ?? '')?.[1]
      return { id: row.id, name: row.name || `Bankkonto ${row.ledger_account}`, number: ocr ?? String(row.account_number || '').replace(/\D/g, ''), savings: Boolean(ocr) }
    })
    .filter((row) => row.savings || (FETCH_BANKS[bank].accountNumberRequired ? /^\d{4,12}$/.test(row.number) : row.number === '' || /^\d{4,12}$/.test(row.number)))
  return { accounts }
}

export type FetchAccountChoice =
  | { account: FetchAccount | null }
  | { error: 'ACCOUNT_LOOKUP_FAILED' | 'ACCOUNT_REQUIRED' | 'ACCOUNT_CHOICE_REQUIRED' | 'ACCOUNT_NOT_FOUND' }

/**
 * The account a fetch is for: the chosen one, or the only one. With several and none chosen the
 * caller must ask. Northmill without any account: fetch whatever the login shows (the import
 * matches the file to an account by its Kontonummer).
 */
export async function chooseFetchAccount(ctx: Ctx, bank: FetchBankId, cashAccountId?: string | null): Promise<FetchAccountChoice> {
  const listed = await listFetchAccounts(ctx, bank)
  if ('error' in listed) return listed
  const { accounts } = listed
  if (cashAccountId) {
    const account = accounts.find((a) => a.id === cashAccountId)
    return account ? { account } : { error: 'ACCOUNT_NOT_FOUND' }
  }
  if (accounts.length === 1) return { account: accounts[0] }
  if (accounts.length > 1) return { error: 'ACCOUNT_CHOICE_REQUIRED' }
  return FETCH_BANKS[bank].accountNumberRequired ? { error: 'ACCOUNT_REQUIRED' } : { account: null }
}

/**
 * Store the balance the bank showed at export time (Avanza) on the account with that number, as a
 * bank-reported balance with its time. Anything that is not a plain amount is ignored.
 */
export async function storeFetchedBalance(ctx: Ctx, bank: FetchBankId, balance: string | null, accountNumber: string | null) {
  if (!balance || !/^-?\d{1,12}(?:\.\d{1,4})?$/.test(balance) || !accountNumber || !/^\d{4,25}$/.test(accountNumber)) return false
  const listed = await listFetchAccounts(ctx, bank)
  if ('error' in listed) return false
  const account = listed.accounts.find((a) => a.number === accountNumber)
  if (!account) return false
  const { error } = await ctx.supabase.from('cash_accounts')
    .update({ balance: Number(balance), balance_updated_at: new Date().toISOString() })
    .eq('company_id', ctx.companyId).eq('id', account.id).is('bank_connection_id', null)
  return !error
}
