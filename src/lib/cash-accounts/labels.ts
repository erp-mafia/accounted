/**
 * Which bank a cash account belongs to, for the Konto cell on /transactions
 * and the brand marks on the agents pages.
 *
 * The bank is the connection's bank_name (what the person picked in the
 * connect flow), read through cash_accounts.bank_connection_id; an account
 * without a connection (bank-file import, manual) falls back to its own name.
 *
 * Never the payee columns. cash_accounts.bank_name and account_number are
 * what the company PRINTS on customer invoices (CashAccountPayeeFields); the
 * 20260904010000 backfill, and an admin in settings, may put those details on
 * any bank account of the company. The backfill did land a Northmill payee on
 * a Revolut SEK account, and every Revolut row then read "Northmill" on
 * /transactions.
 *
 * Pure: no Supabase, no logger, safe in the client bundle.
 */

import type { CashAccount } from '@/types'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { fetchBankFromText, type FetchBank } from '@/lib/cash-accounts/fetch-banks'

/**
 * A cash_accounts row with its connection's bank name and status embedded:
 * `select('*, bank_connection:bank_connections(bank_name, status)')`. The
 * status tells a live claim from one left on a revoked connection
 * (lib/onboarding-books/ledger.ts ledgerClaims). The reference
 * list (lib/reference-data/fetchers.ts) and the dashboard layout's seed both
 * select exactly that, as literals so the phantom-column scanner
 * (tests/schema) checks the embed.
 */
export type CashAccountWithBank = CashAccount & {
  bank_connection: { bank_name: string | null; status?: string | null } | null
}

/** The bank the account belongs to, or null when nothing names it. */
export function cashAccountBankName(account: CashAccountWithBank): string | null {
  return account.bank_connection?.bank_name || account.name || null
}

/**
 * Konto cell text: the bank plus the account's last digits (from its bank
 * IBAN, the identity every sync writes), or its ledger account when the
 * account has no IBAN. A company card shows its card's last four digits.
 */
export function cashAccountKontoLabel(account: CashAccountWithBank): string {
  const bank = cashAccountBankName(account) ?? ''
  // A company card is named by its card's last four digits ("Eurocard
  // ••3667"); one the bank connection reads without them, by its IBAN below.
  const last4 = account.kind === 'card' ? account.card_last4?.[0] : undefined
  if (last4) return `${bank} ••${last4}`.trim()
  const iban = account.iban?.replace(/\s/g, '') ?? ''
  const tail = iban ? `••${iban.slice(-4)}` : account.ledger_account
  return `${bank} ${tail}`.trim()
}

/**
 * The brand mark for the account: matched on the connection's bank name
 * first, then the account's own name (a Sparbank connects through Swedbank
 * and may only be recognisable by its account name).
 */
export function cashAccountLogoUrl(account: CashAccountWithBank): string | null {
  return bankLogoUrl(account.bank_connection?.bank_name, account.name)
}

/** Banks whose statements the private bank-browser worker can fetch with BankID (lib/cash-accounts/fetch-banks.ts). */
export type { FetchBank }

/** A hand-added account that Synka fetches with BankID. */
export interface FetchAccountRef { id: string; name: string; bank: FetchBank }

/**
 * The BankID fetch for a hand-added bank account, read from its bank name.
 * Connected (PSD2) accounts sync through their connection and company cards have no fetch.
 */
export function cashAccountFetchBank(account: Pick<CashAccount, 'bank_name' | 'name' | 'kind' | 'bank_connection_id'>): FetchBank | null {
  if (account.kind === 'card' || account.bank_connection_id) return null
  // The bank name says it, not the account's own name: an account disconnected from its fetch
  // (bank name cleared) may keep "Northmill" in its name.
  return fetchBankFromText(account.bank_name ?? '')
}
