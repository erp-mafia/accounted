import {
  PAYMENT_FEEDS_BASE_PATH,
  PAYMENT_FEEDS_OPERATIONS,
  type PaymentFeedBookedResponse,
  type PaymentFeedConnection,
  type PaymentFeedEndInvoicesRequest,
  type PaymentFeedEndInvoicesResponse,
  type PaymentFeedPayoutsResponse,
  type PaymentFeedProvidersResponse,
  type PaymentFeedStatusResponse,
  type PaymentFeedSupplierInvoice,
  type PaymentFeedSupplierInvoicesResponse,
  type PaymentFeedTransactionsResponse,
  type PaymentFeedsOperation,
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
 * The ledger's one adapter for payment feeds: Accounted Connect's
 * `payment-feeds` family. Provider code lives only in Connect, so there is no
 * direct adapter: without a connector key (GNUBOK_CONNECTOR_KEY) the
 * capability is simply unavailable, which every caller reports as such.
 *
 * The round trip is the shared one, callConnectorOperation
 * (lib/connect/instance/connector-fetch.ts): the key travels as a bearer
 * token, so the origin must be https; the request is checked against the
 * contract before it is sent, the body is read inside the timeout, and every
 * answer is validated against the contract before it is used.
 *
 * `connect` carries the credentials the company entered. They pass through
 * here once, in the request body, and nowhere else: this adapter never logs a
 * request, and its error says which operation failed and with which code,
 * never what was sent or what the service wrote back.
 */

/** Codes this adapter adds for failures the service envelope cannot carry. */
export const PAYMENT_FEEDS_CONNECT_UNCONFIGURED = 'PAYMENT_FEEDS_CONNECT_UNCONFIGURED'
export const PAYMENT_FEEDS_CONNECT_UNREACHABLE = 'PAYMENT_FEEDS_CONNECT_UNREACHABLE'
export const PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR = 'PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR'

/** The shared adapter codes in the family's words; an envelope code passes through. */
const FAMILY_CODES: Readonly<Record<string, string>> = {
  [CONNECTOR_UNREACHABLE_CODE]: PAYMENT_FEEDS_CONNECT_UNREACHABLE,
  [CONNECTOR_PROTOCOL_ERROR_CODE]: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
  [CONNECTOR_REQUEST_INVALID_CODE]: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
  [CONNECTOR_INSECURE_URL_CODE]: PAYMENT_FEEDS_CONNECT_UNCONFIGURED,
}

/**
 * A failed payment feeds call. It holds the operation's name, a code, the
 * HTTP status and whether a retry can help: no request body, no service
 * prose and no validation detail, so nothing a person typed into the connect
 * form can travel with it into a log or an answer.
 */
export class PaymentFeedsConnectError extends Error {
  readonly name = 'PaymentFeedsConnectError'
  readonly code: string
  readonly status: number | null
  readonly retryable: boolean
  /** The service's Retry-After in whole seconds; null when it sent none. */
  readonly retryAfterSec: number | null

  constructor(
    message: string,
    options: { code: string; status?: number | null; retryable: boolean; retryAfterSec?: number | null },
  ) {
    super(message)
    this.code = options.code
    this.status = options.status ?? null
    this.retryable = options.retryable
    this.retryAfterSec = options.retryAfterSec ?? null
  }
}

/** Connect's routes answer within 60 s; the ledger waits a little longer on the reads that call the provider. */
const TIMEOUT_MS: Record<PaymentFeedsOperation, number> = {
  providers: 20_000,
  connect: 30_000,
  status: 20_000,
  transactions: 65_000,
  payouts: 65_000,
  supplierInvoices: 65_000,
  endSupplierInvoices: 65_000,
  booked: 65_000,
  disconnect: 20_000,
}

export interface PaymentFeedsConnectDeps {
  fetch?: typeof fetch
  /** Overrides the connector configuration (tests). */
  config?: { baseUrl: string; key: string } | null
}

export function isPaymentFeedsConnectConfigured(deps: PaymentFeedsConnectDeps = {}): boolean {
  return (deps.config !== undefined ? deps.config : getConnectorConfig()) !== null
}

async function call<T>(
  operation: PaymentFeedsOperation,
  body: unknown,
  options: { companyId: string; handle?: string },
  deps: PaymentFeedsConnectDeps,
): Promise<T> {
  const config = deps.config !== undefined ? deps.config : getConnectorConfig()
  if (!config) {
    throw new PaymentFeedsConnectError('No connector key on this installation', {
      code: PAYMENT_FEEDS_CONNECT_UNCONFIGURED,
      retryable: false,
    })
  }
  try {
    const answer = await callConnectorOperation({
      upstream: { baseUrl: `${config.baseUrl.replace(/\/+$/, '')}${PAYMENT_FEEDS_BASE_PATH}`, key: config.key },
      operation: `payment-feeds ${operation}`,
      def: PAYMENT_FEEDS_OPERATIONS[operation],
      body: body ?? {},
      companyId: options.companyId,
      connectionHandle: options.handle ?? null,
      timeoutMs: TIMEOUT_MS[operation],
      fetch: deps.fetch,
    })
    return answer as T
  } catch (err) {
    if (!(err instanceof ConnectorCallError)) throw err
    const code = FAMILY_CODES[err.code] ?? err.code
    // Built here from the code alone: the shared error's own message, detail
    // and cause are left behind with it.
    throw new PaymentFeedsConnectError(`Connect payment-feeds ${operation} failed (${code})`, {
      code,
      status: err.status,
      retryable: err.retryable,
      retryAfterSec: err.retryAfterSeconds,
    })
  }
}

export function listPaymentFeedProviders(companyId: string, deps: PaymentFeedsConnectDeps = {}): Promise<PaymentFeedProvidersResponse> {
  return call<PaymentFeedProvidersResponse>('providers', {}, { companyId }, deps)
}

/** `credentials` are in transit only: Connect stores them, the ledger never does. */
export function connectPaymentFeed(
  companyId: string,
  input: { provider: string; orgNumber: string; credentials: Record<string, string> },
  deps: PaymentFeedsConnectDeps = {},
): Promise<PaymentFeedConnection> {
  return call<PaymentFeedConnection>('connect', input, { companyId }, deps)
}

export function fetchPaymentFeedStatus(companyId: string, handle: string, deps: PaymentFeedsConnectDeps = {}): Promise<PaymentFeedStatusResponse> {
  return call<PaymentFeedStatusResponse>('status', {}, { companyId, handle }, deps)
}

export function fetchPaymentFeedTransactions(
  companyId: string,
  handle: string,
  input: { accountRef: string; dateFrom: string; dateTo: string; cursor?: string | null },
  deps: PaymentFeedsConnectDeps = {},
): Promise<PaymentFeedTransactionsResponse> {
  return call<PaymentFeedTransactionsResponse>('transactions', input, { companyId, handle }, deps)
}

export function fetchPaymentFeedPayouts(
  companyId: string,
  handle: string,
  input: { dateFrom: string; dateTo: string; cursor?: string | null },
  deps: PaymentFeedsConnectDeps = {},
): Promise<PaymentFeedPayoutsResponse> {
  return call<PaymentFeedPayoutsResponse>('payouts', input, { companyId, handle }, deps)
}

/** Hands over invoices to be paid at the provider. The same `ref` sent again changes nothing there. */
export function sendPaymentFeedInvoices(
  companyId: string,
  handle: string,
  invoices: PaymentFeedSupplierInvoice[],
  deps: PaymentFeedsConnectDeps = {},
): Promise<PaymentFeedSupplierInvoicesResponse> {
  return call<PaymentFeedSupplierInvoicesResponse>('supplierInvoices', { invoices }, { companyId, handle }, deps)
}

export function endPaymentFeedInvoices(
  companyId: string,
  handle: string,
  invoices: PaymentFeedEndInvoicesRequest['invoices'],
  deps: PaymentFeedsConnectDeps = {},
): Promise<PaymentFeedEndInvoicesResponse> {
  return call<PaymentFeedEndInvoicesResponse>('endSupplierInvoices', { invoices }, { companyId, handle }, deps)
}

/** Tells the provider which of its rows are booked here; answers the ones it can not mark yet. */
export function markPaymentFeedBooked(
  companyId: string,
  handle: string,
  ids: string[],
  deps: PaymentFeedsConnectDeps = {},
): Promise<PaymentFeedBookedResponse> {
  return call<PaymentFeedBookedResponse>('booked', { ids }, { companyId, handle }, deps)
}

export function disconnectPaymentFeed(companyId: string, handle: string, deps: PaymentFeedsConnectDeps = {}): Promise<{ disconnected: true }> {
  return call<{ disconnected: true }>('disconnect', {}, { companyId, handle }, deps)
}

/** The code after which the connection waits for a person to connect again. */
export const PAYMENT_FEEDS_RECONNECT_REQUIRED_CODE = 'CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED'

/**
 * Codes after which calling again cannot help until a person acts: the
 * provider refuses the stored credentials or the feed, the handle is not this
 * company's, the key lost its scope or was revoked, or the installation has
 * no key.
 */
export const PAYMENT_FEEDS_ACTION_REQUIRED_CODES = new Set([
  PAYMENT_FEEDS_CONNECT_UNCONFIGURED,
  PAYMENT_FEEDS_RECONNECT_REQUIRED_CODE,
  'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ACCESS_DENIED',
  'CONNECTOR_CONNECTION_NOT_OWNED',
  'CONNECTOR_SCOPE_MISSING',
  'CONNECTOR_KEY_INVALID',
  'CONNECTOR_KEY_MISSING',
  'CONNECTOR_KEY_SUSPENDED',
])

/** The provider's and Connect's rate-limit codes. */
export const PAYMENT_FEEDS_RATE_LIMITED_CODES = new Set(['CONNECTOR_PAYMENT_FEEDS_PROVIDER_RATE_LIMITED', 'CONNECTOR_RATE_LIMITED'])
