import {
  MAIL_BASE_PATH,
  MAIL_OPERATIONS,
  type MailAcknowledgeResponse,
  type MailFetchRequest,
  type MailFetchResponse,
  type MailMessagesRequest,
  type MailMessagesResponse,
  type MailOperation,
  type MailStopRequest,
  type MailStopResponse,
  type MailWatchRequest,
  type MailWatchResponse,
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
 * The ledger's one adapter for received mail: Accounted Connect's `mail`
 * family (packages/connect-contract, MAIL_OPERATIONS). Connect reads the
 * provider; the installation keeps the mailbox grant (mail_connections) and
 * sends a short-lived access token on each `messages` and `fetch` call,
 * which Connect uses for that call only. Without a connector key
 * (GNUBOK_CONNECTOR_KEY) the family is simply unavailable.
 *
 * The round trip is the shared one, callConnectorOperation
 * (lib/connect/instance/connector-fetch.ts): https only, the request checked
 * against the contract before it is sent, the body read inside the timeout,
 * and the answer validated against the contract before it is used. This
 * adapter adds the family's base path and timeouts, and names a failure in
 * the family's words. It never logs a request: the access token travels in a
 * header and the envelopes are a person's mail.
 */

/** Codes this adapter adds for failures the service envelope cannot carry. */
export const MAIL_CONNECT_UNCONFIGURED = 'MAIL_CONNECT_UNCONFIGURED'
export const MAIL_CONNECT_UNREACHABLE = 'MAIL_CONNECT_UNREACHABLE'
export const MAIL_CONNECT_PROTOCOL_ERROR = 'MAIL_CONNECT_PROTOCOL_ERROR'

/** The shared adapter codes in the family's words; an envelope code passes through. */
const FAMILY_CODES: Readonly<Record<string, string>> = {
  [CONNECTOR_UNREACHABLE_CODE]: MAIL_CONNECT_UNREACHABLE,
  [CONNECTOR_PROTOCOL_ERROR_CODE]: MAIL_CONNECT_PROTOCOL_ERROR,
  [CONNECTOR_REQUEST_INVALID_CODE]: MAIL_CONNECT_PROTOCOL_ERROR,
  [CONNECTOR_INSECURE_URL_CODE]: MAIL_CONNECT_UNCONFIGURED,
}

/** A failed mail call: the shared connector error under the family's codes, with the Retry-After a rate limit named. */
export class MailConnectError extends ConnectorCallError {
  constructor(
    message: string,
    options: { code: string; status?: number | null; retryable: boolean; retryAfterSeconds?: number | null; cause?: unknown },
  ) {
    super(message, options)
    this.name = 'MailConnectError'
  }
}

/**
 * Connect's mail route answers within its 180 s; a `fetch` copies each
 * message it names before it answers, so the reader asks for small pages and
 * few copies at a time, and waits at most this long for either. A watch
 * and its stop are one provider call each.
 */
export const MAIL_TIMEOUT_MS: Record<MailOperation, number> = {
  messages: 90_000,
  fetch: 90_000,
  acknowledge: 20_000,
  watch: 20_000,
  stop: 20_000,
}

export interface MailConnectDeps {
  fetch?: typeof fetch
  /** Overrides the connector configuration (tests). */
  config?: { baseUrl: string; key: string } | null
}

export function isMailConnectConfigured(deps: MailConnectDeps = {}): boolean {
  return (deps.config !== undefined ? deps.config : getConnectorConfig()) !== null
}

async function call<T>(
  operation: MailOperation,
  body: unknown,
  options: { companyId: string; accessToken?: string },
  deps: MailConnectDeps,
): Promise<T> {
  const config = deps.config !== undefined ? deps.config : getConnectorConfig()
  if (!config) {
    throw new MailConnectError('No connector key on this installation', { code: MAIL_CONNECT_UNCONFIGURED, retryable: false })
  }
  try {
    const answer = await callConnectorOperation({
      upstream: { baseUrl: `${config.baseUrl.replace(/\/+$/, '')}${MAIL_BASE_PATH}`, key: config.key },
      operation: `mail ${operation}`,
      def: MAIL_OPERATIONS[operation],
      body,
      companyId: options.companyId,
      upstreamAuthorization: options.accessToken ? `Bearer ${options.accessToken}` : null,
      timeoutMs: MAIL_TIMEOUT_MS[operation],
      fetch: deps.fetch,
    })
    return answer as T
  } catch (err) {
    if (!(err instanceof ConnectorCallError)) throw err
    throw new MailConnectError(err.message, {
      code: FAMILY_CODES[err.code] ?? err.code,
      status: err.status,
      retryable: err.retryable,
      retryAfterSeconds: err.retryAfterSeconds,
      // The transport's own failure when there was one (a refused or timed-out fetch).
      cause: err.cause,
    })
  }
}

/**
 * One page of what the mailbox received since the cursor (or since a day, on
 * the first call): envelopes only. Connect reads no message's body for it.
 * `mailbox` is the connection row's id.
 */
export function listMailMessages(
  companyId: string,
  accessToken: string,
  request: MailMessagesRequest,
  deps: MailConnectDeps = {},
): Promise<MailMessagesResponse> {
  return call<MailMessagesResponse>('messages', request, { companyId, accessToken }, deps)
}

/**
 * Connect's copies of the messages the reader chose from their envelopes,
 * and of no other: per id a short-lived link to the whole message (.eml)
 * with its size and sha256, or why there is none.
 */
export function fetchMailCopies(
  companyId: string,
  accessToken: string,
  request: MailFetchRequest,
  deps: MailConnectDeps = {},
): Promise<MailFetchResponse> {
  return call<MailFetchResponse>('fetch', request, { companyId, accessToken }, deps)
}

/** The installation is done with these messages, fetched or not: Connect deletes its copies. Carries no token. */
export function acknowledgeMailMessages(
  companyId: string,
  mailbox: string,
  ids: string[],
  deps: MailConnectDeps = {},
): Promise<MailAcknowledgeResponse> {
  return call<MailAcknowledgeResponse>('acknowledge', { mailbox, ids }, { companyId }, deps)
}

/**
 * Have the provider announce changes to the mailbox's inbox on Connect's
 * push topic, or renew that: answers when the announcements end. Reads no
 * mail. A Connect without a push topic answers CONNECTOR_UPSTREAM_UNCONFIGURED.
 */
export function watchMailbox(
  companyId: string,
  accessToken: string,
  request: MailWatchRequest,
  deps: MailConnectDeps = {},
): Promise<MailWatchResponse> {
  return call<MailWatchResponse>('watch', request, { companyId, accessToken }, deps)
}

/**
 * End the announcements for the mailbox's account. The provider keeps one
 * watch per account, so this ends it for every mailbox of that account:
 * mail-push.ts asks only when no other consented mailbox of the address
 * still holds one.
 */
export function stopMailboxWatch(
  companyId: string,
  accessToken: string,
  request: MailStopRequest,
  deps: MailConnectDeps = {},
): Promise<MailStopResponse> {
  return call<MailStopResponse>('stop', request, { companyId, accessToken }, deps)
}
