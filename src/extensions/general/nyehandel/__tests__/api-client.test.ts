import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils')>()
  return { ...actual, sleep: vi.fn().mockResolvedValue(undefined) }
})

import { sleep } from '@/lib/utils'
import {
  listOrdersPage,
  listPaymentMethods,
  openSession,
  placedAfter,
  updatedWithin,
  verifyCredentials,
} from '../lib/api-client'
import { isRevokedCredentialsError, type NyehandelApiError } from '../lib/api-error'
import { IDENTIFIER, makeOrder } from './fixtures'

const CREDS = { identifier: IDENTIFIER, clientId: 'klient', clientSecret: 'synthetic-secret-1' }
const SESSION = { identifier: IDENTIFIER, accessToken: 'tok' }
const WEEK = updatedWithin(Date.parse('2026-12-01T00:00:00Z'), Date.parse('2026-12-08T00:00:00Z'))

const fetchMock = vi.fn()

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
}
const list = (data: unknown[], next: string | null = null) => answer(200, { data, links: { next }, meta: {} })
const token = () => answer(200, { token_type: 'Bearer', access_token: 'tok', expires_in: 3600 })

const requestAt = (index: number) => {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit]
  return { url: new URL(url), init, headers: init.headers as Record<string, string> }
}

async function failureOf(run: Promise<unknown>): Promise<NyehandelApiError> {
  return run.then(
    () => {
      throw new Error('expected a failure')
    },
    (error: NyehandelApiError) => error,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('openSession', () => {
  it('asks for the two read scopes and nothing else, in the body and never in the address', async () => {
    fetchMock.mockResolvedValueOnce(token())
    await expect(openSession(CREDS)).resolves.toMatchObject({ identifier: IDENTIFIER, accessToken: 'tok' })
    const { url, init } = requestAt(0)
    expect(url.href).toBe('https://api.nyehandel.se/oauth/token')
    expect(init.redirect).toBe('error')
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'klient',
      client_secret: 'synthetic-secret-1',
      scope: 'order:read payment-method:read',
    })
  })

  it.each([
    [401, { error: 'invalid_client' }, 'credentials_rejected', true],
    [400, { error: 'invalid_scope' }, 'scope_missing', false],
    [400, { error: 'invalid_request' }, 'rejected', false],
    [401, 'not json', 'credentials_rejected', true],
  ])('reads %i %j as %s', async (status, body, failure, revoked) => {
    fetchMock.mockResolvedValueOnce(answer(status, body))
    const error = await failureOf(openSession(CREDS))
    expect(error.failure).toBe(failure)
    expect(isRevokedCredentialsError(error)).toBe(revoked)
    expect(`${error.message} ${error.detail}`).not.toContain(CREDS.clientSecret)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not take an answer without a token for a session', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, { token_type: 'Bearer' }))
    expect((await failureOf(openSession(CREDS))).failure).toBe('unreadable')
  })
})

