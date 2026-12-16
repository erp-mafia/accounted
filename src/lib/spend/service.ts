import { createHash, randomBytes } from 'node:crypto'
import type { SpendProvider } from '@accounted/connect-contract'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { companyOrgNumber } from '@/lib/company/org-number'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import type { Logger } from '@/lib/logger'
import { loadBookableAccounts } from '@/lib/bookkeeping/bookable-accounts'
import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import {
  SPEND_CONNECT_PROTOCOL_ERROR,
  SPEND_CONNECT_UNCONFIGURED,
  SpendConnectError,
  authorizeSpend,
  completeSpendConnect as completeAtConnect,
  connectSpendWithKey as connectKeyAtConnect,
  disconnectSpendConnection as disconnectAtConnect,
  isSpendConnectConfigured,
  listSpendProviders,
  type SpendConnectDeps,
} from './connect-client'
import { linkedEntryCancelled } from './claims'
import {
  buildSpendItemEntry,
  evaluateSpendExpense,
  spendItemDescription,
  spendRepresentationJson,
  type SpendReason,
  type SpendReasonCode,
  type SpendRepresentationJson,
} from './evaluate'
import { readSpendItemLinkState, type SpendItemLinkState } from './link-entry'
import { sameDayRepresentation } from './representation-occasion'
import { loadSpendCompanyContext } from './master-data'
import {
  applySpendSettingsPatch,
  resolveSpendSettings,
  spendSettingsPatchSchema,
  type SpendSettings,
  type SpendSettingsPatch,
} from './settings'
import { evaluationContextFor, reevaluateSpendItems, syncSpendConnection, type SpendSyncResult } from './sync'
import {
  SPEND_CONNECTION_COLUMNS,
  SPEND_ITEM_SUMMARY_COLUMNS,
  normalizeItemSummary,
  type SpendConnectionRow,
  type SpendConnectionServerRow,
  type SpendExpenseModel,
  type SpendItemRow,
  type SpendItemSummaryRow,
} from './types'

/**
 * The spend capability as service functions, shared by the dashboard's
 * session routes and the operations (v1 REST, MCP, staged approvals), so the
 * doors cannot drift apart. Members read the tables; every write here goes
 * through the service role after the caller's door authorised the user.
 */

/** Test seam for the Connect transport. */
let connectDeps: SpendConnectDeps = {}
export function setSpendConnectDepsForTesting(deps: SpendConnectDeps): void {
  connectDeps = deps
}
export function spendConnectDeps(): SpendConnectDeps {
  return connectDeps
}

function admin() {
  return createServiceClientNoCookies()
}

/** How long a person has on the provider's consent page. */
const CONNECT_WINDOW_MS = 15 * 60 * 1000

export interface SpendConnectionView extends SpendConnectionRow {
  /** The stored settings merged over the defaults. */
  resolved_settings: SpendSettings
}

function view(row: SpendConnectionRow): SpendConnectionView {
  // Never hand on what only the server presents, whatever the select returned.
  const {
    connection_handle: _handle,
    pending_state_sha256: _state,
    pending_expires_at: _expires,
    pending_return_origin: _origin,
    ...visible
  } = row as SpendConnectionServerRow
  return { ...visible, resolved_settings: resolveSpendSettings(row.settings) }
}

