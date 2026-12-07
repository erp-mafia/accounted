/**
 * Browser side of the ledger-account change (crm#1395, crm#1387): preview and
 * apply PATCH /api/bank/connections/:id/ledgers, the one door for every bank
 * connection (lib/cash-accounts/ledger-change.ts). Used by the bank account
 * rows under a connection and by the ledger suggestion's button.
 *
 * Client-only (relative URLs). No React here.
 */

import type { CashAccountLedgerChangeView, LedgerChangeMove } from '@/lib/cash-accounts/ledger-change'

export type { LedgerChangeMove }
export type CashAccountLedgerMove = CashAccountLedgerChangeView['moves'][number]

export interface LedgerChangeAccount {
  uid: string
  ledger_account: string
}

/** A refused or failed request: `message` is the server's sentence when it gave one. */
export class LedgerChangeError extends Error {
  constructor(
    readonly reason: string | null,
    readonly status: number,
  ) {
    super(reason ?? `ledger change failed (${status})`)
    this.name = 'LedgerChangeError'
  }
}

function ledgersUrl(connectionId: string, dryRun: boolean): string {
  return `/api/bank/connections/${encodeURIComponent(connectionId)}/ledgers${dryRun ? '?dry_run=true' : ''}`
}

async function patchMoves<Move>(url: string, payload: unknown): Promise<Move[]> {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch {
    throw new LedgerChangeError(null, 0)
  }
  const body = (await response.json().catch(() => null)) as
    | { data?: { moves?: Move[] }; error?: string | { message?: string } }
    | null
  if (!response.ok) {
    const message = typeof body?.error === 'string' ? body.error : body?.error?.message
    throw new LedgerChangeError(typeof message === 'string' && message ? message : null, response.status)
  }
  return body?.data?.moves ?? []
}

function send(connectionId: string, accounts: readonly LedgerChangeAccount[], dryRun: boolean): Promise<LedgerChangeMove[]> {
  return patchMoves<LedgerChangeMove>(ledgersUrl(connectionId, dryRun), { accounts })
}

/** The same change for one account no bank connection holds. A dry run answers the move and writes nothing. */
export function changeAccountLedger(cashAccountId: string, ledgerAccount: string, options: { dryRun: boolean }): Promise<CashAccountLedgerMove[]> {
  return changeLedgerThrough(`/api/cash-accounts/${encodeURIComponent(cashAccountId)}/ledger`, ledgerAccount, options)
}

/**
 * The same change through a door that names the account its own way and
 * answers the same moves (a Stripe account's balance, named by its provider
 * and connection: the url may carry a query of its own).
 */
export function changeLedgerThrough(url: string, ledgerAccount: string, options: { dryRun: boolean }): Promise<CashAccountLedgerMove[]> {
  const dryRun = options.dryRun ? `${url.includes('?') ? '&' : '?'}dry_run=true` : ''
  return patchMoves<CashAccountLedgerMove>(`${url}${dryRun}`, { ledger_account: ledgerAccount })
}

/** What the change would do: every account that moves, with its booked and unbooked rows. Writes nothing. */
export function previewLedgerChange(connectionId: string, accounts: readonly LedgerChangeAccount[]): Promise<LedgerChangeMove[]> {
  return send(connectionId, accounts, true)
}

/** Make the change. Answers the moves that were made. */
export function applyLedgerChange(connectionId: string, accounts: readonly LedgerChangeAccount[]): Promise<LedgerChangeMove[]> {
  return send(connectionId, accounts, false)
}