describe('retries', () => {
  it('tries a 5xx and a network error again, then says the store did not answer', async () => {
    fetchMock.mockResolvedValueOnce(answer(503, '')).mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce(token())
    await expect(openSession(CREDS)).resolves.toBeDefined()

    fetchMock.mockReset().mockResolvedValue(answer(500, ''))
    expect((await failureOf(openSession(CREDS))).failure).toBe('unreachable')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('waits as long as a 429 says', async () => {
    fetchMock.mockResolvedValueOnce(answer(429, {}, { 'retry-after': '17' })).mockResolvedValueOnce(list([]))
    await listOrdersPage(SESSION, WEEK, 0)
    expect(sleep).toHaveBeenCalledWith(17_000)
  })

  it('does not wait past the deadline', async () => {
    fetchMock.mockResolvedValue(answer(429, {}, { 'retry-after': '30' }))
    const error = await failureOf(listOrdersPage({ ...SESSION, deadlineMs: Date.now() + 5_000 }, WEEK, 0))
    expect(error.failure).toBe('rate_limited')
    expect(sleep).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('listOrdersPage', () => {
  it('reads one slice of updated_at, after the last id seen, as this store', async () => {
    fetchMock.mockResolvedValueOnce(list([makeOrder({ id: 8 }), makeOrder({ id: 9 })], 'https://api.nyehandel.se/api/v3/orders?page=2'))
    const page = await listOrdersPage(SESSION, WEEK, 7)
    expect(page.orders.map((order) => order.id)).toEqual([8, 9])
    expect(page.hasMore).toBe(true)

    const { url, headers } = requestAt(0)
    expect(url.origin + url.pathname).toBe('https://api.nyehandel.se/api/v3/orders')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      include: 'returns',
      per_page: '100',
      'updated_at[gt]': '2026-12-01T00:00:00Z',
      'updated_at[lte]': '2026-12-08T00:00:00Z',
      'id[gt]': '7',
    })
    expect(headers).toMatchObject({ Authorization: 'Bearer tok', 'X-Identifier': IDENTIFIER })
  })

  it('reads orders by the day they were placed, for the second pass', async () => {
    fetchMock.mockResolvedValueOnce(list([]))
    await listOrdersPage(SESSION, placedAfter(Date.parse('2026-08-18T12:00:00.500Z')), 0)
    expect(Object.fromEntries(requestAt(0).url.searchParams)).toEqual({
      include: 'returns',
      per_page: '100',
      'created_at[gt]': '2026-08-18T12:00:00Z',
    })
  })

  it('is at the end when there is no next link', async () => {
    fetchMock.mockResolvedValueOnce(list([makeOrder()]))
    expect((await listOrdersPage(SESSION, WEEK, 0)).hasMore).toBe(false)
    expect(requestAt(0).url.searchParams.has('id[gt]')).toBe(false)
  })

  it.each([
    ['a page not sorted by id', () => list([makeOrder({ id: 9 }), makeOrder({ id: 8 })])],
    ['an id at or below the one asked after', () => list([makeOrder({ id: 7 })])],
    ['a body without data', () => answer(200, { links: { next: null } })],
    ['a body without links', () => answer(200, { data: [] })],
    ['an HTML page', () => answer(200, '<html></html>')],
    ['an order without an id', () => list([{ number: '#1' }])],
  ])('fails on %s instead of taking it for the end of the list', async (_what, response) => {
    fetchMock.mockResolvedValueOnce(response())
    expect((await failureOf(listOrdersPage(SESSION, WEEK, 7))).failure).toBe('unreadable')
  })

  it.each([
    [401, 'identifier_mismatch'],
    [406, 'identifier_mismatch'],
    [403, 'forbidden'],
    [422, 'rejected'],
  ])('reads %i as %s, never as revoked credentials', async (status, failure) => {
    fetchMock.mockResolvedValueOnce(answer(status, { message: 'Nope' }))
    const error = await failureOf(listOrdersPage(SESSION, WEEK, 0))
    expect(error.failure).toBe(failure)
    expect(isRevokedCredentialsError(error)).toBe(false)
  })
})

describe('listPaymentMethods', () => {
  it('follows the pages and keeps gateway and name by id', async () => {
    fetchMock
      .mockResolvedValueOnce(list([{ id: 5, gateway: 'kustom', name: 'Kustom Checkout' }], 'next'))
      .mockResolvedValueOnce(list([{ id: 6, gateway: 'offline', name: 'Testbetalning' }, { id: 7, gateway: null, name: '' }]))
    const methods = await listPaymentMethods(SESSION)
    expect([...methods]).toEqual([
      [5, { gateway: 'kustom', name: 'Kustom Checkout' }],
      [6, { gateway: 'offline', name: 'Testbetalning' }],
      [7, { gateway: null, name: null }],
    ])
    expect(requestAt(1).url.searchParams.get('page')).toBe('2')
  })
})

describe('transport', () => {
  it('can be handed in, so a script can read a store without this module touching the network', async () => {
    const transport = vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(list([makeOrder()]))
    const session = await openSession(CREDS, { transport })
    expect((await listOrdersPage(session, WEEK, 0)).orders).toHaveLength(1)
    expect(transport).toHaveBeenCalledTimes(2)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('verifyCredentials', () => {
  it('proves the three belong together with one token and one read of one order', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(list([makeOrder()])).mockResolvedValueOnce(list([]))
    await expect(verifyCredentials(CREDS)).resolves.toBeUndefined()
    const { url, headers } = requestAt(1)
    expect(url.pathname).toBe('/api/v3/orders')
    expect(url.searchParams.get('per_page')).toBe('1')
    expect(headers['X-Identifier']).toBe(IDENTIFIER)
    expect(requestAt(2).url.pathname).toBe('/api/v3/payment_methods')
  })

  it('fails when the integration may read orders but not the payment methods', async () => {
    fetchMock
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(list([makeOrder()]))
      .mockResolvedValueOnce(answer(403, { message: 'Kunden Test Testsson saknar rättighet.' }))
    const error = await failureOf(verifyCredentials(CREDS))
    expect(error.failure).toBe('forbidden')
    expect(error.detail).not.toContain('Testsson')
  })

  it("fails when the token is another store's", async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(answer(401, { message: 'Unauthenticated.' }))
    expect((await failureOf(verifyCredentials(CREDS))).failure).toBe('identifier_mismatch')
  })
})
