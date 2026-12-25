/**
 * digital_mailbox_connections: one row per company and provider, holding
 * both directions (migration 20261021140000_digital_mailboxes.sql).
 *
 * Every write here takes the service-role client: the table has no write
 * policy, and the routes that call these gate on the company admin first.
 * Reads that answer a member take their own client (RLS).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { ofLiveCompanies } from '@/lib/company/live-company'
import type { DigitalMailboxProviderId } from './types'

export type ReceiveState = 'off' | 'pending' | 'active' | 'ended'
export type SendState = 'off' | 'active' | 'ended'

/** The whole row: nothing secret is stored in it, so every read selects '*'. */
export interface DigitalMailboxConnection {
  id: string
  company_id: string
  provider: DigitalMailboxProviderId
  receive_state: ReceiveState
  account_ref: string | null
  mailbox_ref: string | null
  receive_since: string | null
  receive_connected_by: string | null
  receive_connected_at: string | null
  receive_ended_at: string | null
  last_synced_at: string | null
  send_state: SendState
  tenant_ref: string | null
  send_activated_by: string | null
  send_activated_at: string | null
  last_error: string | null
  last_error_at: string | null
  provider_meta: Record<string, unknown>
  created_at: string
  updated_at: string
}

/** How far back a newly connected mailbox is read: invoices that came in just before the connection still need booking. */
export const RECEIVE_LOOKBACK_DAYS = 30

