import {
  skatteverketConnectorMode,
  type ConnectorUpstream,
} from '@/lib/connect/instance/upstreams'
import { connectorHeaders } from '@/lib/connect/instance/connector-fetch'
import {
  fetchWithTimeout,
  OAUTH_TIMEOUT_MS,
  SKATTEVERKET_EXCHANGE_TIMEOUT_MS,
} from '@/lib/http/fetch-with-timeout'

/**
 * Instance-side helpers for running the Skatteverket extension through the
 * connector broker (/api/connect/skv at the Connect service) instead of
 * against Skatteverket directly.
 *
 * Active only when skatteverketConnectorMode() returns non-null: the instance
 * has GNUBOK_CONNECTOR_KEY set AND no own SKV credentials
 * (SKATTEVERKET_OAUTH2_CLIENT_ID / SKATTEVERKET_APIGW_CLIENT_ID). Hosted
 * always has own credentials, so hosted never takes any branch in this file.
 *
 * The division of labor (plan WS3 PR5b/PR6b):
 * - OAuth: the broker builds the authorize URL against Arcim's registered SKV
 *   client and exchanges/refreshes with Arcim's client secret; the TOKENS are
 *   returned to the instance, which stores them encrypted. client_id and
 *   client_secret never exist on the instance.
 * - Data: the instance sends the user's SKV Bearer as
 *   X-Connector-Upstream-Authorization and its connector key as the regular
 *   Authorization; the proxy adds Arcim's Client_Id/Client_Secret gateway
 *   headers and forwards to the allowlisted backing API.
 */

export { skatteverketConnectorMode }
export type { ConnectorUpstream }

export type SkvConnectorService = 'moms' | 'skattekonto' | 'agd-inlamning' | 'agd-period'

/**
 * The env-var identities and defaults per backing API, mirroring the
 * broker-side allowlist and the per-service clients here (api-client.ts
 * getApiBaseUrl, skattekonto-client.ts, agi-client.ts). Both test and prod
 * defaults are listed: in connector mode the instance's own base URLs are
 * usually unset, so the clients pass their test defaults, and the SERVICE
 * segment is all the proxy needs (the actual upstream host is resolved from
 * hosted's env, never from the instance's).
 */
const SERVICE_BASES: ReadonlyArray<{
  service: SkvConnectorService
  envVar: string
  defaults: readonly string[]
}> = [
  {
    service: 'moms',
    envVar: 'SKATTEVERKET_API_BASE_URL',
    defaults: [
      'https://api.test.skatteverket.se/momsdeklaration/v1',
      'https://api.skatteverket.se/momsdeklaration/v1',
    ],
  },
  {
    service: 'skattekonto',
    envVar: 'SKATTEVERKET_SKATTEKONTO_API_BASE_URL',
    defaults: [
      'https://api.test.skatteverket.se/beskattning/skattekonto/v2',
      'https://api.skatteverket.se/beskattning/skattekonto/v2',
    ],
  },
  {
    service: 'agd-inlamning',
    envVar: 'SKATTEVERKET_AGD_INLAMNING_API_BASE_URL',
    defaults: [
      'https://api.test.skatteverket.se/arbetsgivardeklaration/inlamning/v1',
      'https://api.skatteverket.se/arbetsgivardeklaration/inlamning/v1',
    ],
  },
  {
    service: 'agd-period',
    envVar: 'SKATTEVERKET_AGD_PERIOD_API_BASE_URL',
    defaults: [
      'https://api.test.skatteverket.se/arbetsgivardeklaration/hanteraredovisningsperiod/v1',
      'https://api.skatteverket.se/arbetsgivardeklaration/hanteraredovisningsperiod/v1',
    ],
  },
]

/**
 * Map a per-service client's base URL to the proxy's service segment.
 * Throws on an unmapped base: silently proxying to the wrong backing API
 * would file against the wrong service, so this fails loudly instead.
 */
