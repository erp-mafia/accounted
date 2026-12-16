import type { PaymentFeedConnection, PaymentFeedProvider } from '@accounted/connect-contract'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { loadBookableAccounts } from '@/lib/bookkeeping/bookable-accounts'
import { companyOrgNumber } from '@/lib/company/org-number'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { Logger } from '@/lib/logger'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { OPEN_PROVIDER_HANDOFF_STATUSES } from '@/lib/payments/provider-handoffs'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { cashAccountChosenTwice, cashAccountsOfOtherBalances, feedCashAccountRefusal, type FeedCashAccount } from './cash-account-choice'
import {
  PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
  PAYMENT_FEEDS_CONNECT_UNCONFIGURED,
  PaymentFeedsConnectError,
  connectPaymentFeed as connectAtConnect,
  disconnectPaymentFeed as disconnectAtConnect,
  isPaymentFeedsConnectConfigured,
  listPaymentFeedProviders,
  type PaymentFeedsConnectDeps,
} from './connect-client'
import { isPayoutsAccount } from './payouts-account'
import {
  applyPaymentFeedSettingsPatch,
  paymentFeedSettingsPatchSchema,
  resolvePaymentFeedSettings,
  unknownAccountRefs,
  type PaymentFeedSettings,
  type PaymentFeedSettingsPatch,
} from './settings'
import { syncPaymentFeedConnection, type PaymentFeedSyncResult } from './sync'
import { connectionAccounts, connectionFeeds, type PaymentFeedConnectionRow, type PaymentFeedConnectionServerRow } from './types'

/**
 * Payment feeds as service functions behind the dashboard's session routes.
 * Members read the connections; every write here goes through the service
 * role after the caller's door authorised the user.
 *
 * The credentials a person enters to connect pass through
 * connectPaymentFeedProvider to Connect and nowhere else: they are not
 * stored, not logged and not part of any answer.
 */

/**
 * The columns members may read: every column but the handle. A constant of
 * this file so the schema guard checks each name.
 */
const CONNECTION_COLUMNS =
  'id, company_id, provider, provider_name, route, merchant_ref, merchant_name, feeds, accepts, accounts, status, health, health_code, next_run_at, lease_until, last_success_at, last_error_code, last_error_at, failures_in_row, settings, cursors, created_by, created_at, ended_by, ended_at, updated_at'

/** Test seam for the Connect transport. */
let connectDeps: PaymentFeedsConnectDeps = {}
export function setPaymentFeedsConnectDepsForTesting(deps: PaymentFeedsConnectDeps): void {
  connectDeps = deps
}
export function paymentFeedsConnectDeps(): PaymentFeedsConnectDeps {
  return connectDeps
}

function admin() {
  return createServiceClientNoCookies()
}

export interface PaymentFeedConnectionView extends PaymentFeedConnectionRow {
  /** The stored settings as one entry per balance of the connection. */
  resolved_settings: PaymentFeedSettings
}

function view(row: PaymentFeedConnectionRow): PaymentFeedConnectionView {
  // Never hand the handle on, whatever the select returned.
  const { connection_handle: _handle, ...visible } = row as PaymentFeedConnectionServerRow
  const accounts = connectionAccounts(row.accounts)
  return { ...visible, accounts, feeds: connectionFeeds(row.feeds), resolved_settings: resolvePaymentFeedSettings(row.settings, accounts) }
}

/** Connect's refusals at `connect`, in this ledger's codes. */
const CONNECT_REFUSALS: Readonly<Record<string, string>> = {
  [PAYMENT_FEEDS_CONNECT_UNCONFIGURED]: 'PAYMENT_FEED_CONNECT_UNCONFIGURED',
  CONNECTOR_PAYMENT_FEEDS_PROVIDER_UNKNOWN: 'PAYMENT_FEED_PROVIDER_UNKNOWN',
  CONNECTOR_PAYMENT_FEEDS_CREDENTIALS_INVALID: 'PAYMENT_FEED_CREDENTIALS_INVALID',
  CONNECTOR_PAYMENT_FEEDS_COMPANY_MISMATCH: 'PAYMENT_FEED_COMPANY_MISMATCH',
  CONNECTOR_PAYMENT_FEEDS_ALREADY_CONNECTED: 'PAYMENT_FEED_ALREADY_CONNECTED',
  // The credentials work, but the provider names the merchant only on a
  // payout and has made none yet: nothing to key a connection by until then.
  CONNECTOR_PAYMENT_FEEDS_MERCHANT_UNNAMED: 'PAYMENT_FEED_MERCHANT_UNNAMED',
}