function connectFailure(err: unknown): { ok: false; code: string; details?: Record<string, unknown> } {
  if (err instanceof SpendConnectError) {
    if (err.code === 'SPEND_CONNECT_UNCONFIGURED') return { ok: false, code: 'SPEND_CONNECT_UNCONFIGURED' }
    if (err.code === 'CONNECTOR_SPEND_COMPANY_MISMATCH') return { ok: false, code: 'SPEND_COMPANY_MISMATCH' }
    return { ok: false, code: 'SPEND_CONNECT_FAILED', details: { connect_code: err.code, retryable: err.retryable } }
  }
  throw err
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export async function listSpendConnections(
  ctx: OperationContext,
  input: { include_ended?: boolean } = {},
): Promise<OperationOutcome<{ connections: SpendConnectionView[]; available: boolean }>> {
  let query = ctx.supabase
    .from('spend_connections')
    .select(SPEND_CONNECTION_COLUMNS)
    .eq('company_id', ctx.companyId)
    .neq('status', 'connecting')
    .order('created_at', { ascending: false })
  if (!input.include_ended) query = query.neq('status', 'disconnected')
  const { data, error } = await query
  if (error) {
    ctx.log.error('spend connections read failed', error)
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  return {
    ok: true,
    data: {
      connections: ((data ?? []) as unknown as SpendConnectionRow[]).map(view),
      available: isSpendConnectConfigured(connectDeps),
    },
  }
}

/**
 * Whether Connect said it has no spend family for this installation. A
 * Connect without the family (an older or self-hosted deploy) answers the
 * path with the site's own not-found page, a 404 without Connect's envelope
 * (HTTP_404). A Connect that has the family refuses a connector key without
 * the spend scope with a 403 (CONNECTOR_SCOPE_MISSING): the family is not
 * switched on for this installation. Connect states its other refusals in an
 * envelope, so a 404 that carries one, the scope code on any other status,
 * and every other failure are failures.
 */
function isNoSpendFamily(err: unknown): boolean {
  if (!(err instanceof SpendConnectError)) return false
  if (err.code === 'HTTP_404') return true
  return err.code === 'CONNECTOR_SCOPE_MISSING' && err.status === 403
}

/** The providers Connect offers this company; none, without a failure, when it has no spend family. */
async function offeredSpendProviders(companyId: string): Promise<SpendProvider[]> {
  try {
    return (await listSpendProviders(companyId, connectDeps)).providers
  } catch (err) {
    if (isNoSpendFamily(err)) return []
    throw err
  }
}

export async function listAvailableSpendProviders(ctx: OperationContext): Promise<OperationOutcome<{ providers: SpendProvider[] }>> {
  try {
    return { ok: true, data: { providers: await offeredSpendProviders(ctx.companyId) } }
  } catch (err) {
    return connectFailure(err)
  }
}

async function liveConnection(ctx: OperationContext, provider: string): Promise<{ id: string; status: string } | null> {
  const { data, error } = await admin()
    .from('spend_connections')
    .select('id, status')
    .eq('company_id', ctx.companyId)
    .eq('provider', provider)
    .neq('status', 'disconnected')
    .maybeSingle()
  // A failed read is not "no connection": starting one at the provider that
  // cannot be stored here would leave it connected there.
  if (error) throw new Error(`spend connection lookup failed: ${error.message}`)
  return (data as { id: string; status: string } | null) ?? null
}

export interface StartSpendConnectInput {
  provider: string
  /** The origin the person started on (the app or a brand domain), already validated by the route. */
  return_origin?: string | null
}

/**
 * Begin connecting through the provider's consent page: a pending row holds
 * the hash of a fresh state, and Connect answers with the consent URL. The
 * browser comes back to /api/spend/connections/return, which finishes with
 * completeSpendConnectReturn.
 */
export async function startSpendConnect(
  ctx: OperationContext,
  input: StartSpendConnectInput,
): Promise<OperationOutcome<{ connection_id: string; authorize_url: string }>> {
  if (await isSandboxCompany(ctx.supabase, ctx.companyId)) return { ok: false, code: 'SPEND_SANDBOX_BLOCKED' }
  const orgNumber = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!orgNumber) return { ok: false, code: 'SPEND_ORG_NUMBER_MISSING' }

  let provider: SpendProvider | undefined
  try {
    provider = (await offeredSpendProviders(ctx.companyId)).find((p) => p.ref === input.provider)
  } catch (err) {
    return connectFailure(err)
  }
  if (!provider) return { ok: false, code: 'SPEND_PROVIDER_UNKNOWN', details: { provider: input.provider } }
  if (!provider.connectModes.includes('oauth')) return { ok: false, code: 'SPEND_MODE_UNSUPPORTED', details: { mode: 'oauth' } }

  const existing = await liveConnection(ctx, provider.ref)
  if (existing && existing.status !== 'connecting') {
    return { ok: false, code: 'SPEND_ALREADY_CONNECTED', details: { connection_id: existing.id } }
  }

  const state = randomBytes(32).toString('base64url')
  const stateSha256 = sha256Hex(state)
  const expiresAt = new Date(Date.now() + CONNECT_WINDOW_MS).toISOString()
  const returnOrigin = input.return_origin ?? null
  const client = admin()
  // A started but unfinished attempt is replaced: only the newest state may
  // finish. Both payloads are written out so the schema guard checks them.
  const write = existing
    ? client
        .from('spend_connections')
        .update({
          provider_name: provider.displayName,
          mode: 'oauth',
          pending_state_sha256: stateSha256,
          pending_expires_at: expiresAt,
          pending_return_origin: returnOrigin,
          created_by: ctx.userId,
        })
        .eq('id', existing.id)
        .eq('status', 'connecting')
        .select('id')
        .single()
    : client
        .from('spend_connections')
        .insert({
          company_id: ctx.companyId,
          provider: provider.ref,
          provider_name: provider.displayName,
          mode: 'oauth',
          status: 'connecting',
          pending_state_sha256: stateSha256,
          pending_expires_at: expiresAt,
          pending_return_origin: returnOrigin,
          created_by: ctx.userId,
        })
        .select('id')
        .single()
  const { data, error } = await write
  if (error || !data) {
    ctx.log.error('spend pending connection write failed', error ?? new Error('no row'), { provider: provider.ref })
    return { ok: false, code: error?.code === '23505' ? 'SPEND_ALREADY_CONNECTED' : 'SPEND_CONNECT_FAILED' }
  }
  const connectionId = (data as { id: string }).id

  try {
    const answer = await authorizeSpend(
      ctx.companyId,
      { provider: provider.ref, orgNumber, returnUrl: `${getCanonicalAppOrigin()}/api/spend/connections/return`, state },
      connectDeps,
    )
    return { ok: true, data: { connection_id: connectionId, authorize_url: answer.authorizeUrl } }
  } catch (err) {
    // Only while the row still holds this attempt's state: a newer attempt
    // that replaced it in the meantime keeps its row.
    await client
      .from('spend_connections')
      .delete()
      .eq('id', connectionId)
      .eq('status', 'connecting')
      .eq('pending_state_sha256', stateSha256)
    return connectFailure(err)
  }
}

/**
 * The pending row a returning browser's state belongs to, read with the
 * service role. Throws on a failed read: an attempt that cannot be read is
 * not an expired one.
 */
export async function findPendingSpendConnection(state: string): Promise<SpendConnectionServerRow | null> {
  const { data, error } = await admin()
    .from('spend_connections')
    .select('id, company_id, provider, provider_name, status, created_by, pending_state_sha256, pending_expires_at, pending_return_origin')
    .eq('pending_state_sha256', sha256Hex(state))
    .eq('status', 'connecting')
    .maybeSingle()
  if (error) throw new Error(`spend pending connection read failed: ${error.message}`)
  return (data as unknown as SpendConnectionServerRow | null) ?? null
}

export type CompleteSpendConnectOutcome =
  | { ok: true; connectionId: string; companyId: string }
  | { ok: false; code: 'SPEND_CONNECT_EXPIRED' | 'SPEND_COMPANY_MISMATCH' | 'SPEND_ALREADY_CONNECTED' | 'SPEND_CONNECT_FAILED' | 'SPEND_CONNECT_UNCONFIGURED' }

/**
 * Finish a consent round trip: Connect redeems the state and result for the
 * connection handle, and the pending row becomes the live connection. The
 * caller (the return route) has bound the browser to the person who started.
 */
export async function completeSpendConnectReturn(
  pending: SpendConnectionServerRow,
  input: { state: string; result: string },
  log: Logger,
): Promise<CompleteSpendConnectOutcome> {
  if (!pending.pending_expires_at || new Date(pending.pending_expires_at).getTime() < Date.now()) {
    return { ok: false, code: 'SPEND_CONNECT_EXPIRED' }
  }
  const client = admin()
  let connection
  try {
    connection = await completeAtConnect(pending.company_id, input, connectDeps)
  } catch (err) {
    if (err instanceof SpendConnectError) {
      log.warn('spend connect completion refused', { connectionId: pending.id, code: err.code })
      if (err.code === 'CONNECTOR_SPEND_COMPANY_MISMATCH') return { ok: false, code: 'SPEND_COMPANY_MISMATCH' }
      if (err.code === 'SPEND_CONNECT_UNCONFIGURED') return { ok: false, code: 'SPEND_CONNECT_UNCONFIGURED' }
      if (err.code === 'CONNECTOR_SPEND_ALREADY_CONNECTED') return { ok: false, code: 'SPEND_ALREADY_CONNECTED' }
      return { ok: false, code: 'SPEND_CONNECT_FAILED' }
    }
    throw err
  }

  // Connect refuses a provider company whose Swedish number is another
  // entity's; the same check here keeps a misbehaving service from mixing
  // two companies' spend in one ledger.
  // Compared as keys, so a 12-digit or hyphenated form of the same number is
  // the same company; a number that is not Swedish-shaped is not compared.
  const ours = orgNumberKey(await companyOrgNumber(client, pending.company_id))
  const theirs = orgNumberKey(connection.providerOrgNumber)
  if (ours && theirs && ours !== theirs) {
    try {
      await disconnectAtConnect(pending.company_id, connection.connectionHandle, connectDeps)
    } catch {
      // the pending row is ended either way
    }
    // Only while the row still holds this attempt's state: a newer attempt
    // that replaced it while Connect answered keeps its row.
    await client
      .from('spend_connections')
      .delete()
      .eq('id', pending.id)
      .eq('status', 'connecting')
      .eq('pending_state_sha256', sha256Hex(input.state))
    return { ok: false, code: 'SPEND_COMPANY_MISMATCH' }
  }

  const { data, error } = await client
    .from('spend_connections')
    .update({
      status: 'active',
      provider_name: connection.provider.displayName,
      mode: connection.mode,
      connection_handle: connection.connectionHandle,
      provider_company_ref: connection.providerCompanyRef,
      provider_company_name: connection.providerCompanyName,
      provider_org_number: connection.providerOrgNumber,
      pending_state_sha256: null,
      pending_expires_at: null,
      pending_return_origin: null,
      health: 'ok',
      health_code: null,
      next_run_at: new Date().toISOString(),
    })
    .eq('id', pending.id)
    .eq('status', 'connecting')
    .eq('pending_state_sha256', sha256Hex(input.state))
    // Never past the window: a migration reset stops counting the row as live
    // shortly after it (20261127161600), so a late activation could land in
    // an archived company.
    .gt('pending_expires_at', new Date().toISOString())
    .select('id, company_id')
  if (error || !data || data.length === 0) {
    log.error('spend connection activation failed', error ?? new Error('state already used or window closed'), { connectionId: pending.id })
    await releaseUnstoredHandle(client, pending, connection.connectionHandle, log)
    const expired = new Date(pending.pending_expires_at ?? 0).getTime() <= Date.now()
    return { ok: false, code: expired ? 'SPEND_CONNECT_EXPIRED' : 'SPEND_CONNECT_FAILED' }
  }
  return { ok: true, connectionId: pending.id, companyId: pending.company_id }
}

/**
 * After a consent return that could not be stored here, end the grant at
 * Connect, so the provider is not left connected to nothing. Not when the
 * row already holds that very handle: a repeated return of an attempt that
 * finished is the live connection. A row that cannot be read is left alone
 * rather than risk ending a live connection.
 */
async function releaseUnstoredHandle(
  client: ReturnType<typeof admin>,
  pending: SpendConnectionServerRow,
  handle: string,
  log: Logger,
): Promise<void> {
  const { data, error } = await client.from('spend_connections').select('connection_handle').eq('id', pending.id).maybeSingle()
  if (error) {
    log.error('spend connection read after a failed activation failed; the grant at Connect is left', error, { connectionId: pending.id })
    return
  }
  if ((data as { connection_handle: string | null } | null)?.connection_handle === handle) return
  try {
    await disconnectAtConnect(pending.company_id, handle, connectDeps)
  } catch (err) {
    log.warn('spend grant release at Connect failed after a failed activation', {
      connectionId: pending.id,
      code: err instanceof SpendConnectError ? err.code : 'unknown',
    })
  }
}

/**
 * Connect with an API key the provider issued to the company (a provider
 * that offers keys, or a pilot before a partner client exists). The key goes
 * to Connect, which keeps it; nothing here stores it.
 */
export async function connectSpendWithApiKey(
  ctx: OperationContext,
  input: { provider: string; api_key: string },
): Promise<OperationOutcome<{ connection: SpendConnectionView }>> {
  if (await isSandboxCompany(ctx.supabase, ctx.companyId)) return { ok: false, code: 'SPEND_SANDBOX_BLOCKED' }
  const orgNumber = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!orgNumber) return { ok: false, code: 'SPEND_ORG_NUMBER_MISSING' }
  const existing = await liveConnection(ctx, input.provider)
  if (existing && existing.status !== 'connecting') {
    return { ok: false, code: 'SPEND_ALREADY_CONNECTED', details: { connection_id: existing.id } }
  }

  let connection
  try {
    connection = await connectKeyAtConnect(ctx.companyId, { provider: input.provider, orgNumber, apiKey: input.api_key }, connectDeps)
  } catch (err) {
    return connectFailure(err)
  }
  // The same check as the consent path (completeSpendConnectReturn): Connect
  // refuses another entity's provider company, and this keeps a misbehaving
  // service from mixing two companies' spend in one ledger.
  const ours = orgNumberKey(orgNumber)
  const theirs = orgNumberKey(connection.providerOrgNumber)
  if (ours && theirs && ours !== theirs) {
    try {
      await disconnectAtConnect(ctx.companyId, connection.connectionHandle, connectDeps)
    } catch {
      // nothing was stored here, so nothing is left to end
    }
    return { ok: false, code: 'SPEND_COMPANY_MISMATCH' }
  }
  const client = admin()
  if (existing) await client.from('spend_connections').delete().eq('id', existing.id).eq('status', 'connecting')
  const { data, error } = await client
    .from('spend_connections')
    .insert({
      company_id: ctx.companyId,
      provider: connection.provider.ref,
      provider_name: connection.provider.displayName,
      mode: connection.mode,
      connection_handle: connection.connectionHandle,
      provider_company_ref: connection.providerCompanyRef,
      provider_company_name: connection.providerCompanyName,
      provider_org_number: connection.providerOrgNumber,
      status: 'active',
      created_by: ctx.userId,
    })
    .select(SPEND_CONNECTION_COLUMNS)
    .single()
  if (error || !data) {
    ctx.log.error('spend connection insert failed', error ?? new Error('no row'), { provider: input.provider })
    try {
      await disconnectAtConnect(ctx.companyId, connection.connectionHandle, connectDeps)
    } catch {
      // the retry rotates the handle anyway
    }
    return { ok: false, code: error?.code === '23505' ? 'SPEND_ALREADY_CONNECTED' : 'SPEND_CONNECT_FAILED' }
  }
  return { ok: true, created: true, data: { connection: view(data as unknown as SpendConnectionRow) } }
}