export function baseUrlToService(baseUrl: string): SkvConnectorService {
  const normalized = baseUrl.replace(/\/+$/, '')
  for (const { service, envVar, defaults } of SERVICE_BASES) {
    const envValue = process.env[envVar]?.replace(/\/+$/, '')
    if (envValue && envValue === normalized) return service
    if (defaults.includes(normalized)) return service
  }
  throw new Error(
    `Okänd Skatteverket-tjänst för connector-läget: ${baseUrl}. ` +
      'Bastjänsten måste vara en av moms, skattekonto, agd-inlamning, agd-period.',
  )
}

/** Read a broker error body's connector code, if the body carries one. */
export function parseConnectorCode(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { code?: unknown }
    if (typeof parsed?.code === 'string' && parsed.code.startsWith('CONNECTOR_')) {
      return parsed.code
    }
  } catch {
    // Not JSON: an upstream SKV body passed through the proxy.
  }
  return null
}

/**
 * The broker refused to start a consent. `code` is its connector code when
 * the body carries one (CONNECTOR_COMPANY_LIMIT: the key covers no more
 * companies; CONNECTOR_COMPANY_NOT_LISTED: the company is not on the key's
 * company list), so the caller can tell a reason the person can act on from
 * a fault; the message keeps the body for the server log.
 */
