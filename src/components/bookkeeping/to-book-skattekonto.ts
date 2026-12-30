import { isOpenSkattekontoRow, skattekontoRowsInBooks } from '@/lib/skatteverket/skattekonto-open-rows'
import {
  isSkattekontoLedgerAccount,
  SKATTEKONTO_ACCOUNT_DEFAULT,
  type SkattekontoLedgerAccount,
} from '@/lib/skatteverket/skattekonto-account'
import type { SkattekontoTransactionWithSuggestion } from '@/types/skatteverket'

/** The skattekonto events to book, whole, for the booking dialog the list opens them in. */
export interface ToBookSkattekonto {
  rows: SkattekontoTransactionWithSuggestion[]
  /** The company's skattekonto account (1630, or 2012 for an enskild firma that runs it there). */
  account: SkattekontoLedgerAccount
}

export const NO_SKATTEKONTO: ToBookSkattekonto = { rows: [], account: SKATTEKONTO_ACCOUNT_DEFAULT }

/** Whether the installation runs without the Skatteverket connection (the extension dispatcher's own answer). */
async function switchedOff(res: Response): Promise<boolean> {
  if (res.status !== 503) return false
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null
  return body?.code === 'EXTENSION_DISABLED'
}

/**
 * The open skattekonto events: the read Bankrader's skattekonto rows make,
 * narrowed to open work (isOpenSkattekontoRow, with the opening balance the
 * read answers). A company without the Skatteverket connection has none, nor
 * one on an installation that has it switched off, nor one that keeps its
 * skattekonto outside the books (skattekontoRowsInBooks). Any other failed
 * read is an error: a part of the list is never shown as the whole.
 */
export async function readSkattekonto(): Promise<ToBookSkattekonto> {
  const res = await fetch('/api/extensions/ext/skatteverket/skattekonto/transaktioner')
  if (res.status === 402 || res.status === 403 || res.status === 404 || (await switchedOff(res))) return NO_SKATTEKONTO
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as {
    data?: {
      booked?: SkattekontoTransactionWithSuggestion[]
      skattekonto_account?: unknown
      opening_balance_date?: unknown
      in_books?: unknown
    }
  }
  const openingDate = typeof json.data?.opening_balance_date === 'string' ? json.data.opening_balance_date : null
  return {
    rows: skattekontoRowsInBooks(json.data).filter((r) => isOpenSkattekontoRow(r, openingDate)),
    account: isSkattekontoLedgerAccount(json.data?.skattekonto_account) ? json.data.skattekonto_account : SKATTEKONTO_ACCOUNT_DEFAULT,
  }
}
