import { fetchWithTimeout, OAUTH_TIMEOUT_MS } from '@/lib/http/fetch-with-timeout'
import { sleep } from '@/lib/utils'
import type { NyehandelOrder, NyehandelPaymentMethod } from '../types'
import { NyehandelApiError, type NyehandelFailure } from './api-error'

/**
 * Minimal Nyehandel API v3 client for the order feed. Read only.
 *
 * One fixed host serves every store, so no URL is tenant input and the SSRF
 * guard of the WooCommerce client is not needed; redirects are refused, so
 * neither the client secret nor the token follows one anywhere else.
 *
 * Auth is the client credentials grant against an API integration the store's
 * owner created. The token belongs to one store and lives an hour, longer than
 * any run, so a run fetches one and never stores it. Every read also sends the
 * store's identifier (X-Identifier): the API answers 401 when the token is
 * another store's, so the first read proves that the three things the person
 * typed belong together.
 *
 * The allowance is 500 requests a minute per integration; a 429 says how long
 * to wait and is waited out while the caller's deadline allows it.
 */
const API_BASE = 'https://api.nyehandel.se/api/v3'
const TOKEN_URL = 'https://api.nyehandel.se/oauth/token'
/** The two read scopes the feed needs, and the only ones ever asked for. */
export const NYEHANDEL_SCOPES = 'order:read payment-method:read'
/** The API's maximum for per_page. */
export const NYEHANDEL_PAGE_SIZE = 100

const REQUEST_TIMEOUT_MS = 30_000
const RETRY_DELAYS_MS = [1_000, 3_000]
/** The allowance is counted per minute, so no wait needs to be longer. */
const MAX_RETRY_AFTER_SECONDS = 60
/** Loop bound: no store has thousands of payment methods. */
const MAX_PAYMENT_METHOD_PAGES = 20

export interface NyehandelCredentials {
  identifier: string
  clientId: string
  clientSecret: string
}

/** Sends one request. Injectable, so a script or a test can stand in for the network. */
export type Transport = typeof fetchWithTimeout

export interface SessionOptions {
  /** Epoch ms no retry may wait past. */
  deadlineMs?: number
  transport?: Transport
}

/** One run's access to one store. */
export interface NyehandelSession extends SessionOptions {
  identifier: string
  accessToken: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function jsonBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null)
}

function retryWaitMs(response: Response | null, attempt: number): number {
  const seconds = response?.status === 429 ? Number(response.headers.get('retry-after')) : 0
  return seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) * 1000 : RETRY_DELAYS_MS[attempt]
}

/** Send, and send again after a network error, a 5xx or a 429, inside the deadline. */
async function sendWithRetry(send: () => Promise<Response>, deadlineMs: number | undefined): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response | null = null
    let failure: NyehandelApiError
    try {
      response = await send()
      if (response.status !== 429 && response.status < 500) return response
      failure = new NyehandelApiError(
        response.status === 429 ? 'rate_limited' : 'unreachable',
        response.status,
        `HTTP ${response.status}`,
      )
    } catch (err) {
      failure = new NyehandelApiError('unreachable', 0, err instanceof Error ? err.message : String(err))
    }
    if (attempt >= RETRY_DELAYS_MS.length) throw failure
    const waitMs = retryWaitMs(response, attempt)
    if (deadlineMs !== undefined && Date.now() + waitMs >= deadlineMs) throw failure
    await sleep(waitMs)
  }
}

/** Exchange the integration's credentials for a token with the feed's two scopes. */
export async function openSession(creds: NyehandelCredentials, options: SessionOptions = {}): Promise<NyehandelSession> {
  const send = options.transport ?? fetchWithTimeout
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    scope: NYEHANDEL_SCOPES,
  })
  const response = await sendWithRetry(
    () =>
      send(
        TOKEN_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
          redirect: 'error',
        },
        { timeoutMs: OAUTH_TIMEOUT_MS, description: 'Nyehandel token request' },
      ),
    options.deadlineMs,
  )
  const body = await jsonBody(response)
  if (!response.ok) {
    // The OAuth error code alone: a description could quote what was sent.
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : null
    throw new NyehandelApiError(tokenFailure(code, response.status), response.status, `token: ${code ?? 'no error code'}`)
  }
  if (!isRecord(body) || typeof body.access_token !== 'string' || !body.access_token) {
    throw new NyehandelApiError('unreadable', response.status, 'token: no access_token')
  }
  return { ...options, identifier: creds.identifier, accessToken: body.access_token }
}

function tokenFailure(code: string | null, status: number): NyehandelFailure {
  if (code === 'invalid_scope') return 'scope_missing'
  if (code === 'invalid_client' || code === 'unauthorized_client' || status === 401) return 'credentials_rejected'
  return 'rejected'
}

/** 406 is an identifier no store has; 401 with a fresh token is another store's. */
function readFailure(status: number): NyehandelFailure {
  if (status === 401 || status === 406) return 'identifier_mismatch'
  return status === 403 ? 'forbidden' : 'rejected'
}

