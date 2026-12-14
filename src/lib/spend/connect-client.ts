import {
  SPEND_BASE_PATH,
  SPEND_OPERATIONS,
  type SpendAckResult,
  type SpendAcknowledgeResponse,
  type SpendAuthorizeResponse,
  type SpendConnection,
  type SpendExpensesResponse,
  type SpendMasterDataRequest,
  type SpendMasterDataResponse,
  type SpendOperation,
  type SpendProvidersResponse,
  type SpendStatusResponse,
} from '@accounted/connect-contract'
import { getConnectorConfig } from '@/lib/connect/instance/config'
import {
  CONNECTOR_INSECURE_URL_CODE,
  CONNECTOR_PROTOCOL_ERROR_CODE,
  CONNECTOR_REQUEST_INVALID_CODE,
  CONNECTOR_UNREACHABLE_CODE,
  ConnectorCallError,
  callConnectorOperation,
} from '@/lib/connect/instance/connector-fetch'

/**
 * The ledger's one adapter for the spend capability: Accounted Connect's
 * `spend` family. Provider code lives only in Connect (decided 2026-09-30),
 * so there is no direct adapter: without a connector key
 * (GNUBOK_CONNECTOR_KEY) the capability is simply unavailable, which every
 * caller reports as such.
 *
 * The round trip is the shared one, callConnectorOperation
 * (lib/connect/instance/connector-fetch.ts): the key travels as a bearer
 * token, so the origin must be https; the request is checked against the
 * contract before it is sent, the body is read inside the timeout, and
 * every answer is validated against the contract before it is used. This
 * adapter adds the family's base path and timeouts, and names a failure in
 * the family's words.
 */

/** Codes this adapter adds for failures the service envelope cannot carry. */
export const SPEND_CONNECT_UNCONFIGURED = 'SPEND_CONNECT_UNCONFIGURED'
export const SPEND_CONNECT_UNREACHABLE = 'SPEND_CONNECT_UNREACHABLE'
export const SPEND_CONNECT_PROTOCOL_ERROR = 'SPEND_CONNECT_PROTOCOL_ERROR'

/** The shared adapter codes in the family's words; an envelope code passes through. */
const FAMILY_CODES: Readonly<Record<string, string>> = {
  [CONNECTOR_UNREACHABLE_CODE]: SPEND_CONNECT_UNREACHABLE,
  [CONNECTOR_PROTOCOL_ERROR_CODE]: SPEND_CONNECT_PROTOCOL_ERROR,
  [CONNECTOR_REQUEST_INVALID_CODE]: SPEND_CONNECT_PROTOCOL_ERROR,
  [CONNECTOR_INSECURE_URL_CODE]: SPEND_CONNECT_UNCONFIGURED,
}

/** A failed spend call: the shared connector error, with the wait a rate limit named in retryAfterSec. */
export class SpendConnectError extends ConnectorCallError {
  constructor(
    message: string,
    options: { code: string; status?: number | null; retryable: boolean; retryAfterSec?: number | null; cause?: unknown },
  ) {
    const { retryAfterSec, ...rest } = options
    super(message, { ...rest, retryAfterSeconds: retryAfterSec ?? null })
    this.name = 'SpendConnectError'
  }

  /** The service's Retry-After in whole seconds; null when it sent none. */
  get retryAfterSec(): number | null {
    return this.retryAfterSeconds
  }
}

/** Connect's routes answer within 60 s; the ledger waits a little longer on the heavy reads. */
const TIMEOUT_MS: Record<SpendOperation, number> = {
  providers: 20_000,
  authorize: 20_000,
  complete: 30_000,
  connectKey: 30_000,
  status: 20_000,
  masterData: 30_000,
  expenses: 65_000,
  acknowledge: 30_000,
  disconnect: 20_000,
}

export interface SpendConnectDeps {
  fetch?: typeof fetch
  /** Overrides the connector configuration (tests). */
  config?: { baseUrl: string; key: string } | null
}

export function isSpendConnectConfigured(deps: SpendConnectDeps = {}): boolean {
  return (deps.config !== undefined ? deps.config : getConnectorConfig()) !== null
}

