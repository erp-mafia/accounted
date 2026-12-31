/**
 * Per-category notice predicates: the single owner of every degraded-state
 * detection. Surfaces (Hem, /api/notices, per-page attn lines) must call
 * these, or the exported pure helpers, instead of inlining their own checks;
 * see lib/notices/types.ts for each category's pending/done definition.
 *
 * Every predicate soft-fails to null with a logged error: a broken health
 * check must never take down the dashboard or the home page.
 */

import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { shouldShowOtherAccountHint } from './other-account-hint'
import { formatCurrency } from '@/lib/utils'
import {
  DEFAULT_SKATTEKONTO_TOLERANCE_SEK,
  SKATTEKONTO_DRIFT_TOLERANCE_KEY,
  SKATTEKONTO_EXTENSION_ID,
  SKATTEKONTO_RECONCILIATION_LATEST_KEY,
  skattekontoUnexplainedFrom,
  type SkattekontoReconciliationLatest,
} from '@/lib/reconciliation/skattekonto-latest'
import { isOutsideTruthStale } from '@/lib/reconciliation/schemas'
import { readSkatteverketConnection, type SkatteverketConnectionState } from '@/lib/skatteverket/connection-state'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { switchStateFor, type CompanySwitchState } from '@/lib/bank-feed/switch-campaign'
import { switchLinkFor } from '@/lib/bank-feed/switch-link'
import { kivraPendingLongEnough } from '@/lib/inkorg/kivra-activation-watch'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'
import { expiringBankConnectionsFrom, storedSkvSessionNeedsReconnect } from './predicates'
import { hasSkatteverketOmbudReadAccess } from '@/lib/skatteverket/ombud-access'
import { isFortnoxTopupStopped } from '@/lib/import/fortnox-topup-stopped'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import { roleMayWrite } from '@/lib/auth/role-may-write'
import { MIGRATION_PROVIDERS } from '@/lib/providers/catalog'
import { FORTNOX_DOCUMENT_SCOPES_APPROVED } from '@/lib/providers/fortnox/oauth'
import { readUnderlagFetch } from '@/lib/providers/underlag-fetch'
import { underlagRunAwaitsReconnect, underlagRunLacksVoucherFiles, type UnderlagRunOutcome } from '@/lib/providers/underlag-import'
import type { Notice, UnsettledNotice } from './types'

// The pure decision layer lives in ./predicates (client-safe: 'use client'
// pages import it directly, since this file pulls in server-only modules).
// Re-exported here so server code has one import path for the whole domain.
export * from './predicates'

const log = createLogger('notices')

function logAndNull(
  category: string,
  companyId: string,
  error: { message?: string } | null,
): null {
  // companyId is a structured field so repeated failures can be correlated
  // to a tenant in monitoring (mirrors lib/worklist logAndZero).
  log.error(`notice predicate failed: ${category}`, { companyId, reason: error?.message })
  return null
}

/**
 * Bound a multi-part id discriminator. A single part stays human-readable
 * (a connection id plus its status/expiry); several parts, each embedding a
 * uuid, collapse to `<count>@<first 8 hex of sha256 over the sorted parts>`,
 * so the id stays far below the dismiss schema cap (lib/api/schemas.ts) no
 * matter how many connections fold into one notice, and is stable across
 * row orderings. Server-only (node:crypto), which this module already is.
 */
function boundedDiscriminator(parts: string[]): string {
  if (parts.length === 1) return parts[0]
  const digest = createHash('sha256')
    .update([...parts].sort().join(','))
    .digest('hex')
    .slice(0, 8)
  return `${parts.length}@${digest}`
}

// ── Predicates (one query each; soft-fail to null) ──

/**
 * no_fiscal_year: the company has no fiscal period at all. A head count, so
 * it costs one index probe on every other company. A FAILED count is never
 * read as zero: telling a company with real books that it has no fiscal year
 * would be worse than saying nothing, so errors soft-fail to null like every
 * other predicate. The discriminator is constant: the state has one shape,
 * and the `category:` prefix lets the dismissal be reaped once a year exists.
 */