export class ConnectorAuthorizationRefusedError extends Error {
  readonly code: string | null

  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Connector authorize-url failed (${status}): ${body}`)
    this.name = 'ConnectorAuthorizationRefusedError'
    this.code = parseConnectorCode(body)
  }
}

/**
 * The broker's refusals to start a consent that someone at the installation
 * can act on, each with its own text in lib/errors/structured-errors.ts: the
 * key covers no more companies, the company is not on the key's company
 * list, the company has no organisation number to name, the company has used
 * its requests for the day, or the key's paid period is over. Anything else
 * is a fault in the wiring and is answered as one.
 */
export const CONNECTOR_AUTHORIZATION_REFUSAL_CODES = [
  'CONNECTOR_COMPANY_LIMIT',
  'CONNECTOR_COMPANY_NOT_LISTED',
  'CONNECTOR_ORG_NUMBER_REQUIRED',
  'CONNECTOR_COMPANY_DAILY_LIMIT',
  'CONNECTOR_PERIOD_ENDED',
] as const
export type ConnectorAuthorizationRefusalCode = (typeof CONNECTOR_AUTHORIZATION_REFUSAL_CODES)[number]

/** The refusal's code when it is one the person can act on, else null. */
export function actionableAuthorizationRefusal(error: unknown): ConnectorAuthorizationRefusalCode | null {
  if (!(error instanceof ConnectorAuthorizationRefusedError)) return null
  return (CONNECTOR_AUTHORIZATION_REFUSAL_CODES as readonly string[]).includes(error.code ?? '')
    ? (error.code as ConnectorAuthorizationRefusalCode)
    : null
}

export interface ConnectorAuthorizationStart {
  authorizeUrl: string
  /** The HOSTED redirect_uri registered at SKV; must be sent verbatim in the token exchange. */
  redirectUri: string
  /** The broker's signed state; required by the broker's token exchange. */
  connectorState: string
}

/**
 * Ask the broker to start a Skatteverket BankID consent. The broker signs a
 * connector state carrying returnUrl, so the hosted SKV callback bounces the
 * browser back to this instance with the code; the instance keeps its own
 * PKCE verifier and later exchanges through the broker.
 *
 * `orgNumber` is the company the login is for, as this installation files
 * for it (the twelve-digit redovisare, or any spelling of the number). A key
 * that is held to a company list needs it: the service opens the login for
 * that company only, and later takes only calls that name it. A service
 * that predates the list ignores the field.
 */
export async function startConnectorAuthorization(
  connector: ConnectorUpstream,
  args: {
    companyRef: string
    orgNumber?: string | null
    returnUrl: string
    state: string
    codeChallenge: string
    scope?: string
  },
): Promise<ConnectorAuthorizationStart> {
  const response = await fetchWithTimeout(
    `${connector.baseUrl}/oauth/authorize-url`,
    {
      method: 'POST',
      headers: {
        ...connectorHeaders({ key: connector.key }),
        'Content-Type': 'application/json',
      },
      // redirect 'error': a followed 307/308 would resend the connector key
      // to the redirect target (same rule as the broker's own postToken).
      redirect: 'error',
      body: JSON.stringify({
        company_ref: args.companyRef,
        ...(args.orgNumber ? { org_number: args.orgNumber } : {}),
        return_url: args.returnUrl,
        state: args.state,
        code_challenge: args.codeChallenge,
        ...(args.scope ? { scope: args.scope } : {}),
      }),
    },
    { timeoutMs: OAUTH_TIMEOUT_MS, description: 'Connector authorize-url' },
  )
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new ConnectorAuthorizationRefusedError(response.status, text)
  }
  const json = (await response.json()) as {
    data?: { authorize_url?: string; redirect_uri?: string; connector_state?: string }
  }
  const data = json?.data
  if (!data?.authorize_url || !data?.redirect_uri || !data?.connector_state) {
    throw new Error('Connector authorize-url: oväntat svar från brokern')
  }
  return {
    authorizeUrl: data.authorize_url,
    redirectUri: data.redirect_uri,
    connectorState: data.connector_state,
  }
}

/** The broker's /oauth/token payload (unwrapped from its { data } envelope). */
export interface ConnectorTokenData {
  access_token: string
  refresh_token?: string | null
  expires_in?: number
  scope?: string
}

async function connectorTokenRequest(
  connector: ConnectorUpstream,
  body: Record<string, string>,
  description: string,
  timeoutMs: number,
): Promise<ConnectorTokenData> {
  const response = await fetchWithTimeout(
    `${connector.baseUrl}/oauth/token`,
    {
      method: 'POST',
      headers: {
        ...connectorHeaders({ key: connector.key }),
        'Content-Type': 'application/json',
      },
      // redirect 'error': a followed 307/308 would resend the connector key
      // and the code/refresh token to the redirect target, and the token
      // response must only ever come from the broker endpoint itself.
      redirect: 'error',
      body: JSON.stringify(body),
    },
    { timeoutMs, description },
  )
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    // The message carries status + body so api-client's dead-refresh-token
    // classifier can match the broker dialect (404 CONNECTOR_NOT_OWNED).
    throw new Error(`Skatteverket token ${description} failed (${response.status}): ${text}`)
  }
  const json = (await response.json()) as { data?: ConnectorTokenData }
  if (!json?.data?.access_token) {
    throw new Error(`Skatteverket token ${description}: oväntat svar från brokern`)
  }
  return json.data
}

/** Exchange an authorization code through the broker (grant authorization_code). */
export function exchangeConnectorCode(
  connector: ConnectorUpstream,
  args: { code: string; redirectUri: string; codeVerifier?: string; connectorState: string },
): Promise<ConnectorTokenData> {
  return connectorTokenRequest(
    connector,
    {
      grant_type: 'authorization_code',
      code: args.code,
      redirect_uri: args.redirectUri,
      ...(args.codeVerifier ? { code_verifier: args.codeVerifier } : {}),
      connector_state: args.connectorState,
    },
    'exchange',
    SKATTEVERKET_EXCHANGE_TIMEOUT_MS,
  )
}

/** Refresh through the broker (grant refresh_token). */
export function refreshConnectorToken(
  connector: ConnectorUpstream,
  refreshToken: string,
): Promise<ConnectorTokenData> {
  return connectorTokenRequest(
    connector,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    'refresh',
    OAUTH_TIMEOUT_MS,
  )
}
