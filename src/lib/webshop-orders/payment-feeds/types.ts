import type { PaymentFeedKind } from '@accounted/connect-contract'

export type PaymentFeedConnectionStatus = 'active' | 'reconnect_required' | 'disconnected'
export type PaymentFeedConnectionHealth = 'ok' | 'degraded' | 'action_required'

/** One balance the provider keeps for the company, as Connect listed it. */
export interface PaymentFeedAccountRow {
  ref: string
  currency: string
  name: string | null
}

/** A payment_feed_connections row as members read it (connection_handle is withheld from them). */
export interface PaymentFeedConnectionRow {
  id: string
  company_id: string
  provider: string
  provider_name: string
  route: 'connect'
  merchant_ref: string
  merchant_name: string | null
  feeds: PaymentFeedKind[]
  /** What the provider takes from this ledger (PAYMENT_FEED_ACCEPTS); [] for one that only delivers. */
  accepts: string[]
  accounts: PaymentFeedAccountRow[]
  status: PaymentFeedConnectionStatus
  health: PaymentFeedConnectionHealth
  health_code: string | null
  next_run_at: string
  lease_until: string
  last_success_at: string | null
  last_error_code: string | null
  last_error_at: string | null
  failures_in_row: number
  settings: Record<string, unknown>
  cursors: Record<string, unknown>
  created_by: string | null
  created_at: string
  ended_by: string | null
  ended_at: string | null
  updated_at: string
}

/** The server-side row, with the handle Connect gave. Never leaves the server. */
export interface PaymentFeedConnectionServerRow extends PaymentFeedConnectionRow {
  connection_handle: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The stored accounts as a list: anything that is not an account with a ref and a currency is left out. */
export function connectionAccounts(stored: unknown): PaymentFeedAccountRow[] {
  if (!Array.isArray(stored)) return []
  const accounts: PaymentFeedAccountRow[] = []
  for (const entry of stored) {
    if (!isRecord(entry) || typeof entry.ref !== 'string' || typeof entry.currency !== 'string') continue
    accounts.push({ ref: entry.ref, currency: entry.currency.toUpperCase(), name: typeof entry.name === 'string' ? entry.name : null })
  }
  return accounts
}

/** The stored feeds as a list of the kinds this ledger reads. */
export function connectionFeeds(stored: unknown): PaymentFeedKind[] {
  if (!Array.isArray(stored)) return []
  return (['transactions', 'payouts'] as const).filter((kind) => stored.includes(kind))
}