export async function detectNoFiscalYear(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Notice | null> {
  try {
    const { count, error } = await supabase
      .from('fiscal_periods')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', companyId)
    if (error) return logAndNull('no_fiscal_year', companyId, error)
    if (count === null || count > 0) return null
    return {
      id: 'no_fiscal_year:0',
      category: 'no_fiscal_year',
      severity: 'warning',
      messageKey: 'no_fiscal_year',
      actionKey: 'no_fiscal_year_action',
      actionHref: '/settings/fiscal-years',
    }
  } catch (err) {
    return logAndNull(
      'no_fiscal_year',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}

/**
 * bank_connection_broken: connections whose status is already terminal
 * ('expired' | 'error'): same predicate as BankSyncStatusChip's "attention"
 * state. Disjoint from bank_connection_expiring by the status filter.
 */
export async function detectBrokenBankConnections(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Notice | null> {
  try {
    const { data, error } = await supabase
      .from('bank_connections')
      .select('id, status, bank_name')
      .eq('company_id', companyId)
      .in('status', ['expired', 'error'])
    if (error) return logAndNull('bank_connection_broken', companyId, error)
    const rows = data ?? []
    if (rows.length === 0) return null
    const discriminator = boundedDiscriminator(rows.map((r) => `${r.id}=${r.status}`))
    // A NULL bank_name switches to the unnamed message variant instead of
    // interpolating a fallback word, which would leak Swedish into English.
    const bankName = rows.length === 1 ? ((rows[0].bank_name as string | null) || null) : null
    return {
      id: `bank_connection_broken:${discriminator}`,
      category: 'bank_connection_broken',
      severity: 'error',
      messageKey:
        rows.length === 1
          ? bankName
            ? 'bank_broken_one'
            : 'bank_broken_one_unnamed'
          : 'bank_broken_many',
      messageParams:
        rows.length === 1
          ? bankName
            ? { bank: bankName }
            : undefined
          : { count: rows.length },
      actionKey: 'bank_broken_action',
      actionHref: '/settings/banking',
    }
  } catch (err) {
    return logAndNull(
      'bank_connection_broken',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}

/**
 * bank_connection_expiring: active connections whose PSD2 consent runs out
 * within 14 days. Only status = 'active' rows are considered, so a
 * connection that has ALREADY failed never shows as both broken and
 * expiring (broken supersedes expiring for the same connection).
 */
export async function detectExpiringBankConnections(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<Notice | null> {
  try {
    const { data, error } = await supabase
      .from('bank_connections')
      .select('id, bank_name, consent_expires')
      .eq('company_id', companyId)
      .eq('status', 'active')
      .not('consent_expires', 'is', null)
    if (error) return logAndNull('bank_connection_expiring', companyId, error)
    const expiring = expiringBankConnectionsFrom(data ?? [], now)
    if (expiring.length === 0) return null
    // The consent date, not days_left, discriminates the id: the countdown
    // ticking from 14 to 13 days must not resurrect a dismissed notice.
    const consentByid = new Map(
      (data ?? []).map((r) => [r.id as string, r.consent_expires as string | null]),
    )
    const discriminator = boundedDiscriminator(
      expiring.map((c) => `${c.id}=${consentByid.get(c.id) ?? ''}`),
    )
    return {
      id: `bank_connection_expiring:${discriminator}`,
      category: 'bank_connection_expiring',
      severity: 'warning',
      messageKey: expiring.length === 1 ? 'bank_expiring_one' : 'bank_expiring_many',
      messageParams:
        expiring.length === 1
          ? { bank: expiring[0].bank_name, days: expiring[0].days_left }
          : { count: expiring.length },
      actionKey: 'bank_expiring_action',
      actionHref: '/settings/banking',
    }
  } catch (err) {
    return logAndNull(
      'bank_connection_expiring',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}

/** The deadline as an ICU date argument: midday UTC, so the Swedish calendar day is the one shown in both time zones around it. */
function deadlineParam(deadline: string): number {
  return Date.parse(`${deadline}T12:00:00Z`)
}

/**
 * bank_switch_needed: Enable Banking connections the switch campaign still
 * waits for (lib/bank-feed/switch-campaign.ts, the same computation the Att
 * göra row and the mails read). One notice however many connections: the
 * single one links straight into Koppla banken in switch mode, several link
 * to Kopplingar, where each row offers the switch. Before the deadline the
 * line is one plain call to action, "Uppdatera din bankkoppling här" with
 * "här" as the link; the date is the Att göra row's and the mails'. Past the
 * deadline the wording is the broken connection's: the feed has stopped. The
 * id carries the connection ids, the deadline and whether it has passed, so a
 * dismissal before the deadline resurfaces when the feed stops.
 */
export async function detectBankSwitchNeeded(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<Notice | null> {
  const state = await readSwitchState('bank_switch_needed', supabase, companyId, now)
  return state ? bankSwitchNeededNotice(state) : null
}

/** One read of the campaign state, soft-failing to null like every predicate. */
async function readSwitchState(category: string, supabase: SupabaseClient, companyId: string, now: Date): Promise<CompanySwitchState | null> {
  try {
    return await switchStateFor({ supabase, companyId }, { now })
  } catch (err) {
    return logAndNull(category, companyId, err instanceof Error ? { message: err.message } : null)
  }
}

/**
 * Both switch notices from ONE read of the campaign state: what the
 * aggregate calls, so Hem pays for the door and the bank_connections read
 * once, not once per category.
 */
export async function detectBankSwitchNotices(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<Notice[]> {
  const state = await readSwitchState('bank_switch', supabase, companyId, now)
  if (!state) return []
  return [bankSwitchNeededNotice(state), bankSwitchUncoveredNotice(state)].filter((n): n is Notice => n !== null)
}

/** The bank_switch_needed notice for a computed state (pure; the detector and the tests share it). */
export function bankSwitchNeededNotice(state: CompanySwitchState): Notice | null {
  if (state.pending.length === 0) return null
  const one = state.pending.length === 1 ? state.pending[0] : null
  const discriminator = boundedDiscriminator(state.pending.map((p) => `${p.connection_id}=${state.deadline}`))
  const bankName = one ? one.bank_name || null : null
  const params: Record<string, string | number> = one
    ? bankName
      ? { bank: bankName, deadline: deadlineParam(state.deadline) }
      : { deadline: deadlineParam(state.deadline) }
    : { count: state.pending.length, deadline: deadlineParam(state.deadline) }
  if (state.passed) {
    return {
      id: `bank_switch_needed:${discriminator}:stopped`,
      category: 'bank_switch_needed',
      severity: 'error',
      messageKey: one ? (bankName ? 'bank_switch_stopped_one' : 'bank_switch_stopped_one_unnamed') : 'bank_switch_stopped_many',
      messageParams: params,
      actionKey: 'bank_switch_action',
      actionHref: switchLinkFor(state),
    }
  }
  return {
    id: `bank_switch_needed:${discriminator}`,
    category: 'bank_switch_needed',
    severity: 'warning',
    messageKey: one ? 'bank_switch_update_one' : 'bank_switch_update_many',
    messageParams: params,
    actionKey: 'bank_switch_here',
    actionHref: switchLinkFor(state),
  }
}

/**
 * bank_switch_uncovered: Enable Banking connections at banks Open Payments
 * does not reach. Their path once Enable Banking ends is the file import, so
 * the line says so and links to /import. Stable per set of connections;
 * past the deadline the wording says the old connection has ended, under a
 * new id so a dismissal before the deadline resurfaces.
 */
export async function detectBankSwitchUncovered(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<Notice | null> {
  const state = await readSwitchState('bank_switch_uncovered', supabase, companyId, now)
  return state ? bankSwitchUncoveredNotice(state) : null
}

/** The bank_switch_uncovered notice for a computed state (pure). */
export function bankSwitchUncoveredNotice(state: CompanySwitchState): Notice | null {
  if (state.uncovered.length === 0) return null
  const one = state.uncovered.length === 1 ? state.uncovered[0] : null
  const bankName = one ? one.bank_name || null : null
  const stopped = state.passed ? '_stopped' : ''
  // Before the deadline the line names the day the feed ends.
  const deadline: Record<string, string | number> = state.passed ? {} : { deadline: deadlineParam(state.deadline) }
  const params: Record<string, string | number> = one ? (bankName ? { bank: bankName, ...deadline } : deadline) : { count: state.uncovered.length, ...deadline }
  return {
    id: `bank_switch_uncovered:${boundedDiscriminator(state.uncovered.map((u) => u.connection_id))}${state.passed ? ':stopped' : ''}`,
    category: 'bank_switch_uncovered',
    severity: 'warning',
    messageKey: one ? (bankName ? `bank_uncovered${stopped}_one` : `bank_uncovered${stopped}_one_unnamed`) : `bank_uncovered${stopped}_many`,
    messageParams: Object.keys(params).length > 0 ? params : undefined,
    actionKey: 'bank_uncovered_action',
    actionHref: '/import',
  }
}

/**
 * skv_disconnected: a stored Skatteverket connection that can no longer
 * authenticate. Mirrors the skatteverket extension's /status route exactly
 * (needs_reconsent flag, or expired with no usable refresh token) and runs
 * the shared storedSkvSessionNeedsReconnect decision over the row. Connections are
 * per (user, company), so the predicate needs the caller's user id.
 * Refresh-token ciphertext is read only for a null check and never returned.
 *
 * `serviceClient` must be a service-role client: the token columns are
 * withheld from end-user roles, so a session client is refused. userId and
 * companyId come from the authenticated request, which confines the read to
 * the caller's own row.
 */
export async function detectSkvDisconnected(
  serviceClient: SupabaseClient,
  userId: string,
  companyId: string,
  now: Date = new Date(),
): Promise<Notice | null> {
  try {
    if ((process.env.SKATTEVERKET_DISABLED ?? '').toLowerCase() === 'true') return null
    const { data, error } = await serviceClient
      .from('skatteverket_tokens')
      .select('status, expires_at, refresh_token, refresh_count, last_error_at')
      .eq('user_id', userId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) return logAndNull('skv_disconnected', companyId, error)
    if (!data) return null

    const status = (data.status as string | null) ?? 'active'
    const expiresAt = data.expires_at as string | null
    // Same rule as the extension's /status route: a refresh token past its
    // 65-minute life does not count as refreshable (lib/skatteverket/session-lifetime).
    const row = {
      status,
      expires_at: expiresAt,
      has_refresh_token: data.refresh_token !== null,
      refresh_count: data.refresh_count as number | null,
    }
    if (!storedSkvSessionNeedsReconnect(row, now)) return null
    const needsReconsent = status === 'needs_reconsent'
    // Last, so the ombud lookup only runs for a session that would nag.
    if (await hasSkatteverketOmbudReadAccess(companyId)) return null
    // needs_reconsent rows discriminate on when the terminal error was
    // detected; refresh-exhausted rows on when the token expired: either way
    // a NEW failure after a successful re-consent mints a new id.
    const discriminator = needsReconsent
      ? `needs_reconsent@${(data.last_error_at as string | null) ?? ''}`
      : `expired@${expiresAt ?? ''}`
    return {
      id: `skv_disconnected:${discriminator}`,
      category: 'skv_disconnected',
      severity: 'error',
      messageKey: 'skv_disconnected',
      actionKey: 'skv_disconnected_action',
      actionHref: '/settings/skatteverket',
    }
  } catch (err) {
    return logAndNull(
      'skv_disconnected',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}

/**
 * pos_connection_action: point-of-sale connections whose fetch has stopped
 * and waits for a person (health 'action_required'). Before, that state
 * showed only on the Kassa page and in its settings, so a company that books
 * its sales from the day reports learned of it by missing them. Several
 * venues fold into one counted notice. The id carries the connection ids
 * only: health_code can change between retries of the same incident.
 */
export async function detectPosConnectionAction(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Notice | null> {
  try {
    const { data, error } = await supabase
      .from('pos_connections')
      .select('id, venue_name')
      .eq('company_id', companyId)
      .eq('status', 'active')
      .eq('health', 'action_required')
    if (error) return logAndNull('pos_connection_action', companyId, error)
    const rows = data ?? []
    if (rows.length === 0) return null
    return {
      id: `pos_connection_action:${boundedDiscriminator(rows.map((r) => r.id as string))}`,
      category: 'pos_connection_action',
      severity: 'error',
      messageKey: rows.length === 1 ? 'pos_action_one' : 'pos_action_many',
      messageParams: rows.length === 1 ? { venue: rows[0].venue_name as string } : { count: rows.length },
      actionKey: 'pos_action_action',
      actionHref: '/settings/pos',
    }
  } catch (err) {
    return logAndNull(
      'pos_connection_action',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}

/** Where a waiting Kivra row opens Kivra again and watches for the activation. */
export const KIVRA_WAITING_HREF = '/settings/connections'

/**
 * kivra_activation_waiting: a Kivra mailbox connected from Accounted whose
 * activation at Kivra never came (receive_state 'pending'), started long
 * enough ago that the person has left Kivra's page. The id carries the row
 * and the start of this attempt, so a new attempt that also stalls surfaces
 * again after a dismissal.
 */
export async function detectKivraActivationWaiting(
  supabase: SupabaseClient,
  companyId: string,
  now: Date,
): Promise<Notice | null> {
  try {
    const { data, error } = await supabase
      .from('digital_mailbox_connections')
      .select('id, receive_connected_at, created_at')
      .eq('company_id', companyId)
      .eq('provider', 'kivra')
      .eq('receive_state', 'pending')
      .limit(1)
      .maybeSingle()
    if (error) return logAndNull('kivra_activation_waiting', companyId, error)
    return kivraActivationWaitingNotice(data as KivraWaitingRow | null, now)
  } catch (err) {
    return logAndNull('kivra_activation_waiting', companyId, err instanceof Error ? { message: err.message } : null)
  }
}

interface KivraWaitingRow {
  id: string
  receive_connected_at: string | null
  created_at: string | null
}

/** The kivra_activation_waiting notice for a waiting row (pure; the detector and the tests share it). */
export function kivraActivationWaitingNotice(row: KivraWaitingRow | null, now: Date): Notice | null {
  if (!row) return null
  const since = row.receive_connected_at ?? row.created_at
  if (!kivraPendingLongEnough(since, now)) return null
  return {
    id: `kivra_activation_waiting:${row.id}:${since}`,
    category: 'kivra_activation_waiting',
    severity: 'warning',
    messageKey: 'kivra_waiting',
    actionKey: 'kivra_waiting_action',
    actionHref: KIVRA_WAITING_HREF,
  }
}

/**
 * mail_connection_broken: the caller's own mailboxes that stopped answering
 * (see lib/notices/types.ts). mail_connections has RLS with no policies (its
 * rows carry live refresh tokens), so this reads on the service role, only
 * the safe columns, filtered to the authenticated caller's company and user.
 * The id carries each row and its status, so reconnecting and breaking again
 * is a new notice.
 */
export async function detectMailConnectionBroken(
  service: SupabaseClient,
  userId: string,
  companyId: string,
): Promise<Notice | null> {
  try {
    if (!ENABLED_EXTENSION_IDS.has('mail')) return null
    const { data, error } = await service
      .from('mail_connections')
      .select('id, email_address, status')
      .eq('company_id', companyId)
      .eq('connected_by', userId)
      .neq('status', 'active')
      .order('created_at', { ascending: true })
    if (error) return logAndNull('mail_connection_broken', companyId, error)
    return mailConnectionBrokenNotice((data ?? []) as StoppedMailbox[])
  } catch (err) {
    return logAndNull('mail_connection_broken', companyId, err instanceof Error ? { message: err.message } : null)
  }
}

interface StoppedMailbox {
  id: string
  email_address: string
  status: string
}

/** The mail_connection_broken notice for the caller's stopped mailboxes (pure; the detector and the tests share it). */
export function mailConnectionBrokenNotice(rows: StoppedMailbox[]): Notice | null {
  if (rows.length === 0) return null
  const one = rows.length === 1 ? rows[0]! : null
  return {
    id: `mail_connection_broken:${boundedDiscriminator(rows.map((r) => `${r.id}=${r.status}`))}`,
    category: 'mail_connection_broken',
    severity: 'warning',
    messageKey: one ? 'mail_connection_broken_one' : 'mail_connection_broken_many',
    messageParams: one ? { address: one.email_address } : { count: rows.length },
    actionKey: 'mail_connection_broken_action',
    actionHref: WAYS_IN_HREF,
  }
}

/** Where the connection's row offers the reconnect that brings the files. */
const MIGRATION_CONNECTIONS_HREF = '/import?mode=migration'

/**
 * voucher_files_missing: the latest underlag run ended without access to the
 * files on the verifikat, or stopped with files left to fetch
 * (definition in ./types.ts). Reads the migration extension's kept run
 * directly (core must not import from @/extensions/); the number is the one
 * stored on the run, and the connection and the role are read only for a
 * company in that state. The id carries the connection, not the run: the
 * server starts runs of its own, and each would bring a dismissed notice
 * back. While a run is going, or has no number yet, the state is unsettled.
 */
export async function detectVoucherFilesMissing(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
): Promise<Notice | UnsettledNotice | null> {
  try {
    if (!ENABLED_EXTENSION_IDS.has('arcim-migration')) return null
    const { data, error } = await supabase
      .from('extension_data')
      .select('value')
      .eq('company_id', companyId)
      .eq('extension_id', 'arcim-migration')
      .eq('key', 'document_import_run')
      .maybeSingle()
    if (error) return logAndNull('voucher_files_missing', companyId, error)
    const run = (data as { value?: KeptUnderlagRun } | null)?.value
    if (!run) return null
    const awaitsReconnect = underlagRunAwaitsReconnect(run)
    const stopped =
      awaitsReconnect || (!run.complete && (await readUnderlagFetch(supabase, companyId))?.state === 'stopped')
    const count = run.vouchersWithoutFiles ?? -1
    if (!stopped) {
      if (!run.complete) return { unsettled: 'voucher_files_missing' }
      // Without the file scopes the reconnect could not bring them either.
      if (!underlagRunLacksVoucherFiles(run) || !FORTNOX_DOCUMENT_SCOPES_APPROVED || count === 0) return null
      if (count < 0) return { unsettled: 'voucher_files_missing' }
    }

    const consent = await connectionToActOn(supabase, companyId, userId, run.provider)
    if (consent.error) return logAndNull('voucher_files_missing', companyId, consent.error)
    if (!consent.id) return null
    const provider = MIGRATION_PROVIDERS.find((p) => p.id === run.provider)?.name ?? run.provider
    return {
      id: `voucher_files_missing:${consent.id}`,
      category: 'voucher_files_missing',
      severity: 'info',
      // A run that stopped has no number of its own.
      messageKey: awaitsReconnect ? 'voucher_files_stopped' : stopped ? 'voucher_files_unfinished' : 'voucher_files_missing',
      messageParams: stopped ? { provider } : { count, provider },
      actionKey: 'voucher_files_missing_action',
      actionHref: MIGRATION_CONNECTIONS_HREF,
    }
  } catch (err) {
    return logAndNull('voucher_files_missing', companyId, err instanceof Error ? { message: err.message } : null)
  }
}

/** The company's active connection to a migration provider, when the person may book through it; else no id. */
async function connectionToActOn(supabase: SupabaseClient, companyId: string, userId: string, provider: string):
  Promise<{ id: string | null; error: { message: string } | null }> {
  const [consent, member] = await Promise.all([
    supabase
      .from('provider_consents')
      .select('id')
      .eq('company_id', companyId)
      .eq('provider', provider)
      .eq('status', 1)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase.from('company_members').select('role').eq('company_id', companyId).eq('user_id', userId).maybeSingle(),
  ])
  const role = (member.data as { role: string } | null)?.role ?? null
  const mayBook = roleMayWrite(role) && !isInvoicerRole(role)
  return { id: mayBook ? (consent.data as { id: string } | null)?.id ?? null : null, error: consent.error ?? member.error }
}

/**
 * fortnox_topup_stopped: the nightly fetch of new vouchers from Fortnox
 * stopped by itself (definition in ./types.ts). Before, only the connection's
 * own row said so, on a page nobody opens once the import is done. It follows
 * the run as the worker stored it: a third failed night that only shows once
 * its import has ended is stored, and told, the next night. The id
 * carries the choice the run stopped: turned on again and stopped again, it is
 * told again.
 */
export async function detectFortnoxTopupStopped(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
): Promise<Notice | null> {
  try {
    if (!ENABLED_EXTENSION_IDS.has('arcim-migration')) return null
    const { data, error } = await supabase
      .from('extension_data')
      .select('key, value')
      .eq('company_id', companyId)
      .eq('extension_id', 'arcim-migration')
      .in('key', ['fortnox_topup', 'fortnox_topup_run'])
    if (error) return logAndNull('fortnox_topup_stopped', companyId, error)
    const rows = new Map((data ?? []).map((row) => [row.key as string, row.value as unknown]))
    const setting = rows.get('fortnox_topup') as { enabled: boolean; changedAt: string; consentId: string } | undefined
    if (!setting || !isFortnoxTopupStopped(setting, rows.get('fortnox_topup_run') as { outcome: string; settingChangedAt: string } | undefined)) {
      return null
    }
    const consent = await connectionToActOn(supabase, companyId, userId, 'fortnox')
    if (consent.error) return logAndNull('fortnox_topup_stopped', companyId, consent.error)
    if (!consent.id) return null
    // The reason is shown on the connection it fetched through. When that one is gone the new one's switch is just off.
    let replaced = false
    if (consent.id !== setting.consentId) {
      const own = await supabase.from('provider_consents').select('id')
        .eq('company_id', companyId).eq('id', setting.consentId).eq('status', 1).maybeSingle()
      if (own.error) return logAndNull('fortnox_topup_stopped', companyId, own.error)
      replaced = !own.data
    }
    return {
      id: `fortnox_topup_stopped:${setting.changedAt}`,
      category: 'fortnox_topup_stopped',
      severity: 'error',
      messageKey: replaced ? 'fortnox_topup_left_behind' : 'fortnox_topup_stopped',
      actionKey: replaced ? 'fortnox_topup_left_behind_action' : 'fortnox_topup_stopped_action',
      actionHref: MIGRATION_CONNECTIONS_HREF,
    }
  } catch (err) {
    return logAndNull('fortnox_topup_stopped', companyId, err instanceof Error ? { message: err.message } : null)
  }
}

interface KeptUnderlagRun extends UnderlagRunOutcome {
  provider: string
  needsReconnect?: boolean
  vouchersWithoutFiles?: number
}

/** Brand names stay untranslated; the sentence around them is localised. */
const BACKUP_PROVIDER_LABELS: Record<string, string> = {
  google_drive: 'Google Drive',
  dropbox: 'Dropbox',
}

interface BackupConnectionValue {
  status?: 'active' | 'needs_reauth'
  needs_reauth_at?: string
}

interface BackupScheduleValue {
  last_auto_sync_status?: 'success' | 'error' | null
  last_auto_sync_at?: string | null
}

/**
 * backup_failing: a connected cloud-backup destination with a dead token or
 * an errored last auto-sync. Reads the cloud-backup extension's rows in
 * extension_data directly (core must not import from @/extensions/, so the
 * keys and value shapes are mirrored here, same as the old
 * BackupHealthBanner mirrored the status API's shape). Multiple failing
 * providers fold into ONE notice: a working Drive backup does not make a
 * broken Dropbox backup acceptable, but two failures must not stack two
 * lines either.
 */
export async function detectBackupFailing(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Notice | null> {
  try {
    if (!ENABLED_EXTENSION_IDS.has('cloud-backup')) return null
    const { data, error } = await supabase
      .from('extension_data')
      .select('key, value')
      .eq('company_id', companyId)
      .eq('extension_id', 'cloud-backup')
      .in('key', [
        'google_drive_connection',
        'google_drive_schedule',
        'dropbox_connection',
        'dropbox_schedule',
      ])
    if (error) return logAndNull('backup_failing', companyId, error)
    const byKey = new Map((data ?? []).map((r) => [r.key as string, r.value]))

    const failing: { provider: string; reason: 'reauth' | 'sync_error' }[] = []
    for (const provider of ['google_drive', 'dropbox']) {
      const connection = byKey.get(`${provider}_connection`) as BackupConnectionValue | undefined
      if (!connection) continue
      const schedule = byKey.get(`${provider}_schedule`) as BackupScheduleValue | undefined
      if (connection.status === 'needs_reauth') {
        failing.push({ provider, reason: 'reauth' })
      } else if (schedule?.last_auto_sync_status === 'error') {
        failing.push({ provider, reason: 'sync_error' })
      }
    }
    if (failing.length === 0) return null

    const names = failing
      .map((f) => BACKUP_PROVIDER_LABELS[f.provider] ?? f.provider)
      .join(' + ')
    const allNeedReauth = failing.every((f) => f.reason === 'reauth')
    // Deliberately NO timestamp in the discriminator: the cron re-stamps
    // last_auto_sync_at on every failed run (and can re-stamp needs_reauth_at
    // on retries), which would resurrect a dismissed notice daily while the
    // SAME incident persists. The id is stable per (provider, reason) and the
    // opposite direction (a NEW failure after a healthy spell must resurface)
    // is guaranteed by the stale-dismissal reaping in aggregate.ts; contract
    // in lib/notices/types.ts.
    const discriminator = failing
      .map((f) => `${f.provider}=${f.reason}`)
      .sort()
      .join(',')
    return {
      id: `backup_failing:${discriminator}`,
      category: 'backup_failing',
      severity: 'error',
      messageKey: allNeedReauth ? 'backup_reauth' : 'backup_failing',
      messageParams: { provider: names },
      actionKey: 'backup_action',
      actionHref: '/export#cloud-backup',
    }
  } catch (err) {
    return logAndNull(
      'backup_failing',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}

/**
 * other_account_hint: the wrong-login nudge (#1231). Delegates the detection
 * to lib/notices/other-account-hint (which already fails soft to false); this
 * wrapper only shapes it as the lowest-priority notice. The id carries no
 * state discriminator: the condition is "this account is empty while another
 * holds the bookkeeping", which either holds or stops holding.
 */
export async function detectOtherAccountHint(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
): Promise<Notice | null> {
  try {
    const show = await shouldShowOtherAccountHint(supabase, userId)
    if (!show) return null
    return {
      id: 'other_account_hint',
      category: 'other_account_hint',
      severity: 'warning',
      messageKey: 'other_account_hint',
      actionKey: 'other_account_hint_action',
      // Client surfaces override this with a sign-out handler; the href is
      // the no-JS fallback destination.
      actionHref: '/login',
    }
  } catch (err) {
    return logAndNull(
      'other_account_hint',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}

/**
 * skv_unexplained: the skattekonto's latest reconciliation summary (written
 * by the skatteverket extension on every sync) shows an unexplained
 * difference above the drift tolerance. Reads extension_data directly (core
 * must not import from @/extensions/; the key and value shape live in
 * lib/reconciliation/skattekonto-latest.ts, which the extension imports).
 * The id carries the signed whole-krona amount, so öre-level movement does
 * not resurface a dismissed notice while a materially different difference
 * does.
 *
 * Only a successful sync rewrites the summary, so a company whose syncs
 * stopped (no connection, an expired BankID session, the cron no longer
 * picking it) kept its last figure for good. The live reconciliation's rules
 * decide instead: the saldo counts only while the company is connected
 * (readSkatteverketConnection) and while it is fresh (isOutsideTruthStale).
 * A stale or disconnected summary says nothing about the books today.
 */
export async function detectSkvUnexplained(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<Notice | null> {
  try {
    if (!ENABLED_EXTENSION_IDS.has(SKATTEKONTO_EXTENSION_ID)) return null
    const { data, error } = await supabase
      .from('extension_data')
      .select('key, value')
      .eq('company_id', companyId)
      .eq('extension_id', SKATTEKONTO_EXTENSION_ID)
      .in('key', [SKATTEKONTO_RECONCILIATION_LATEST_KEY, SKATTEKONTO_DRIFT_TOLERANCE_KEY])
    if (error) return logAndNull('skv_unexplained', companyId, error)
    const byKey = new Map((data ?? []).map((r) => [r.key as string, r.value]))
    const latest = byKey.get(SKATTEKONTO_RECONCILIATION_LATEST_KEY) as SkattekontoReconciliationLatest | undefined
    const toleranceRaw = byKey.get(SKATTEKONTO_DRIFT_TOLERANCE_KEY)
    const tolerance = typeof toleranceRaw === 'number' ? toleranceRaw : DEFAULT_SKATTEKONTO_TOLERANCE_SEK
    const unexplained = skattekontoUnexplainedFrom(latest, tolerance)
    if (unexplained == null) return null
    if (isOutsideTruthStale(latest?.as_of, todayIsoStockholm(now))) return null
    // A failed read is 'unknown', never "not connected": the reconciliation
    // keeps the saldo then, and so does this notice.
    const connection = await readSkatteverketConnection(supabase, companyId).catch(
      (): SkatteverketConnectionState => 'unknown',
    )
    if (connection === 'not_connected') return null
    const whole = Math.round(unexplained)
    return {
      id: `skv_unexplained:${whole >= 0 ? '+' : '-'}${Math.abs(whole)}`,
      category: 'skv_unexplained',
      severity: 'warning',
      messageKey: 'skv_unexplained',
      messageParams: { amount: formatCurrency(unexplained, 'SEK') },
      actionKey: 'skv_unexplained_action',
      actionHref: '/reconciliation?account=skattekonto',
    }
  } catch (err) {
    return logAndNull(
      'skv_unexplained',
      companyId,
      err instanceof Error ? { message: err.message } : null,
    )
  }
}
