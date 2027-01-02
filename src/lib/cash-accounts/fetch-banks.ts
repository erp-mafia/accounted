/**
 * The banks whose statements the private browser worker fetches with BankID (its connectors of
 * the same ids, services/northmill-browser/connectors.mjs). Client-safe: the menus, dialogs, the
 * fetch card and the server routes all read this one list. A new bank is one entry here plus its
 * connector in the worker; texts fall back to the generic bank_fetch_* ones.
 */
export interface FetchBankInfo {
  id: string
  /** Shown in menus and texts: "Synka …", "Nytt Avanza-konto". */
  name: string
  /** cash_accounts.bank_name of an account added for it. */
  bankName: string
  defaultAccountName: string
  logo: string
  /** An account must carry its number (the worker keeps only that account's rows). */
  accountNumberRequired: boolean
  /** Swedish clearing number before the account number. */
  clearing: boolean
  /** "Nytt konto": log in and pick one of the login's accounts instead of typing its number. */
  pickAccountAtBank: boolean
  /** The worker can fetch from a date: ask only for what may be new. */
  incremental: boolean
}

export const FETCH_BANKS = {
  avanza: {
    id: 'avanza', name: 'Avanza', bankName: 'Avanza Bank', defaultAccountName: 'Avanza depå', logo: '/logos/banks/avanza.png',
    accountNumberRequired: true, clearing: false, pickAccountAtBank: true, incremental: true,
  },
  northmill: {
    id: 'northmill', name: 'Northmill', bankName: 'Northmill Bank', defaultAccountName: 'Northmill företagskonto', logo: '/logos/banks/northmill.png',
    accountNumberRequired: false, clearing: true, pickAccountAtBank: true, incremental: false,
  },
} as const satisfies Record<string, FetchBankInfo>

export type FetchBank = keyof typeof FETCH_BANKS
export const FETCH_BANK_IDS = Object.keys(FETCH_BANKS) as FetchBank[]

export function isFetchBank(value: unknown): value is FetchBank {
  return typeof value === 'string' && Object.hasOwn(FETCH_BANKS, value)
}

/** The fetch bank a bank account belongs to, by its bank name or name ("Avanza depå"). */
export function fetchBankFromText(text: string): FetchBank | null {
  const lower = text.toLowerCase()
  return FETCH_BANK_IDS.find((id) => lower.includes(id)) ?? null
}
