import { NextResponse } from 'next/server'
import type { ApiRouteDefinition, ExtensionContext } from '@/lib/extensions/types'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { stockholmWallTimeToUtc } from '@/lib/dates/iso'
import { requireCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { feedConnectorRoutes, type FeedConnectorSpec } from '@/lib/feed-sync/connector-routes'
import { guardSandbox, sandboxBlockedResponse } from '@/lib/sandbox/guard'
import { DEFAULT_PAYMENT_ACCOUNT } from '@/lib/webshop-orders/booking-lines'
import { verifyCredentials } from './lib/api-client'
import {
  ALREADY_CONNECTED_ELSEWHERE,
  ALREADY_CONNECTED_HERE,
  NOT_CONFIGURED,
  NOT_SAVED,
  readConnectBody,
  verificationLogFields,
  verificationRefusal,
} from './lib/connect'
import { encryptCredential, isNyehandelConfigured } from './lib/credentials'
import { syncNyehandelOrders, type NyehandelSyncSummary } from './lib/order-sync'
import { MAX_BACKFILL_YEARS, type NyehandelConnection } from './types'

/** Per user: each try asks Nyehandel for a token. */
const RATE_LIMIT_CONNECT = { maxRequests: 10, windowMs: 60_000 }
/** How long verifying may wait and retry; the panel gives up after two minutes. */
const VERIFY_BUDGET_MS = 60_000

/**
 * Status, sync, backfill, the nightly switch and disconnect are the shared
 * feed routes (lib/feed-sync/connector-routes). A company may connect several
 * stores. Nyehandel has no call that revokes an integration, so disconnect
 * drops our copy of the credentials and the panel says to remove the
 * integration there too.
 */
export const nyehandelFeed: FeedConnectorSpec<NyehandelConnection, NyehandelSyncSummary> = {
  extensionId: 'nyehandel',
  table: 'nyehandel_connections',
  capability: CAPABILITY.nyehandel_sync,
  cursorColumn: 'last_order_synced_at',
  maxBackfillYears: MAX_BACKFILL_YEARS,
  // Rows are dated on the Swedish day, so a chosen day starts at its midnight.
  backfillCursor: (day) => stockholmWallTimeToUtc(day, '00:00').toISOString(),
  // Orders book against the payment account, 1686 unless the store maps another.
  settlementAccounts: [DEFAULT_PAYMENT_ACCOUNT],
  notConnectedMessage: 'Ingen ansluten Nyehandel-butik.',
  statusColumns:
    'id, status, store_identifier, error_message, connected_at, transaction_sync_enabled, last_order_synced_at',
  storeColumn: 'store_identifier',
  isConfigured: isNyehandelConfigured,
  sync: (supabase, connection, deadlineMs) => syncNyehandelOrders(supabase, connection, undefined, deadlineMs),
  disconnect: {
    columns: 'store_identifier',
    clearColumns: ['client_id_encrypted', 'client_secret_encrypted', 'sync_resume'],
    eventIdentity: (row) => ({ storeIdentifier: typeof row.store_identifier === 'string' ? row.store_identifier : null }),
  },
}

/**
 * Store the verified credentials as an active connection. The insert runs on
 * the service client: end users may neither write a connection nor make one
 * active (migration 20261216193000). The company and the user come from the
 * dispatcher's context, never from the body.
 *
 * The cursor starts at the connection moment: orders placed before it are
 * already booked from the bank, and fetching them is the person's own choice
 * (POST /backfill).
 */
async function storeConnection(
  ctx: ExtensionContext,
  creds: { identifier: string; clientId: string; clientSecret: string },
) {
  const connectedAt = new Date().toISOString()
  return createServiceClientNoCookies()
    .from('nyehandel_connections')
    .insert({
      company_id: ctx.companyId,
      user_id: ctx.userId,
      store_identifier: creds.identifier,
      client_id_encrypted: encryptCredential(creds.clientId),
      client_secret_encrypted: encryptCredential(creds.clientSecret),
      status: 'active',
      transaction_sync_enabled: true,
      connected_at: connectedAt,
      last_order_synced_at: connectedAt,
    })
    .select('id')
    .single()
}

async function connect(request: Request, ctx: ExtensionContext): Promise<Response> {
  // A demo visitor never reaches an outside store, and the feed is paid.
  if (ctx.isAnonymous) return sandboxBlockedResponse()
  const refused =
    (await guardSandbox(ctx.supabase, ctx.companyId)) ??
    (await requireCapability(ctx.supabase, ctx.companyId, CAPABILITY.nyehandel_sync))
  if (refused) return refused
  const limit = await checkRateLimit({ prefix: 'nyehandel:connect', identifier: ctx.userId, ...RATE_LIMIT_CONNECT })
  if (!limit.ok) return limit.response!
  if (!isNyehandelConfigured()) return NextResponse.json(NOT_CONFIGURED.body, { status: NOT_CONFIGURED.status })

  const read = readConnectBody(await request.json().catch(() => null))
  if ('refusal' in read) return NextResponse.json(read.refusal.body, { status: read.refusal.status })
  const { creds } = read

  const { data: live } = await ctx.supabase
    .from('nyehandel_connections')
    .select('id')
    .eq('company_id', ctx.companyId)
    .eq('store_identifier', creds.identifier)
    .eq('status', 'active')
    .limit(1)
  if (live && live.length > 0) {
    return NextResponse.json(ALREADY_CONNECTED_HERE.body, { status: ALREADY_CONNECTED_HERE.status })
  }

  // Verify before storing: a mistyped secret must fail here, not at night.
  try {
    await verifyCredentials(creds, { deadlineMs: Date.now() + VERIFY_BUDGET_MS })
  } catch (error) {
    ctx.log.warn('[nyehandel] Credentials not verified', { companyId: ctx.companyId, ...verificationLogFields(error) })
    const answer = verificationRefusal(error)
    return NextResponse.json(answer.body, { status: answer.status })
  }

  const { data: created, error: insertError } = await storeConnection(ctx, creds)
  if (insertError || !created) {
    // 23505: another company holds the store, or a second press got here first.
    const answer = insertError?.code === '23505' ? ALREADY_CONNECTED_ELSEWHERE : NOT_SAVED
    ctx.log.error('[nyehandel] Could not store the connection', {
      companyId: ctx.companyId,
      code: insertError?.code,
      message: insertError?.message,
    })
    return NextResponse.json(answer.body, { status: answer.status })
  }

  const connectionId = created.id as string
  try {
    await ctx.emit({
      type: 'nyehandel.connected',
      payload: { connectionId, storeIdentifier: creds.identifier, userId: ctx.userId, companyId: ctx.companyId },
    })
  } catch {
    // The connection stands whatever the event's listeners do.
  }
  return NextResponse.json({ success: true, connection_id: connectionId })
}

export const nyehandelApiRoutes: ApiRouteDefinition[] = [
  { method: 'POST', path: '/connect', handler: connect },
  ...feedConnectorRoutes(nyehandelFeed),
]
