/**
 * Pure notice predicates: no queries, no side effects, no server-only
 * imports. Client pages ('use client') import from THIS file; the server
 * detection layer (lib/notices/categories.ts, which pulls in server-only
 * dependencies) builds on the same functions and re-exports them, so every
 * surface runs one shared decision.
 */

import { isSkvSessionRefreshable } from '@/lib/skatteverket/session-lifetime'

export interface ExpiringBankConnection {
  id: string
  bank_name: string
  days_left: number
}

/**
 * The canonical "consent expiring soon" day-math over already-fetched
 * bank_connections rows: within (0, 14] days. Used by the
 * bank_connection_expiring notice AND by the Hem page's Att göra Bevaka
 * row, so the two surfaces can never disagree on the threshold.
 */
export function expiringBankConnectionsFrom(
  rows: { id: string; bank_name: string | null; consent_expires: string | null }[],
  now: Date = new Date(),
): ExpiringBankConnection[] {
  const nowMs = now.getTime()
  const result: ExpiringBankConnection[] = []
  for (const row of rows) {
    if (!row.consent_expires) continue
    const daysLeft = Math.ceil(
      (new Date(row.consent_expires).getTime() - nowMs) / (1000 * 60 * 60 * 24),
    )
    if (daysLeft > 0 && daysLeft <= 14) {
      result.push({ id: row.id, bank_name: row.bank_name ?? '', days_left: daysLeft })
    }
  }
  return result
}

/** The skatteverket extension's /status response shape (subset we decide on). */
export interface SkvStatusLike {
  connected?: boolean
  /** Reads run on Accounted's ombud grant (lib/skatteverket/ombud-access.ts). */
  ombud?: boolean
  disabled?: boolean
  needsReconsent?: boolean
  expired?: boolean
  canRefresh?: boolean
}

/**
 * The canonical "Skatteverket needs reconnect" predicate over a fetched
 * /status shape. A connection needs reconnecting when it exists, is not
 * env-disabled, and either was flagged needs_reconsent by a cron/API call or
 * has an expired access token with nothing left to refresh with. Never while
 * the company's reads run on Accounted's ombud grant: the personal session
 * then only matters for signing, which asks for BankID on its own.
 */
export function skvStatusNeedsReconnect(s: SkvStatusLike): boolean {
  return Boolean(
    s.connected && !s.disabled && !s.ombud && (s.needsReconsent || (s.expired && !s.canRefresh)),
  )
}

/** A stored skatteverket_tokens row, as far as whether it still serves is concerned. */
export interface StoredSkvSessionRow {
  status: string | null
  expires_at: string | null
  /** Whether a refresh token is stored: its ciphertext is read for a null check only. */
  has_refresh_token: boolean
  refresh_count: number | null
}

/**
 * Whether a person's stored Skatteverket session needs a new BankID login
 * now: flagged needs_reconsent, or its access token expired with no usable
 * refresh left (isSkvSessionRefreshable). The one reading of a stored row for
 * the skv_disconnected notice and the declaration-day reminder. Ombud is not
 * part of it: each caller decides whether Accounted's grant stands in.
 */
export function storedSkvSessionNeedsReconnect(row: StoredSkvSessionRow, now: Date = new Date()): boolean {
  const expired = row.expires_at !== null && new Date(row.expires_at).getTime() < now.getTime()
  const canRefresh = isSkvSessionRefreshable(
    { expiresAt: row.expires_at, hasRefreshToken: row.has_refresh_token, refreshCount: row.refresh_count },
    now,
  )
  return skvStatusNeedsReconnect({
    connected: true,
    needsReconsent: (row.status ?? 'active') === 'needs_reconsent',
    expired,
    canRefresh,
  })
}

/**
 * The one-word state of the Skatteverket connection for a /status shape (the
 * Kopplingar overview row). "connected" only when the company reads on the
 * ombud grant or the caller's own session is live (or can still refresh).
 * A stored but dead session is "reconnect", never "connected": counting the
 * row alone showed Ansluten for a session expired a week earlier while the
 * agent's tool rightly said needs_reconsent (crm#1622).
 */
export function skvConnectionState(s: SkvStatusLike): 'connected' | 'reconnect' | 'off' {
  if (s.ombud) return 'connected'
  if (!s.connected) return 'off'
  if (s.needsReconsent || (s.expired && !s.canRefresh)) return 'reconnect'
  return 'connected'
}

/**
 * The canonical "this auth failure means reconnect" predicate over a failed
 * skatteverket API response. 401 covers several distinct auth states (see
 * handleSkvError in the skatteverket extension): only NOT_CONNECTED means "no
 * connection exists"; the rest (SESSION_EXPIRED, MISSING_SCOPE, TOKEN_REVOKED,
 * TOKEN_CORRUPTED, ...) fire while a stored connection exists and mean the
 * user must reconnect with BankID.
 */
export function skvAuthErrorNeedsReconnect(
  status: number,
  code: string | null | undefined,
): boolean {
  return status === 401 && code !== 'NOT_CONNECTED'
}