async function call<T>(
  operation: SpendOperation,
  body: unknown,
  options: { companyId: string; handle?: string },
  deps: SpendConnectDeps,
): Promise<T> {
  const config = deps.config !== undefined ? deps.config : getConnectorConfig()
  if (!config) {
    throw new SpendConnectError('No connector key on this installation', { code: SPEND_CONNECT_UNCONFIGURED, retryable: false })
  }
  try {
    const answer = await callConnectorOperation({
      upstream: { baseUrl: `${config.baseUrl.replace(/\/+$/, '')}${SPEND_BASE_PATH}`, key: config.key },
      operation: `spend ${operation}`,
      def: SPEND_OPERATIONS[operation],
      body: body ?? {},
      companyId: options.companyId,
      connectionHandle: options.handle ?? null,
      timeoutMs: TIMEOUT_MS[operation],
      fetch: deps.fetch,
    })
    return answer as T
  } catch (err) {
    if (!(err instanceof ConnectorCallError)) throw err
    throw new SpendConnectError(err.message, {
      code: FAMILY_CODES[err.code] ?? err.code,
      status: err.status,
      retryable: err.retryable,
      retryAfterSec: err.retryAfterSeconds,
      // The transport's own failure when there was one (a refused or timed-out fetch).
      cause: err.cause,
    })
  }
}

export function listSpendProviders(companyId: string, deps: SpendConnectDeps = {}): Promise<SpendProvidersResponse> {
  return call<SpendProvidersResponse>('providers', {}, { companyId }, deps)
}

export function authorizeSpend(
  companyId: string,
  input: { provider: string; orgNumber: string; returnUrl: string; state: string },
  deps: SpendConnectDeps = {},
): Promise<SpendAuthorizeResponse> {
  return call<SpendAuthorizeResponse>('authorize', input, { companyId }, deps)
}

export function completeSpendConnect(
  companyId: string,
  input: { state: string; result: string },
  deps: SpendConnectDeps = {},
): Promise<SpendConnection> {
  return call<SpendConnection>('complete', input, { companyId }, deps)
}

export function connectSpendWithKey(
  companyId: string,
  input: { provider: string; orgNumber: string; apiKey: string },
  deps: SpendConnectDeps = {},
): Promise<SpendConnection> {
  return call<SpendConnection>('connectKey', input, { companyId }, deps)
}

export function fetchSpendStatus(companyId: string, handle: string, deps: SpendConnectDeps = {}): Promise<SpendStatusResponse> {
  return call<SpendStatusResponse>('status', {}, { companyId, handle }, deps)
}

export function sendSpendMasterData(
  companyId: string,
  handle: string,
  request: SpendMasterDataRequest,
  deps: SpendConnectDeps = {},
): Promise<SpendMasterDataResponse> {
  return call<SpendMasterDataResponse>('masterData', request, { companyId, handle }, deps)
}

export function fetchSpendExpenses(
  companyId: string,
  handle: string,
  input: { limit?: number; cursor?: string } = {},
  deps: SpendConnectDeps = {},
): Promise<SpendExpensesResponse> {
  return call<SpendExpensesResponse>('expenses', input, { companyId, handle }, deps)
}

export function acknowledgeSpendExpenses(
  companyId: string,
  handle: string,
  results: SpendAckResult[],
  deps: SpendConnectDeps = {},
): Promise<SpendAcknowledgeResponse> {
  return call<SpendAcknowledgeResponse>('acknowledge', { results }, { companyId, handle }, deps)
}

export function disconnectSpendConnection(companyId: string, handle: string, deps: SpendConnectDeps = {}): Promise<{ disconnected: true }> {
  return call<{ disconnected: true }>('disconnect', {}, { companyId, handle }, deps)
}

/**
 * Codes after which calling again cannot help until a person acts: the
 * grant at the provider is gone, the key lost its scope or was revoked, or
 * the installation has no key.
 */
export const SPEND_ACTION_REQUIRED_CODES = new Set([
  SPEND_CONNECT_UNCONFIGURED,
  'CONNECTOR_SPEND_RECONNECT_REQUIRED',
  'CONNECTOR_SPEND_PROVIDER_ACCESS_DENIED',
  'CONNECTOR_CONNECTION_NOT_OWNED',
  'CONNECTOR_SCOPE_MISSING',
  'CONNECTOR_KEY_INVALID',
  'CONNECTOR_KEY_MISSING',
  'CONNECTOR_KEY_SUSPENDED',
])