function connectFailure(err: unknown): { ok: false; code: string; details?: Record<string, unknown> } {
  if (err instanceof PaymentFeedsConnectError) {
    const code = CONNECT_REFUSALS[err.code]
    if (code) return { ok: false, code }
    return { ok: false, code: 'PAYMENT_FEED_CONNECT_FAILED', details: { connect_code: err.code, retryable: err.retryable } }
  }
  throw err
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

/**
 * The providers Connect offers this company: none on an installation without
 * a connector key, and none from a Connect without the family (an older or
 * self-hosted deploy answers the path with the site's own not-found page, a
 * 404 without Connect's envelope). Connect states its own refusals in an
 * envelope, so a 404 that carries one, and every other failure, is a failure.
 */
export async function listAvailablePaymentFeedProviders(
  ctx: OperationContext,
): Promise<OperationOutcome<{ providers: PaymentFeedProvider[]; available: boolean }>> {
  if (!isPaymentFeedsConnectConfigured(connectDeps)) return { ok: true, data: { providers: [], available: false } }
  try {
    const answer = await listPaymentFeedProviders(ctx.companyId, connectDeps)
    return { ok: true, data: { providers: answer.providers, available: true } }
  } catch (err) {
    if (err instanceof PaymentFeedsConnectError && err.code === 'HTTP_404') return { ok: true, data: { providers: [], available: true } }
    return connectFailure(err)
  }
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export async function listPaymentFeedConnections(
  ctx: OperationContext,
  input: { include_ended?: boolean } = {},
): Promise<OperationOutcome<{ connections: PaymentFeedConnectionView[]; available: boolean }>> {
  let query = ctx.supabase
    .from('payment_feed_connections')
    .select(CONNECTION_COLUMNS)
    .eq('company_id', ctx.companyId)
    .order('created_at', { ascending: false })
  if (!input.include_ended) query = query.neq('status', 'disconnected')
  const { data, error } = await query
  if (error) {
    ctx.log.error('payment feed connections read failed', error)
    return { ok: false, code: 'PAYMENT_FEED_READ_FAILED' }
  }
  return {
    ok: true,
    data: {
      connections: ((data ?? []) as unknown as PaymentFeedConnectionRow[]).map(view),
      available: isPaymentFeedsConnectConfigured(connectDeps),
    },
  }
}

export interface ConnectPaymentFeedInput {
  provider: string
  /** The connect form's values by credential field key. In transit only. */
  credentials: Record<string, string>
}

/**
 * Connect a provider with the credentials the company created at it. Connect
 * checks them with the provider and keeps them; this ledger stores what
 * Connect answers: the merchant, the balances and the handle.
 *
 * Connecting a merchant the company already holds a live connection to is a
 * reconnect: Connect rotates the handle, and the same row takes the new one
 * and reads on from where it was.
 */
export async function connectPaymentFeedProvider(
  ctx: OperationContext,
  input: ConnectPaymentFeedInput,
): Promise<OperationOutcome<{ connection: PaymentFeedConnectionView; reconnected: boolean }>> {
  if (await isSandboxCompany(ctx.supabase, ctx.companyId)) return { ok: false, code: 'PAYMENT_FEED_SANDBOX_BLOCKED' }
  // Digits only, as the contract carries it.
  const orgNumber = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!orgNumber) return { ok: false, code: 'PAYMENT_FEED_ORG_NUMBER_MISSING' }

  let connection: PaymentFeedConnection
  try {
    connection = await connectAtConnect(ctx.companyId, { provider: input.provider, orgNumber, credentials: input.credentials }, connectDeps)
  } catch (err) {
    return connectFailure(err)
  }

  const client = admin()
  /** Nothing could be stored for the handle Connect gave: end it there, so no credentials stay behind a handle nobody holds. */
  const releaseAtConnect = async () => {
    try {
      await disconnectAtConnect(ctx.companyId, connection.connectionHandle, connectDeps)
    } catch {
      // a new connect rotates the handle anyway
    }
  }
  /**
   * A row the company already holds for this merchant still carries the
   * handle from before, and Connect rotated it at this connect: that handle
   * is dead while the row looks healthy until its next run, hours away. It
   * is made due at once, so its next read finds out. For a connect whose
   * result could not be stored; best effort, as that write just failed.
   */
  const makeLiveRowDue = async () => {
    const { error: dueError } = await client
      .from('payment_feed_connections')
      .update({ next_run_at: new Date().toISOString() })
      .eq('company_id', ctx.companyId)
      .eq('provider', connection.provider.ref)
      .eq('merchant_ref', connection.merchantRef)
      .neq('status', 'disconnected')
    if (dueError) {
      ctx.log.error('payment feed connection could not be made due after a connect that was not stored', dueError, {
        provider: connection.provider.ref,
      })
    }
  }
  const { data: live, error: liveError } = await client
    .from('payment_feed_connections')
    .select('id')
    .eq('company_id', ctx.companyId)
    .eq('provider', connection.provider.ref)
    .eq('merchant_ref', connection.merchantRef)
    .neq('status', 'disconnected')
    .maybeSingle()
  if (liveError) {
    ctx.log.error('payment feed connection lookup failed', liveError, { provider: connection.provider.ref })
    await releaseAtConnect()
    await makeLiveRowDue()
    return { ok: false, code: 'PAYMENT_FEED_CONNECT_FAILED' }
  }
  const existingId = (live as { id: string } | null)?.id ?? null
  const now = new Date().toISOString()

  // Both payloads are written out so the schema guard checks every column name.
  const write = existingId
    ? client
        .from('payment_feed_connections')
        .update({
          provider_name: connection.provider.displayName,
          merchant_name: connection.merchantName,
          feeds: connection.provider.feeds,
          accepts: connection.provider.accepts ?? [],
          accounts: connection.accounts,
          connection_handle: connection.connectionHandle,
          status: 'active',
          health: 'ok',
          health_code: null,
          failures_in_row: 0,
          next_run_at: now,
        })
        .eq('id', existingId)
        .eq('company_id', ctx.companyId)
        .neq('status', 'disconnected')
        .select(CONNECTION_COLUMNS)
        .single()
    : client
        .from('payment_feed_connections')
        .insert({
          company_id: ctx.companyId,
          provider: connection.provider.ref,
          provider_name: connection.provider.displayName,
          merchant_ref: connection.merchantRef,
          merchant_name: connection.merchantName,
          feeds: connection.provider.feeds,
          accepts: connection.provider.accepts ?? [],
          accounts: connection.accounts,
          connection_handle: connection.connectionHandle,
          status: 'active',
          health: 'ok',
          next_run_at: now,
          created_by: ctx.userId,
        })
        .select(CONNECTION_COLUMNS)
        .single()
  const { data, error } = await write
  if (error || !data) {
    ctx.log.error('payment feed connection write failed', error ?? new Error('no row'), { provider: connection.provider.ref })
    await releaseAtConnect()
    await makeLiveRowDue()
    return { ok: false, code: error?.code === '23505' ? 'PAYMENT_FEED_ALREADY_CONNECTED' : 'PAYMENT_FEED_CONNECT_FAILED' }
  }
  return {
    ok: true,
    created: !existingId,
    data: { connection: view(data as unknown as PaymentFeedConnectionRow), reconnected: existingId !== null },
  }
}

/** The handle Connect gave, read with the service role: members never read it. */
async function connectionHandle(companyId: string, connectionId: string): Promise<string | null> {
  const { data, error } = await admin()
    .from('payment_feed_connections')
    .select('connection_handle')
    .eq('id', connectionId)
    .eq('company_id', companyId)
    .maybeSingle()
  // A failed read is not "no handle": ending the row would skip the end at Connect.
  if (error) throw new Error(`payment feed connection handle read failed: ${error.message}`)
  return (data as unknown as { connection_handle: string | null } | null)?.connection_handle ?? null
}

/**
 * End a connection: Connect is told first, so it forgets the credentials,
 * then the row is ended. Nothing more is read; what was read stays. When
 * Connect cannot be reached the row is ended all the same and keeps its
 * handle, so the end there is made again: by a repeated disconnect, or by the
 * cron (retryOwedPaymentFeedDisconnects).
 */
export async function disconnectPaymentFeedConnection(
  ctx: OperationContext,
  input: { connection_id: string },
): Promise<OperationOutcome<{ connection_id: string; status: 'disconnected' }>> {
  // Read through the caller's client: membership is proven by RLS.
  const { data: row, error: readError } = await ctx.supabase
    .from('payment_feed_connections')
    .select('id, status')
    .eq('id', input.connection_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // A failed read is not a missing connection: nothing was ended.
  if (readError) {
    ctx.log.error('payment feed connection read for a disconnect failed', readError, { connectionId: input.connection_id })
    return { ok: false, code: 'PAYMENT_FEED_DISCONNECT_FAILED' }
  }
  const connection = row as Pick<PaymentFeedConnectionRow, 'id' | 'status'> | null
  if (!connection) return { ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id } }

  const warnings: OperationWarning[] = []
  // Counted only where it decides: an ended row ends what is left below either way.
  const openHandoffs = connection.status === 'active' ? await openHandoffCount(ctx, connection.id) : 0
  // Invoices the provider still holds to be paid: taken back first, while the
  // provider can be told. Once it refuses the credentials nobody can tell it,
  // and ending the connection must not wait for that.
  if (openHandoffs > 0 && connection.status === 'active') {
    return { ok: false, code: 'PAYMENT_FEED_HOLDS_INVOICES', details: { count: openHandoffs } }
  }
  const handle = await connectionHandle(ctx.companyId, connection.id)
  let ended = true
  if (handle) {
    try {
      await disconnectAtConnect(ctx.companyId, handle, connectDeps)
    } catch (err) {
      // The local end stands either way: this ledger stops reading.
      ended = false
      ctx.log.warn('payment feed disconnect at Connect failed; ending locally', {
        connectionId: connection.id,
        code: err instanceof PaymentFeedsConnectError ? err.code : 'unknown',
      })
      warnings.push({
        code: 'PAYMENT_FEED_DISCONNECT_REMOTE_FAILED',
        message_sv: 'Kopplingen är avslutad här, men Accounted Connect kunde inte nås. Inget mer hämtas, och avslutet där görs om automatiskt.',
        message_en: 'The connection is ended here, but Accounted Connect could not be reached. Nothing more is fetched, and the end there is retried automatically.',
      })
    }
  }
  const answer = () => ({ ok: true as const, data: { connection_id: connection.id, status: 'disconnected' as const }, ...(warnings.length ? { warnings } : {}) })
  const client = admin()
  // Whatever the provider still holds, the ones counted above or one handed
  // over while Connect was being told (the database refuses a new one once the
  // row is ended): ended here, said once, so no invoice waits on a connection
  // that can no longer reach the provider. Asked on a repeated disconnect too,
  // so a clean-up that failed the first time is made then.
  const endLeftHandoffs = async () => {
    const { data: leftRows, error: handoffError } = await client
      .from('supplier_invoice_provider_handoffs')
      .update({ status: 'ended', end_reason: 'disconnected', ended_at: new Date().toISOString() })
      .eq('connection_id', connection.id)
      .eq('company_id', ctx.companyId)
      .in('status', [...OPEN_PROVIDER_HANDOFF_STATUSES])
      .select('id')
    if (handoffError) ctx.log.error('hand-overs of an ended payment feed connection could not be ended', handoffError, { connectionId: connection.id })
    const left = (leftRows ?? []).length
    if (left > 0) {
      warnings.push({
        code: 'PAYMENT_FEED_INVOICES_LEFT_AT_PROVIDER',
        message_sv: `Betaltjänsten har kvar ${left === 1 ? 'en leverantörsfaktura' : `${left} leverantörsfakturor`} att betala. Ta bort dem där innan du betalar dem på annat sätt.`,
        message_en: `The payment provider still holds ${left === 1 ? 'one supplier invoice' : `${left} supplier invoices`} to pay. Remove them there before paying them another way.`,
      })
    }
  }
  if (connection.status === 'disconnected') {
    // Ended before: only the end at Connect was still owed.
    if (handle && ended) {
      const { error: clearError } = await client
        .from('payment_feed_connections')
        .update({ connection_handle: null })
        .eq('id', connection.id)
        .eq('company_id', ctx.companyId)
        .eq('status', 'disconnected')
        .eq('connection_handle', handle)
      if (clearError) ctx.log.error('payment feed handle clear after a repeated disconnect failed', clearError, { connectionId: connection.id })
    }
    await endLeftHandoffs()
    return answer()
  }
  const { error } = await client
    .from('payment_feed_connections')
    .update({
      status: 'disconnected',
      connection_handle: ended ? null : handle,
      ended_at: new Date().toISOString(),
      ended_by: ctx.userId,
      lease_until: new Date(0).toISOString(),
      // An end still owed at Connect is due for the cron's retry at once.
      next_run_at: new Date().toISOString(),
    })
    .eq('id', connection.id)
    .eq('company_id', ctx.companyId)
  if (error) {
    ctx.log.error('payment feed disconnect failed', error, { connectionId: connection.id })
    return { ok: false, code: 'PAYMENT_FEED_DISCONNECT_FAILED' }
  }
  await endLeftHandoffs()
  return answer()
}

/** Supplier invoices the connection's provider still holds to be paid. Throws on a failed read. */
async function openHandoffCount(ctx: OperationContext, connectionId: string): Promise<number> {
  const { count, error } = await ctx.supabase
    .from('supplier_invoice_provider_handoffs')
    .select('id', { count: 'exact', head: true })
    .eq('connection_id', connectionId)
    .eq('company_id', ctx.companyId)
    .in('status', [...OPEN_PROVIDER_HANDOFF_STATUSES])
  if (error) throw new Error(`payment feed hand-over count failed: ${error.message}`)
  return count ?? 0
}

/** How many owed ends one cron run retries. */
const OWED_END_BATCH = 20
/** How long an owed end that failed for now waits before its next try. */
const OWED_END_RETRY_MS = 30 * 60 * 1000
/** Answers about the installation itself: no handle can be ended until a person acts. */
const INSTALLATION_CODES = new Set([
  PAYMENT_FEEDS_CONNECT_UNCONFIGURED,
  'CONNECTOR_SCOPE_MISSING',
  'CONNECTOR_KEY_INVALID',
  'CONNECTOR_KEY_MISSING',
  'CONNECTOR_KEY_SUSPENDED',
])

/**
 * Ended connections whose end at Connect is still owed (Connect could not be
 * reached when a person disconnected): end them there now and clear the
 * handle. Run by the cron, each row only before `deadlineMs`, the longest
 * waiting first. A failure that may pass stays owed and waits
 * OWED_END_RETRY_MS; a refusal Connect states about that one handle clears
 * it (nothing more can be ended through it); a refusal of the installation,
 * or an answer that is not Connect's, stops the run and keeps every handle.
 */
export async function retryOwedPaymentFeedDisconnects(log: Logger, options: { deadlineMs?: number } = {}): Promise<{ ended: number; failed: number }> {
  const client = admin()
  const { data, error } = await client
    .from('payment_feed_connections')
    .select('id, company_id, connection_handle')
    .eq('status', 'disconnected')
    .not('connection_handle', 'is', null)
    .lte('next_run_at', new Date().toISOString())
    .order('next_run_at', { ascending: true })
    .limit(OWED_END_BATCH)
  if (error) throw new Error(`payment feed owed ends read failed: ${error.message}`)
  let ended = 0
  let failed = 0
  for (const row of (data ?? []) as Array<{ id: string; company_id: string; connection_handle: string }>) {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break
    try {
      await disconnectAtConnect(row.company_id, row.connection_handle, connectDeps)
    } catch (err) {
      const known = err instanceof PaymentFeedsConnectError ? err : null
      const code = known?.code ?? 'unknown'
      if (known && (INSTALLATION_CODES.has(known.code) || known.code.startsWith('HTTP_') || known.code === PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR)) {
        failed += 1
        log.warn('payment feed owed ends stopped: Connect refuses this installation or did not answer itself', { connectionId: row.id, code })
        break
      }
      if (!known || known.retryable) {
        failed += 1
        log.warn('payment feed owed end at Connect failed; retried later', { connectionId: row.id, code })
        const { error: delayError } = await client
          .from('payment_feed_connections')
          .update({ next_run_at: new Date(Date.now() + OWED_END_RETRY_MS).toISOString() })
          .eq('id', row.id)
          .eq('status', 'disconnected')
        if (delayError) log.error('payment feed owed end delay failed', delayError, { connectionId: row.id })
        continue
      }
      // Refused for this handle for good: nothing more can be ended through it.
      if (known.code !== 'CONNECTOR_CONNECTION_NOT_OWNED') {
        log.error('payment feed owed end refused by Connect; the handle is dropped', known, { connectionId: row.id, code })
      }
    }
    const { error: clearError } = await client
      .from('payment_feed_connections')
      .update({ connection_handle: null })
      .eq('id', row.id)
      .eq('status', 'disconnected')
      .eq('connection_handle', row.connection_handle)
    if (clearError) log.error('payment feed handle clear after an owed end failed', clearError, { connectionId: row.id })
    ended += 1
  }
  return { ended, failed }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Change what a person chose for a connection: the cash account and first
 * day per balance, the first day of payouts. A first day cannot be after
 * today. A cash account must be the company's own, in the balance's
 * currency, in use, and free to hold this feed alone
 * (cash-account-choice.ts): not an account a bank connection feeds, not a
 * company card, not another provider's balance, and not an account another
 * balance, of this connection or of another one, already lands on. Only the
 * balances the request gives an account are judged. The account payouts clear
 * must be one they can clear (payouts-account.ts) and one the engine can book
 * on. The next run reads by
 * the new choices.
 */
export async function updatePaymentFeedSettings(
  ctx: OperationContext,
  input: { connection_id: string; settings: PaymentFeedSettingsPatch },
): Promise<OperationOutcome<{ connection_id: string; settings: PaymentFeedSettings }>> {
  const patch = paymentFeedSettingsPatchSchema.safeParse(input.settings)
  if (!patch.success) return { ok: false, code: 'VALIDATION_ERROR', details: { issues: patch.error.issues.slice(0, 5) } }
  const { data: row, error: readError } = await ctx.supabase
    .from('payment_feed_connections')
    .select('id, status, accounts, settings')
    .eq('id', input.connection_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (readError) {
    ctx.log.error('payment feed settings read failed', readError, { connectionId: input.connection_id })
    return { ok: false, code: 'PAYMENT_FEED_SETTINGS_FAILED' }
  }
  const connection = row as Pick<PaymentFeedConnectionRow, 'id' | 'status' | 'accounts' | 'settings'> | null
  if (!connection || connection.status === 'disconnected') {
    return { ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id } }
  }
  const accounts = connectionAccounts(connection.accounts)
  const unknown = unknownAccountRefs(patch.data, accounts)
  if (unknown.length > 0) return { ok: false, code: 'PAYMENT_FEED_ACCOUNT_UNKNOWN', details: { account_refs: unknown } }

  const next = applyPaymentFeedSettingsPatch(resolvePaymentFeedSettings(connection.settings, accounts), patch.data)
  const today = todayIsoStockholm()
  const firstDays = [next.payouts_from, ...next.accounts.map((account) => account.sync_from)]
  if (firstDays.some((day) => day !== null && day > today)) return { ok: false, code: 'PAYMENT_FEED_FIRST_DAY_INVALID' }

  // Judged when the request names it, like the balances' accounts below.
  const payoutsAccount = patch.data.payouts_account
  if (payoutsAccount) {
    if (!isPayoutsAccount(payoutsAccount)) return { ok: false, code: 'PAYMENT_FEED_PAYOUTS_ACCOUNT_KIND', details: { account: payoutsAccount } }
    const isBookable = await loadBookableAccounts(ctx.supabase, ctx.companyId)
    if (!isBookable(payoutsAccount)) return { ok: false, code: 'PAYMENT_FEED_PAYOUTS_ACCOUNT_UNKNOWN', details: { account: payoutsAccount } }
  }

  // Only the balances this request gives an account are judged. A choice
  // stored earlier that has since stopped qualifying is the run's to report
  // (it ends needing a person): it must not refuse a save that changes
  // something else, such as the first day of the payouts.
  const namedRefs = new Set((patch.data.accounts ?? []).filter((entry) => typeof entry.cash_account_id === 'string').map((entry) => entry.ref))
  const chosen = next.accounts.filter((account) => account.cash_account_id !== null && namedRefs.has(account.ref))
  if (chosen.length > 0) {
    // The same account for two balances: among the ones named here, or one named here and one stored.
    const chosenIds = new Set(chosen.map((account) => account.cash_account_id))
    const twice = cashAccountChosenTwice(next.accounts.filter((account) => chosenIds.has(account.cash_account_id)))
    if (twice) return { ok: false, code: 'PAYMENT_FEED_CASH_ACCOUNT_TWICE', details: { cash_account_id: twice } }

    // The member's own read, filtered to the company: another company's cash account is simply not there.
    const { data: cashRows, error: cashError } = await ctx.supabase
      .from('cash_accounts')
      .select('id, currency, bank_connection_id, enabled, kind, payment_provider')
      .eq('company_id', ctx.companyId)
      .in('id', chosen.map((account) => account.cash_account_id as string))
    if (cashError) {
      ctx.log.error('payment feed cash accounts read failed', cashError, { connectionId: input.connection_id })
      return { ok: false, code: 'PAYMENT_FEED_SETTINGS_FAILED' }
    }
    const cashById = new Map(((cashRows ?? []) as FeedCashAccount[]).map((cash) => [cash.id, cash]))
    for (const account of chosen) {
      const cash = cashById.get(account.cash_account_id as string)
      if (!cash) return { ok: false, code: 'PAYMENT_FEED_CASH_ACCOUNT_UNKNOWN', details: { account_ref: account.ref } }
      const balanceCurrency = accounts.find((a) => a.ref === account.ref)?.currency ?? ''
      const refusal = feedCashAccountRefusal(cash, balanceCurrency)
      if (refusal === 'PAYMENT_FEED_CASH_ACCOUNT_CURRENCY') {
        return {
          ok: false,
          code: refusal,
          details: { account_ref: account.ref, currency: balanceCurrency, cash_account_currency: cash.currency.toUpperCase() },
        }
      }
      if (refusal) return { ok: false, code: refusal, details: { account_ref: account.ref } }
    }

    // The company's other live connections: an account one of their balances lands on is taken.
    const { data: otherRows, error: otherError } = await ctx.supabase
      .from('payment_feed_connections')
      .select('id, accounts, settings')
      .eq('company_id', ctx.companyId)
      .neq('status', 'disconnected')
      .neq('id', input.connection_id)
    if (otherError) {
      ctx.log.error('payment feed connections read for the settings failed', otherError, { connectionId: input.connection_id })
      return { ok: false, code: 'PAYMENT_FEED_SETTINGS_FAILED' }
    }
    const takenElsewhere = cashAccountsOfOtherBalances(
      ((otherRows ?? []) as Array<Pick<PaymentFeedConnectionRow, 'id' | 'accounts' | 'settings'>>).map((other) =>
        resolvePaymentFeedSettings(other.settings, connectionAccounts(other.accounts)),
      ),
    )
    const taken = chosen.find((account) => takenElsewhere.has(account.cash_account_id as string))
    if (taken) return { ok: false, code: 'PAYMENT_FEED_CASH_ACCOUNT_IN_USE', details: { account_ref: taken.ref } }
  }

  const { error } = await admin()
    .from('payment_feed_connections')
    // Due at once: a balance that just got its cash account is read at the next run.
    .update({ settings: next, next_run_at: new Date().toISOString() })
    .eq('id', input.connection_id)
    .eq('company_id', ctx.companyId)
  if (error) {
    ctx.log.error('payment feed settings update failed', error, { connectionId: input.connection_id })
    return { ok: false, code: 'PAYMENT_FEED_SETTINGS_FAILED' }
  }
  return { ok: true, data: { connection_id: input.connection_id, settings: next } }
}

// ---------------------------------------------------------------------------
// Fetch now
// ---------------------------------------------------------------------------

/** "Hämta nu": read the company's active connections now, or one of them, instead of waiting for the next run. */
export async function fetchPaymentFeedsNow(
  ctx: OperationContext,
  input: { connection_id?: string },
  options: { deadlineMs?: number } = {},
): Promise<OperationOutcome<{ results: PaymentFeedSyncResult[] }>> {
  if (await isSandboxCompany(ctx.supabase, ctx.companyId)) return { ok: false, code: 'PAYMENT_FEED_SANDBOX_BLOCKED' }
  let query = ctx.supabase.from('payment_feed_connections').select('id').eq('company_id', ctx.companyId).eq('status', 'active')
  if (input.connection_id) query = query.eq('id', input.connection_id)
  const { data, error } = await query
  if (error) {
    ctx.log.error('payment feed connections read for a fetch failed', error)
    return { ok: false, code: 'PAYMENT_FEED_READ_FAILED' }
  }
  const ids = ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
  if (ids.length === 0) return { ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id ?? null } }

  const client = admin()
  const results: PaymentFeedSyncResult[] = []
  for (const id of ids) {
    results.push(await syncPaymentFeedConnection(client, id, { log: ctx.log, connect: connectDeps, deadlineMs: options.deadlineMs }))
  }
  return { ok: true, data: { results } }
}