export function receiveSinceFrom(now: Date = new Date()): string {
  return new Date(now.getTime() - RECEIVE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

export async function getConnection(
  supabase: SupabaseClient,
  companyId: string,
  provider: DigitalMailboxProviderId,
): Promise<DigitalMailboxConnection | null> {
  const { data, error } = await supabase
    .from('digital_mailbox_connections')
    .select('*')
    .eq('company_id', companyId)
    .eq('provider', provider)
    .maybeSingle()
  if (error) throw new Error(`digital mailbox connection read failed: ${error.message}`)
  return (data as DigitalMailboxConnection | null) ?? null
}

export async function listConnections(supabase: SupabaseClient, companyId: string): Promise<DigitalMailboxConnection[]> {
  const { data, error } = await supabase
    .from('digital_mailbox_connections')
    .select('*')
    .eq('company_id', companyId)
  if (error) throw new Error(`digital mailbox connections read failed: ${error.message}`)
  return (data as DigitalMailboxConnection[] | null) ?? []
}

export type ConnectionPatch = Partial<
  Omit<DigitalMailboxConnection, 'id' | 'company_id' | 'provider' | 'created_at' | 'updated_at'>
>

/** Create the company's row for the provider, or change it: one row per (company, provider). */
export async function upsertConnection(
  service: SupabaseClient,
  companyId: string,
  provider: DigitalMailboxProviderId,
  patch: ConnectionPatch,
): Promise<DigitalMailboxConnection> {
  const { data, error } = await service
    .from('digital_mailbox_connections')
    .upsert({ company_id: companyId, provider, ...patch }, { onConflict: 'company_id,provider' })
    .select('*')
    .single()
  if (error || !data) throw new Error(`digital mailbox connection write failed: ${error?.message ?? 'no row'}`)
  return data as DigitalMailboxConnection
}

export async function updateConnection(
  service: SupabaseClient,
  connection: Pick<DigitalMailboxConnection, 'id' | 'company_id'>,
  patch: ConnectionPatch,
): Promise<void> {
  const { error } = await service
    .from('digital_mailbox_connections')
    .update(patch)
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
  if (error) throw new Error(`digital mailbox connection update failed: ${error.message}`)
}

/**
 * How long a run of a mailbox holds it. A run lives at most as long as the
 * function it runs in (the sync route's maxDuration of 120 s, the cron
 * route's 300 s), however long its scan of the mailbox takes, so the lease
 * outlasts the longest of them by a minute and a run ends before its lease
 * does. Where nothing stops the function (self-hosted), the run itself starts
 * no document past half its lease (receive.ts, readMailbox). A run that dies
 * keeps the mailbox no longer than this.
 */
export const RECEIVE_SYNC_LEASE_MS = 6 * 60 * 1000

/** receive_sync_lease_until of a mailbox no run holds. */
const RECEIVE_SYNC_FREE = '1970-01-01T00:00:00.000Z'

/**
 * Claim the next run of a connection's mailbox: one conditional UPDATE
 * (migration 20261202021500), so of runs that start together exactly one
 * wins. A run files every listed document no arrival records yet and records
 * the arrival after filing, so two runs side by side each filed the same
 * documents (seen 2026-11-30: a Kivra mailbox read three times within seconds
 * of its activation, every document in the Inkorg three times). Answers the
 * lease this run holds, or null while another run holds the mailbox.
 */
export async function claimReceiveSync(
  service: SupabaseClient,
  connection: Pick<DigitalMailboxConnection, 'id' | 'company_id'>,
  now: number = Date.now(),
): Promise<string | null> {
  const until = new Date(now + RECEIVE_SYNC_LEASE_MS).toISOString()
  const { data, error } = await service
    .from('digital_mailbox_connections')
    .update({ receive_sync_lease_until: until })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .lte('receive_sync_lease_until', new Date(now).toISOString())
    .select('id')
  if (error) throw new Error(`digital mailbox run claim failed: ${error.message}`)
  return ((data as Array<{ id: string }> | null) ?? []).length > 0 ? until : null
}

/** Give the mailbox back when a run ends, only while it still holds this run's lease. */
export async function releaseReceiveSync(
  service: SupabaseClient,
  connection: Pick<DigitalMailboxConnection, 'id' | 'company_id'>,
  heldUntil: string,
): Promise<void> {
  const { error } = await service
    .from('digital_mailbox_connections')
    .update({ receive_sync_lease_until: RECEIVE_SYNC_FREE })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .eq('receive_sync_lease_until', heldUntil)
  if (error) throw new Error(`digital mailbox run release failed: ${error.message}`)
}

/**
 * The rows the sync reads: receiving switched on or waiting for the provider's
 * confirmation. Not those of an archived company: its members were told it is
 * gone, and nobody can open the page that ends the connection.
 */
export async function listReceivingConnections(
  service: SupabaseClient,
  provider?: DigitalMailboxProviderId,
): Promise<DigitalMailboxConnection[]> {
  let query = ofLiveCompanies(service.from('digital_mailbox_connections').select('*, companies!inner(archived_at)'))
    .in('receive_state', ['pending', 'active'])
    .order('last_synced_at', { ascending: true, nullsFirst: true })
  if (provider) query = query.eq('provider', provider)
  const { data, error } = await query
  if (error) throw new Error(`digital mailbox connections read failed: ${error.message}`)
  return (data as DigitalMailboxConnection[] | null) ?? []
}

/**
 * The live receiving row for a provider account (Kivra company_key, Billo
 * enrolment): what a webhook files an announced document on. Not an archived
 * company's, as in the sweep's list above: the sweep files the document if
 * the company is taken back.
 */
export async function findReceivingConnection(
  service: SupabaseClient,
  provider: DigitalMailboxProviderId,
  ref: { accountRef?: string | null; mailboxRef?: string | null },
): Promise<DigitalMailboxConnection | null> {
  if (!ref.accountRef && !ref.mailboxRef) return null
  let query = ofLiveCompanies(service.from('digital_mailbox_connections').select('*, companies!inner(archived_at)'))
    .eq('provider', provider)
    .in('receive_state', ['pending', 'active'])
  if (ref.accountRef) query = query.eq('account_ref', ref.accountRef)
  if (ref.mailboxRef) query = query.eq('mailbox_ref', ref.mailboxRef)
  const { data, error } = await query.limit(1).maybeSingle()
  if (error) throw new Error(`digital mailbox connection lookup failed: ${error.message}`)
  return (data as DigitalMailboxConnection | null) ?? null
}

/**
 * End an archived company's row on a provider account that another company now
 * has the right to read. An archived company keeps its row, so that one taken
 * back reads on, but as long as the row is active no other company can read
 * the account (digital_mailbox_connections_one_reader), and nobody can open
 * the page that ends it. A live company's row is left alone.
 */
export async function endArchivedReader(
  service: SupabaseClient,
  provider: DigitalMailboxProviderId,
  accountRef: string,
): Promise<void> {
  const { data, error } = await service
    .from('digital_mailbox_connections')
    .select('id, company_id, companies!inner(archived_at)')
    .eq('provider', provider)
    .eq('account_ref', accountRef)
    .in('receive_state', ['pending', 'active'])
  if (error) throw new Error(`digital mailbox connections read failed: ${error.message}`)
  const readers = (data ?? []) as unknown as Array<{ id: string; company_id: string; companies: { archived_at: string | null } | null }>
  for (const reader of readers) {
    if (!reader.companies?.archived_at) continue
    await updateConnection(service, reader, { receive_state: 'ended', receive_ended_at: new Date().toISOString() })
  }
}

/**
 * provider_meta key for an access request to a sender the company already
 * has at the provider through another service (request_access):
 * { ref, status: 'pending' | 'rejected', requested_at, requested_by }. Kept
 * beside send_state, which stays off until the provider accepts: everything
 * that sends reads send_state 'active' and nothing else.
 */
export const SENDER_REQUEST_KEY = 'sender_request'

export interface SenderRequest {
  ref: string
  status: 'pending' | 'rejected'
  requested_at: string
  requested_by: string | null
}

/** The connection's sender access request, when one was made and the sender is not active. */
export function senderRequestOf(connection: Pick<DigitalMailboxConnection, 'provider_meta' | 'send_state'> | null): SenderRequest | null {
  if (!connection || connection.send_state === 'active') return null
  const value = connection.provider_meta?.[SENDER_REQUEST_KEY]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const request = value as Record<string, unknown>
  if (typeof request.ref !== 'string' || !request.ref) return null
  if (request.status !== 'pending' && request.status !== 'rejected') return null
  return {
    ref: request.ref,
    status: request.status,
    requested_at: typeof request.requested_at === 'string' ? request.requested_at : '',
    requested_by: typeof request.requested_by === 'string' ? request.requested_by : null,
  }
}

/** provider_meta without the sender access request. */
export function withoutSenderRequest(meta: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const { [SENDER_REQUEST_KEY]: _request, ...rest } = meta ?? {}
  return rest
}

/**
 * Patch the row only if it is still as it was read (updated_at moves on
 * every write): the changed row, or null when something wrote it meanwhile.
 */
export async function updateConnectionIfUnchanged(
  service: SupabaseClient,
  connection: Pick<DigitalMailboxConnection, 'id' | 'company_id' | 'updated_at'>,
  patch: ConnectionPatch,
): Promise<DigitalMailboxConnection | null> {
  const { data, error } = await service
    .from('digital_mailbox_connections')
    .update(patch)
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .eq('updated_at', connection.updated_at)
    .select('*')
  if (error) throw new Error(`digital mailbox connection update failed: ${error.message}`)
  return ((data as DigitalMailboxConnection[] | null) ?? [])[0] ?? null
}

/**
 * The rows whose sender access request waits for the provider: the cron
 * follows them up. Not an archived company's: an accepted request would
 * switch sending on for it.
 */
export async function listPendingSenderConnections(service: SupabaseClient): Promise<DigitalMailboxConnection[]> {
  const { data, error } = await ofLiveCompanies(service.from('digital_mailbox_connections').select('*, companies!inner(archived_at)'))
    .eq(`provider_meta->${SENDER_REQUEST_KEY}->>status`, 'pending')
    .neq('send_state', 'active')
  if (error) throw new Error(`digital mailbox connections read failed: ${error.message}`)
  return (data as DigitalMailboxConnection[] | null) ?? []
}

/** The error a person or operator reads on the connection, cut to the column's limit. */
export function connectionError(message: string): Pick<ConnectionPatch, 'last_error' | 'last_error_at'> {
  return { last_error: message.slice(0, 500), last_error_at: new Date().toISOString() }
}

/** A connection failing for this long is not healing by being retried: the team is told, once per failure. */
export const CONNECTION_STUCK_AFTER_MS = 24 * 60 * 60 * 1000

/**
 * provider_meta keys for a failing connection. last_error_at is the time of
 * the latest failed contact (what the Inkorg shows) and moves on every retry,
 * so the start of a failure is kept beside it: `failing_since`, when a sweep
 * first saw the connection failing, and `failure_reported`, the failing_since
 * of the failure the team was told about.
 */
const FAILING_SINCE_KEY = 'failing_since'
const FAILURE_REPORTED_KEY = 'failure_reported'

/**
 * What a sweep records in provider_meta about the connection's failure, as
 * the row was read: null when nothing changes. A new failure starts the clock
 * (at its last_error_at), a healed one clears both keys, and a failure past
 * CONNECTION_STUCK_AFTER_MS that has not been reported is marked reported:
 * `report` says the team is to be told.
 */
export function failureBookkeeping(
  connection: Pick<DigitalMailboxConnection, 'last_error' | 'last_error_at' | 'provider_meta'>,
  nowMs: number,
): { providerMeta: Record<string, unknown>; report: boolean } | null {
  const meta = connection.provider_meta ?? {}
  const since = typeof meta[FAILING_SINCE_KEY] === 'string' ? (meta[FAILING_SINCE_KEY] as string) : null
  if (!connection.last_error) {
    if (since === null && !(FAILURE_REPORTED_KEY in meta)) return null
    const { [FAILING_SINCE_KEY]: _since, [FAILURE_REPORTED_KEY]: _reported, ...rest } = meta
    return { providerMeta: rest, report: false }
  }
  if (since === null) {
    const started = connection.last_error_at ?? new Date(nowMs).toISOString()
    return { providerMeta: { ...meta, [FAILING_SINCE_KEY]: started }, report: false }
  }
  const sinceMs = Date.parse(since)
  if (!Number.isFinite(sinceMs) || nowMs - sinceMs < CONNECTION_STUCK_AFTER_MS) return null
  if (meta[FAILURE_REPORTED_KEY] === since) return null
  return { providerMeta: { ...meta, [FAILURE_REPORTED_KEY]: since }, report: true }
}

/**
 * Write provider_meta onto the row as it was read, guarded on updated_at
 * (which moves on every write): it never puts an older provider_meta back
 * over one changed meanwhile (the Billo connect flow keeps the postal address
 * there), and of two sweeps that see the same failure only one reports it.
 * True when this call wrote it.
 */
export async function writeProviderMetaIfUnchanged(
  service: SupabaseClient,
  connection: Pick<DigitalMailboxConnection, 'id' | 'company_id' | 'updated_at'>,
  providerMeta: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await service
    .from('digital_mailbox_connections')
    .update({ provider_meta: providerMeta })
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .eq('updated_at', connection.updated_at)
    .select('id')
  if (error) throw new Error(`digital mailbox connection update failed: ${error.message}`)
  return ((data as Array<{ id: string }> | null) ?? []).length > 0
}

/** What the dashboard shows: never the provider's keys. */
export interface ConnectionSummary {
  provider: DigitalMailboxProviderId
  receive_state: ReceiveState
  receive_connected_at: string | null
  last_synced_at: string | null
  send_state: SendState
  send_activated_at: string | null
  /** The company is a sender through another service: Accounted's access request waits for the provider, or was rejected. */
  send_request: SenderRequest['status'] | null
  last_error: string | null
  last_error_at: string | null
  /** Billo: the postal address that scans to the mailbox, when Billo gave one. */
  postal_address: unknown
}

export function summariseConnection(row: DigitalMailboxConnection): ConnectionSummary {
  return {
    provider: row.provider,
    receive_state: row.receive_state,
    receive_connected_at: row.receive_connected_at,
    last_synced_at: row.last_synced_at,
    send_state: row.send_state,
    send_activated_at: row.send_activated_at,
    send_request: senderRequestOf(row)?.status ?? null,
    last_error: row.last_error,
    last_error_at: row.last_error_at,
    postal_address: row.provider_meta?.billo_address ?? null,
  }
}