/** The handle Connect gave, read with the service role: members never read it. */
async function connectionHandle(companyId: string, connectionId: string): Promise<string | null> {
  const { data, error } = await admin()
    .from('spend_connections')
    .select('connection_handle')
    .eq('id', connectionId)
    .eq('company_id', companyId)
    .maybeSingle()
  // A failed read is not "no handle": disconnecting would skip the revocation at the provider.
  if (error) throw new Error(`spend connection handle read failed: ${error.message}`)
  return (data as unknown as { connection_handle: string | null } | null)?.connection_handle ?? null
}

export async function disconnectSpendConnection(
  ctx: OperationContext,
  input: { connection_id: string },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ connection_id: string; status: 'disconnected' }>> {
  const first = await disconnectOnce(ctx, input, options)
  if (first !== 'handle_changed') return first
  // A consent return stored a handle after this disconnect read the row:
  // read it again and end that grant too, never drop it unrevoked.
  const second = await disconnectOnce(ctx, input, options)
  if (second !== 'handle_changed') return second
  ctx.log.error('spend disconnect kept losing to a concurrent write', new Error('handle changed while disconnecting'), { connectionId: input.connection_id })
  return { ok: false, code: 'SPEND_DISCONNECT_FAILED' }
}

async function disconnectOnce(
  ctx: OperationContext,
  input: { connection_id: string },
  options: { dryRun?: boolean },
): Promise<OperationOutcome<{ connection_id: string; status: 'disconnected' }> | 'handle_changed'> {
  // Read through the caller's client: membership is proven by RLS, or by the
  // door for service-role callers.
  const { data: row, error: readError } = await ctx.supabase
    .from('spend_connections')
    .select('id, status, provider_name, provider_company_name')
    .eq('id', input.connection_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // A failed read is not a missing connection: nothing was ended.
  if (readError) {
    ctx.log.error('spend connection read for a disconnect failed', readError, { connectionId: input.connection_id })
    return { ok: false, code: 'SPEND_DISCONNECT_FAILED' }
  }
  const connection = row as Pick<SpendConnectionRow, 'id' | 'status' | 'provider_name' | 'provider_company_name'> | null
  if (!connection) return { ok: false, code: 'SPEND_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id } }
  if (connection.status === 'disconnected' && options.dryRun) {
    return { ok: true, dryRun: true, preview: { connection_id: connection.id, already_disconnected: true } }
  }
  if (options.dryRun) {
    return { ok: true, dryRun: true, preview: { connection_id: connection.id, provider_name: connection.provider_name, provider_company_name: connection.provider_company_name } }
  }

  // The handle is cleared only once Connect confirms the end, so a
  // disconnect that could not reach Connect revokes again when repeated.
  const warnings: OperationWarning[] = []
  const handle = await connectionHandle(ctx.companyId, connection.id)
  let revoked = true
  if (handle) {
    try {
      await disconnectAtConnect(ctx.companyId, handle, connectDeps)
    } catch (err) {
      // The local end stands either way: this ledger stops receiving.
      revoked = false
      ctx.log.warn('spend disconnect at Connect failed; ending locally', {
        connectionId: connection.id,
        code: err instanceof SpendConnectError ? err.code : 'unknown',
      })
      warnings.push({
        code: 'SPEND_DISCONNECT_REMOTE_FAILED',
        message_sv: 'Kopplingen är avslutad här, men Accounted Connect kunde inte nås. Inga fler utgifter tas emot, och avslutet hos plattformen görs om automatiskt.',
        message_en: 'The connection is ended here, but Accounted Connect could not be reached. No more expenses are received, and the end at the platform is retried automatically.',
      })
    }
  }
  if (connection.status === 'disconnected') {
    // Ended before: only the revocation at Connect was still owed.
    if (handle && revoked) {
      const { error: clearError } = await admin()
        .from('spend_connections')
        .update({ connection_handle: null })
        .eq('id', connection.id)
        .eq('company_id', ctx.companyId)
        .eq('status', 'disconnected')
      if (clearError) ctx.log.error('spend handle clear after a repeated disconnect failed', clearError, { connectionId: connection.id })
    }
    return { ok: true, data: { connection_id: connection.id, status: 'disconnected' }, ...(warnings.length ? { warnings } : {}) }
  }
  const end = admin()
    .from('spend_connections')
    .update({
      status: 'disconnected',
      connection_handle: revoked ? null : handle,
      pending_state_sha256: null,
      pending_expires_at: null,
      pending_return_origin: null,
      ended_at: new Date().toISOString(),
      ended_by: ctx.userId,
      lease_until: new Date(0).toISOString(),
      // An end still owed at Connect is due for the cron's retry at once.
      next_run_at: new Date().toISOString(),
    })
    .eq('id', connection.id)
    .eq('company_id', ctx.companyId)
  // Only over the handle this disconnect saw: one a consent return stored
  // since is ended too before the row says disconnected.
  const { data: ended, error } = await (handle ? end.eq('connection_handle', handle) : end.is('connection_handle', null)).select('id')
  if (error) {
    ctx.log.error('spend disconnect failed', error, { connectionId: connection.id })
    return { ok: false, code: 'SPEND_DISCONNECT_FAILED' }
  }
  if (!ended || ended.length === 0) return 'handle_changed'
  return { ok: true, data: { connection_id: connection.id, status: 'disconnected' }, ...(warnings.length ? { warnings } : {}) }
}

/** How many owed revocations one cron run retries. */
const REVOCATION_RETRY_BATCH = 20

/** How long an owed revocation that failed for now waits before its next try; the others are tried meanwhile. */
const REVOCATION_RETRY_MS = 30 * 60 * 1000

/** Answers about the installation itself (no key, a key without the scope): no handle can be ended until a person acts. */
const INSTALLATION_CODES = new Set([SPEND_CONNECT_UNCONFIGURED, 'CONNECTOR_SCOPE_MISSING', 'CONNECTOR_KEY_INVALID', 'CONNECTOR_KEY_MISSING', 'CONNECTOR_KEY_SUSPENDED'])

/**
 * An answer Connect itself did not give: an error status without Connect's
 * envelope (a proxy's 401 or 404, a gateway page) or a body in the wrong
 * shape. It says nothing about the handle, so it is treated like a refusal
 * of the installation.
 */
function notConnectsAnswer(err: SpendConnectError): boolean {
  return err.code.startsWith('HTTP_') || err.code === SPEND_CONNECT_PROTOCOL_ERROR
}

/**
 * Ended connections whose end at Connect is still owed (Connect could not be
 * reached when a person disconnected): end them there now and clear the
 * handle. Run by the spend cron, each row only before `deadlineMs`, the
 * longest waiting first. A transient failure stays owed and waits
 * REVOCATION_RETRY_MS (next_run_at), so rows that keep failing never hold
 * the others back; a refusal Connect states about that one handle (Connect
 * or the provider no longer holds it, or will never end it) clears it; one
 * about the installation, or an answer that is not Connect's, stops the run
 * and keeps every handle.
 */
export async function retryOwedSpendRevocations(log: Logger, options: { deadlineMs?: number } = {}): Promise<{ revoked: number; failed: number }> {
  const client = admin()
  const { data, error } = await client
    .from('spend_connections')
    .select('id, company_id, connection_handle')
    .eq('status', 'disconnected')
    .not('connection_handle', 'is', null)
    .lte('next_run_at', new Date().toISOString())
    .order('next_run_at', { ascending: true })
    .limit(REVOCATION_RETRY_BATCH)
  if (error) throw new Error(`spend owed revocations read failed: ${error.message}`)
  let revoked = 0
  let failed = 0
  for (const row of (data ?? []) as Array<{ id: string; company_id: string; connection_handle: string }>) {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break
    try {
      await disconnectAtConnect(row.company_id, row.connection_handle, connectDeps)
    } catch (err) {
      const code = err instanceof SpendConnectError ? err.code : 'unknown'
      if (err instanceof SpendConnectError && (INSTALLATION_CODES.has(err.code) || notConnectsAnswer(err))) {
        failed += 1
        log.warn('spend owed revocations stopped: Connect refuses this installation or did not answer itself', { connectionId: row.id, code })
        break
      }
      if (!(err instanceof SpendConnectError) || err.retryable) {
        failed += 1
        log.warn('spend owed revocation at Connect failed; retried later', { connectionId: row.id, code })
        const { error: delayError } = await client
          .from('spend_connections')
          .update({ next_run_at: new Date(Date.now() + REVOCATION_RETRY_MS).toISOString() })
          .eq('id', row.id)
          .eq('status', 'disconnected')
        if (delayError) log.error('spend owed revocation delay failed', delayError, { connectionId: row.id })
        continue
      }
      // Refused for this handle for good: nothing more can be ended through it.
      if (err.code !== 'CONNECTOR_CONNECTION_NOT_OWNED') {
        log.error('spend owed revocation refused by Connect; the handle is dropped', err, { connectionId: row.id, code })
      }
    }
    const { error: clearError } = await client
      .from('spend_connections')
      .update({ connection_handle: null })
      .eq('id', row.id)
      .eq('status', 'disconnected')
      .eq('connection_handle', row.connection_handle)
    if (clearError) log.error('spend handle clear after a revocation failed', clearError, { connectionId: row.id })
    revoked += 1
  }
  return { revoked, failed }
}

/** A save that lost a race with another write to the row reads it again and re-applies its change, at most this often. */
const SETTINGS_WRITE_ATTEMPTS = 3

export async function updateSpendSettings(
  ctx: OperationContext,
  input: { connection_id: string; settings: SpendSettingsPatch },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ connection_id: string; settings: SpendSettings; reevaluated_items: number }>> {
  const patch = spendSettingsPatchSchema.safeParse(input.settings)
  if (!patch.success) return { ok: false, code: 'VALIDATION_ERROR', details: { issues: patch.error.issues.slice(0, 5) } }
  type SettingsRow = Pick<SpendConnectionRow, 'id' | 'company_id' | 'provider_name' | 'settings' | 'status' | 'updated_at'>
  // 'failed' is a read that did not answer: never reported as a missing connection.
  const read = async (): Promise<SettingsRow | null | 'failed'> => {
    const { data, error } = await ctx.supabase
      .from('spend_connections')
      .select('id, company_id, provider_name, settings, status, updated_at')
      .eq('id', input.connection_id)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (error) {
      ctx.log.error('spend settings read failed', error, { connectionId: input.connection_id })
      return 'failed'
    }
    return (data as SettingsRow | null) ?? null
  }
  let connection = await read()
  if (connection === 'failed') return { ok: false, code: 'SPEND_SETTINGS_FAILED' }
  if (!connection) return { ok: false, code: 'SPEND_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id } }

  // The chart is the member's to read; only the write needs the server.
  const isBookable = await loadBookableAccounts(ctx.supabase, ctx.companyId)
  let client: ReturnType<typeof admin> | null = null
  let next: SpendSettings
  for (let attempt = 1; ; attempt += 1) {
    next = applySpendSettingsPatch(resolveSpendSettings(connection.settings), patch.data)
    const unknown = [next.wallet_account, next.out_of_pocket_account].filter((a): a is string => typeof a === 'string' && !isBookable(a))
    if (unknown.length > 0) return { ok: false, code: 'SPEND_SETTINGS_ACCOUNT_UNKNOWN', details: { accounts: unknown } }
    if (options.dryRun) return { ok: true, dryRun: true, preview: { connection_id: input.connection_id, settings: next } }

    // Only over the row as it was read: a save or a sync run that wrote it in
    // between makes this one read again and apply its own change on top, so
    // two people saving different accounts both keep their edit.
    client ??= admin()
    const { data: written, error } = await client
      .from('spend_connections')
      .update({ settings: next })
      .eq('id', input.connection_id)
      .eq('company_id', ctx.companyId)
      .eq('updated_at', connection.updated_at)
      .select('id')
    if (error) {
      ctx.log.error('spend settings update failed', error, { connectionId: input.connection_id })
      return { ok: false, code: 'SPEND_SETTINGS_FAILED' }
    }
    if (written && written.length > 0) break
    if (attempt >= SETTINGS_WRITE_ATTEMPTS) {
      ctx.log.error('spend settings update kept losing to other writes', new Error('settings changed while saving'), { connectionId: input.connection_id })
      return { ok: false, code: 'SPEND_SETTINGS_FAILED' }
    }
    const fresh = await read()
    if (fresh === 'failed') return { ok: false, code: 'SPEND_SETTINGS_FAILED' }
    if (!fresh) return { ok: false, code: 'SPEND_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id } }
    connection = fresh
  }

  let reevaluated: number
  try {
    reevaluated = await reevaluateSpendItems(client ?? admin(), connection, next)
  } catch (err) {
    // The settings stand; saving again re-checks every waiting expense again.
    ctx.log.error('spend re-evaluation after a settings save failed', err as Error, { connectionId: input.connection_id })
    return { ok: false, code: 'SPEND_SETTINGS_REEVALUATION_FAILED' }
  }
  return { ok: true, data: { connection_id: input.connection_id, settings: next, reevaluated_items: reevaluated } }
}

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

export interface ListSpendItemsInput {
  from?: string
  to?: string
  status?: SpendItemSummaryRow['status']
  connection_id?: string
  limit?: number
  offset?: number
}

export async function listSpendItems(
  ctx: OperationContext,
  input: ListSpendItemsInput,
): Promise<OperationOutcome<{ items: SpendItemSummaryRow[]; total: number }>> {
  const limit = Math.min(Math.max(input.limit ?? 60, 1), 200)
  const offset = Math.max(input.offset ?? 0, 0)
  let query = ctx.supabase
    .from('spend_items')
    .select(SPEND_ITEM_SUMMARY_COLUMNS, { count: 'exact' })
    .eq('company_id', ctx.companyId)
    .order('expense_date', { ascending: false })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)
  if (input.from) query = query.gte('expense_date', input.from)
  if (input.to) query = query.lte('expense_date', input.to)
  // Booked is having a verifikat (normalizeItemSummary), whatever the status column says.
  if (input.status === 'booked') query = query.not('journal_entry_id', 'is', null)
  else if (input.status) query = query.eq('status', input.status).is('journal_entry_id', null)
  if (input.connection_id) query = query.eq('connection_id', input.connection_id)
  const { data, error, count } = await query
  if (error) {
    ctx.log.error('spend items read failed', error)
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  return {
    ok: true,
    data: { items: ((data ?? []) as unknown as SpendItemSummaryRow[]).map(normalizeItemSummary), total: count ?? 0 },
  }
}

/** A receipt file as a read returns it: without the provider's download link. */
export type SpendFileReadModel = Omit<SpendExpenseModel['files'][number], 'downloadUrl' | 'downloadExpiresAt'>

/** The stored expense as a read returns it. */
export type SpendExpenseReadModel = Omit<SpendExpenseModel, 'files'> & { files: SpendFileReadModel[] }

/**
 * The expense without the provider's receipt download links. A link is a
 * bearer token for the receipt (the ledger itself fetches it with no
 * credentials, lib/spend/receipts.ts), while this read needs only
 * transactions:read; the receipts reach a reader as documents once stored.
 */
function withoutReceiptLinks(expense: SpendExpenseModel): SpendExpenseReadModel {
  return {
    ...expense,
    files: (expense.files ?? []).map((file) => {
      const { downloadUrl: _url, downloadExpiresAt: _expires, ...rest } = file
      return rest
    }),
  }
}

export interface SpendItemDetail {
  item: Omit<SpendItemRow, 'expense'> & { expense: SpendExpenseReadModel }
  connection: Pick<SpendConnectionRow, 'id' | 'provider' | 'provider_name' | 'status'> & { settings: SpendSettings }
  description: string
  /** The verifikat this expense books as now, or would book as; empty while something needs a person or the kind books nothing. */
  proposal: { lines: ReturnType<typeof buildSpendItemEntry>['lines'] }
  reasons: SpendReason[]
  /**
   * Representation with Swedish VAT whose deduction Kortköp computes: the
   * head count the proposal used (the one asked for, else the attendees the
   * provider sent), whether the meal is confirmed, and the part of the VAT
   * deductible. Null when the expense has none, or the rule cannot compute
   * it (then reasons say why it is held).
   */
  representation: SpendRepresentationJson | null
  /**
   * Whether a verifikat booked by hand may close the expense, and the
   * verifikat it is linked to now (lib/spend/link-entry.ts). Null when it
   * could not be read: the expense still reads, without the link offer.
   */
  link: SpendItemLinkState | null
}

/** What a person gives for representation before it books, and whether the names fit: shown by `representation`, never as a reason it waits. */
const REPRESENTATION_INPUTS: ReadonlySet<SpendReasonCode> = new Set([
  'representation_participants_needed',
  'representation_names_needed',
  'representation_names_too_long',
  'representation_meal_unconfirmed',
  'representation_occasion_unconfirmed',
])

export interface GetSpendItemInput {
  item_id: string
  /** Representation: the head count to propose the verifikat with; the attendees the provider sent when left out. */
  representation_participants?: number
  /** Representation: propose the verifikat as a meal at a representation, as a person confirms before it books. */
  confirm_representation_meal?: boolean
  /** Representation: the names of those who ate beyond the attendees and the card holder. */
  representation_participant_names?: string[]
  /** Representation: propose it as an occasion of its own, apart from the card holder's other representation that day. */
  confirm_separate_occasion?: boolean
}

export async function getSpendItem(ctx: OperationContext, input: GetSpendItemInput): Promise<OperationOutcome<SpendItemDetail>> {
  const { data: item, error: itemError } = await ctx.supabase
    .from('spend_items')
    .select(`${SPEND_ITEM_SUMMARY_COLUMNS}, expense`)
    .eq('id', input.item_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // A failed read is not a missing expense.
  if (itemError) {
    ctx.log.error('spend item read failed', itemError, { itemId: input.item_id })
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  if (!item) return { ok: false, code: 'SPEND_ITEM_NOT_FOUND', details: { item_id: input.item_id } }
  const stored = item as unknown as SpendItemRow
  // A link to a verifikat a failed booking cancelled is no booking: the
  // expense reads as waiting, and booking it again clears the link.
  const staleClaim = stored.journal_entry_id ? await linkedEntryCancelled(ctx.supabase, ctx.companyId, stored.journal_entry_id) : false
  if (staleClaim === 'failed') return { ok: false, code: 'SPEND_READ_FAILED' }
  const row = normalizeItemSummary(staleClaim ? { ...stored, journal_entry_id: null } : stored)
  const { data: connection, error: connectionError } = await ctx.supabase
    .from('spend_connections')
    .select('id, provider, provider_name, status, settings')
    .eq('id', row.connection_id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (connectionError) {
    ctx.log.error('spend item connection read failed', connectionError, { itemId: input.item_id })
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  if (!connection) return { ok: false, code: 'SPEND_ITEM_NOT_FOUND', details: { item_id: input.item_id } }
  const conn = connection as unknown as SpendConnectionRow
  const settings = resolveSpendSettings(conn.settings)

  let reasons = row.reasons
  let lines: ReturnType<typeof buildSpendItemEntry>['lines'] = []
  let representation: SpendRepresentationJson | null = null
  if (!row.journal_entry_id && (row.status === 'ready' || row.status === 'review')) {
    // A read: everything it needs is the member's to read.
    const client = ctx.supabase
    const company = await loadSpendCompanyContext(client, ctx.companyId)
    const evaluation = evaluateSpendExpense(
      row.expense,
      await evaluationContextFor(client, ctx.companyId, row.expense, {
        isBookableAccount: await loadBookableAccounts(client, ctx.companyId),
        company,
        settings,
        providerName: conn.provider_name,
      }),
    )
    reasons = evaluation.reasons
    if (evaluation.status !== 'rejected') {
      // The card holder's other representation that day; unread, the booking reads it again.
      const sameDay = await sameDayRepresentation(ctx.supabase, ctx.companyId, row, ctx.log)
      const plan = buildSpendItemEntry(row.expense, {
        settings,
        vatRegistered: company.vatRegistered,
        chart: await fetchChartVatTreatments(client, ctx.companyId),
        providerName: conn.provider_name,
        // Representation: proposed with the head count asked for, else the
        // attendees the provider sent; the booking takes neither unconfirmed.
        representationParticipants: input.representation_participants ?? row.expense.attendees.length,
        representationMealConfirmed: input.confirm_representation_meal === true,
        ...(input.representation_participant_names ? { representationParticipantNames: input.representation_participant_names } : {}),
        representationSameDay: sameDay === 'failed' ? [] : sameDay,
        representationSeparateOccasion: input.confirm_separate_occasion === true,
      })
      lines = plan.lines
      if (plan.representation) {
        representation = { ...spendRepresentationJson(plan.representation), ...(sameDay === 'failed' ? { same_day: null } : {}) }
      }
      // Why the verifikat is not built here (representation the rule cannot compute), beside why it waits.
      reasons = [
        ...reasons,
        ...plan.problems.filter((problem) => !REPRESENTATION_INPUTS.has(problem.code) && !reasons.some((reason) => reason.code === problem.code)),
      ]
    }
  }
  const link = await readSpendItemLinkState(ctx.supabase, ctx.companyId, row, ctx.log)
  return {
    ok: true,
    data: {
      item: { ...row, expense: withoutReceiptLinks(row.expense) },
      connection: { id: conn.id, provider: conn.provider, provider_name: conn.provider_name, status: conn.status, settings },
      description: spendItemDescription(row.expense, conn.provider_name),
      proposal: { lines },
      reasons,
      representation,
      link,
    },
  }
}

export async function fetchSpendNow(
  ctx: OperationContext,
  input: { connection_id?: string },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ results: SpendSyncResult[] }>> {
  if (await isSandboxCompany(ctx.supabase, ctx.companyId)) return { ok: false, code: 'SPEND_SANDBOX_BLOCKED' }
  let query = ctx.supabase.from('spend_connections').select('id').eq('company_id', ctx.companyId).eq('status', 'active')
  if (input.connection_id) query = query.eq('id', input.connection_id)
  const { data, error } = await query
  // A failed read is not "no active connection".
  if (error) {
    ctx.log.error('spend active connections read failed', error)
    return { ok: false, code: 'SPEND_READ_FAILED' }
  }
  const ids = ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
  if (ids.length === 0) return { ok: false, code: 'SPEND_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id ?? null } }
  if (options.dryRun) return { ok: true, dryRun: true, preview: { connection_ids: ids } }

  const client = admin()
  const results: SpendSyncResult[] = []
  for (const id of ids) results.push(await syncSpendConnection(client, id, { log: ctx.log, connect: connectDeps }))
  return { ok: true, data: { results } }
}
