/**
 * The banks whose statements the private browser worker fetches with BankID (its connectors of
 * the same ids, services/northmill-browser/connectors.mjs). Client-safe: the fetch card and the
 * server routes read this one list. A new bank is one entry here, its three route files and its
 * connector in the worker; texts fall back to the generic import.bank_fetch_* ones.
 */
export interface FetchBankInfo {
  id: string
  /** Shown in the texts: "Fetch from …". */
  name: string
}

export const FETCH_BANKS = {
  northmill: { id: 'northmill', name: 'Northmill' },
} as const satisfies Record<string, FetchBankInfo>

export type FetchBank = keyof typeof FETCH_BANKS
export const FETCH_BANK_IDS = Object.keys(FETCH_BANKS) as FetchBank[]

export function isFetchBank(value: unknown): value is FetchBank {
  return typeof value === 'string' && Object.hasOwn(FETCH_BANKS, value)
}