interface ListPage {
  data: Array<Record<string, unknown> & { id: number }>
  hasMore: boolean
}

/**
 * One page of a list. A body that is not a list page fails the run: the end of
 * a list is what moves the sync cursor, so an unreadable answer must never
 * pass for an empty one.
 */
async function readList(session: NyehandelSession, path: string, params: Record<string, string>): Promise<ListPage> {
  const send = session.transport ?? fetchWithTimeout
  const url = `${API_BASE}${path}?${new URLSearchParams(params).toString()}`
  const response = await sendWithRetry(
    () =>
      send(
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${session.accessToken}`,
            'X-Identifier': session.identifier,
          },
          redirect: 'error',
        },
        { timeoutMs: REQUEST_TIMEOUT_MS, description: `Nyehandel ${path}` },
      ),
    session.deadlineMs,
  )
  const body = await jsonBody(response)
  if (!response.ok) {
    // Only the names of the fields a 422 names: the provider's wording could
    // quote a customer's data, and it goes to the log.
    const fields = isRecord(body) && isRecord(body.errors) ? Object.keys(body.errors).slice(0, 5).join(', ') : ''
    throw new NyehandelApiError(readFailure(response.status), response.status, `${path}: HTTP ${response.status}${fields ? ` (${fields})` : ''}`)
  }
  const unreadable = (what: string) => new NyehandelApiError('unreadable', response.status, `${path}: ${what}`)
  if (!isRecord(body) || !Array.isArray(body.data)) throw unreadable('no data array')
  if (!isRecord(body.links) || !('next' in body.links)) throw unreadable('no links.next')
  const data: ListPage['data'] = []
  for (const entry of body.data) {
    if (!isRecord(entry) || typeof entry.id !== 'number') throw unreadable('an entry without an id')
    data.push(entry as ListPage['data'][number])
  }
  return { data, hasMore: body.links.next !== null && data.length > 0 }
}

/** ISO without milliseconds, as the API's filters are documented. */
export function isoSecond(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** Which orders a list holds, as the API's own filters. */
export type OrderFilter = Readonly<Record<string, string>>

/** Orders updated after `fromMs`, up to and including `throughMs` (epoch ms, whole seconds). */
export function updatedWithin(fromMs: number, throughMs: number): OrderFilter {
  return { 'updated_at[gt]': isoSecond(fromMs), 'updated_at[lte]': isoSecond(throughMs) }
}

/** Orders placed after `ms` (epoch ms). */
export function placedAfter(ms: number): OrderFilter {
  return { 'created_at[gt]': isoSecond(ms) }
}

/**
 * The next page of a list of orders, lowest id first, returns embedded.
 *
 * Paged by id, not by page number: an order that changes while the list is
 * read gets a new updated_at, leaves the list and moves every later order one
 * place up, so page 2 would miss one. `id[gt]` asks for what comes after the
 * last order seen, whatever left the list meanwhile. The answer must then be
 * sorted by id, as the API documents: one that is not fails the run.
 *
 * @param afterId the last order id already read, 0 for none.
 */
export async function listOrdersPage(
  session: NyehandelSession,
  filter: OrderFilter,
  afterId: number,
): Promise<{ orders: NyehandelOrder[]; hasMore: boolean }> {
  const page = await readList(session, '/orders', {
    include: 'returns',
    per_page: String(NYEHANDEL_PAGE_SIZE),
    ...filter,
    ...(afterId > 0 ? { 'id[gt]': String(afterId) } : {}),
  })
  let previous = afterId
  for (const { id } of page.data) {
    if (id <= previous) throw new NyehandelApiError('unreadable', 200, '/orders: not sorted by id')
    previous = id
  }
  return { orders: page.data as unknown as NyehandelOrder[], hasMore: page.hasMore }
}

/** The store's payment methods by id. A deleted one is not listed. */
export async function listPaymentMethods(session: NyehandelSession): Promise<Map<number, NyehandelPaymentMethod>> {
  const methods = new Map<number, NyehandelPaymentMethod>()
  for (let page = 1; page <= MAX_PAYMENT_METHOD_PAGES; page++) {
    const { data, hasMore } = await readList(session, '/payment_methods', {
      per_page: String(NYEHANDEL_PAGE_SIZE),
      page: String(page),
    })
    for (const method of data) {
      methods.set(method.id, {
        gateway: typeof method.gateway === 'string' && method.gateway ? method.gateway : null,
        name: typeof method.name === 'string' && method.name ? method.name : null,
      })
    }
    if (!hasMore) break
  }
  return methods
}

/**
 * Prove that identifier, client id and secret belong together and may read
 * what a run reads: the token proves the credentials and both scopes, one
 * read of one order the identifier, and one read of the payment methods the
 * second right. Throws a NyehandelApiError that says which.
 */
export async function verifyCredentials(creds: NyehandelCredentials, options: SessionOptions = {}): Promise<void> {
  const session = await openSession(creds, options)
  await readList(session, '/orders', { per_page: '1' })
  await readList(session, '/payment_methods', { per_page: '1' })
}
