import { describe, expect, it, vi } from 'vitest'
import { CONTRACT_VERSION, PAYMENT_FEEDS_OPERATIONS, type PaymentFeedsOperation } from '@accounted/connect-contract'
import {
  PAYMENT_FEEDS_ACTION_REQUIRED_CODES,
  PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
  PAYMENT_FEEDS_CONNECT_UNCONFIGURED,
  PAYMENT_FEEDS_CONNECT_UNREACHABLE,
  PaymentFeedsConnectError,
  connectPaymentFeed,
  disconnectPaymentFeed,
  endPaymentFeedInvoices,
  fetchPaymentFeedPayouts,
  fetchPaymentFeedStatus,
  fetchPaymentFeedTransactions,
  isPaymentFeedsConnectConfigured,
  listPaymentFeedProviders,
  markPaymentFeedBooked,
  sendPaymentFeedInvoices,
  type PaymentFeedsConnectDeps,
} from '../connect-client'
import { CONNECT_CONFIG, HANDLE, PROVIDER, SERVER_TIME, connectionAnswer, feedInvoice, feedPayout, feedTransaction } from './fixtures'

const COMPANY = '7f1c2e3a-4b5d-4c6e-8f70-9a1b2c3d4e5f'
const SECRET = 'sk_live_this_must_never_be_seen_again'
const CREDENTIALS = { client_id: 'client-1', client_secret: SECRET }

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }))
}

function deps(fetchImpl: ReturnType<typeof vi.fn>, config: PaymentFeedsConnectDeps['config'] = CONNECT_CONFIG): PaymentFeedsConnectDeps {
  return { config, fetch: fetchImpl as unknown as typeof fetch }
}

function lastCall(fetchImpl: ReturnType<typeof vi.fn>): { url: string; headers: Record<string, string>; body: unknown } {
  const [url, init] = fetchImpl.mock.calls.at(-1) as unknown as [string, RequestInit]
  return { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) }
}

describe('the payment feeds Connect client', () => {
  const cases: Array<{ operation: PaymentFeedsOperation; answer: unknown; run: (d: PaymentFeedsConnectDeps) => Promise<unknown>; body: unknown }> = [
    {
      operation: 'providers',
      answer: { providers: [PROVIDER], serverTime: SERVER_TIME },
      run: (d) => listPaymentFeedProviders(COMPANY, d),
      body: {},
    },
    {
      operation: 'connect',
      answer: connectionAnswer(),
      run: (d) => connectPaymentFeed(COMPANY, { provider: 'examplepay', orgNumber: '5566778899', credentials: CREDENTIALS }, d),
      body: { provider: 'examplepay', orgNumber: '5566778899', credentials: CREDENTIALS },
    },
    {
      operation: 'status',
      answer: { state: 'connected', accounts: connectionAnswer().accounts, checkedAt: SERVER_TIME },
      run: (d) => fetchPaymentFeedStatus(COMPANY, HANDLE, d),
      body: {},
    },
    {
      operation: 'transactions',
      answer: { accountRef: 'acc-sek', transactions: [feedTransaction()], rawPages: ['{"rows":[]}'], skippedPending: 0, more: false, nextCursor: null, fetchedAt: SERVER_TIME },
      run: (d) => fetchPaymentFeedTransactions(COMPANY, HANDLE, { accountRef: 'acc-sek', dateFrom: '2026-12-01', dateTo: '2026-12-14' }, d),
      body: { accountRef: 'acc-sek', dateFrom: '2026-12-01', dateTo: '2026-12-14' },
    },
    {
      operation: 'payouts',
      answer: { payouts: [feedPayout()], more: false, nextCursor: null, fetchedAt: SERVER_TIME },
      run: (d) => fetchPaymentFeedPayouts(COMPANY, HANDLE, { dateFrom: '2026-12-01', dateTo: '2026-12-14', cursor: 'next-1' }, d),
      body: { dateFrom: '2026-12-01', dateTo: '2026-12-14', cursor: 'next-1' },
    },
    {
      operation: 'supplierInvoices',
      answer: { results: [{ ref: 'handoff-1', done: true, refusal: null }] },
      run: (d) => sendPaymentFeedInvoices(COMPANY, HANDLE, [feedInvoice()], d),
      body: { invoices: [feedInvoice()] },
    },
    {
      operation: 'endSupplierInvoices',
      answer: { results: [{ ref: 'handoff-1', done: false, refusal: 'payment_under_way' }] },
      run: (d) => endPaymentFeedInvoices(COMPANY, HANDLE, [{ ref: 'handoff-1', reason: 'withdrawn' }], d),
      body: { invoices: [{ ref: 'handoff-1', reason: 'withdrawn' }] },
    },
    {
      operation: 'booked',
      answer: { waiting: ['tx-2'] },
      run: (d) => markPaymentFeedBooked(COMPANY, HANDLE, ['tx-1', 'tx-2'], d),
      body: { ids: ['tx-1', 'tx-2'] },
    },
    {
      operation: 'disconnect',
      answer: { disconnected: true },
      run: (d) => disconnectPaymentFeed(COMPANY, HANDLE, d),
      body: {},
    },
  ]

  it('covers every operation of the contract', () => {
    expect(cases.map((c) => c.operation).sort()).toEqual(Object.keys(PAYMENT_FEEDS_OPERATIONS).sort())
  })

  it.each(cases)('$operation: calls its path with the key, the company and, where the contract says so, the handle', async ({ operation, answer, run, body }) => {
    const fetchImpl = respond(200, answer)
    expect(await run(deps(fetchImpl))).toEqual(answer)
    const call = lastCall(fetchImpl)
    expect(call.url).toBe(`https://connect.example.se/api/connect/payment-feeds${PAYMENT_FEEDS_OPERATIONS[operation].path}`)
    expect(call.headers.Authorization).toBe(`Bearer ${CONNECT_CONFIG.key}`)
    expect(call.headers['X-Connector-Company']).toBe(COMPANY)
    expect(call.headers['X-Connect-Contract-Version']).toBe(CONTRACT_VERSION)
    expect(call.headers['X-Connector-Connection']).toBe(PAYMENT_FEEDS_OPERATIONS[operation].connection ? HANDLE : undefined)
    expect(call.body).toEqual(body)
  })

  it("carries the service's code, status and retry hint from a 401", async () => {
    const fetchImpl = respond(401, { error: 'key revoked', code: 'CONNECTOR_KEY_INVALID', retryable: false })
    const err = await listPaymentFeedProviders(COMPANY, deps(fetchImpl)).catch((e) => e)
    expect(err).toBeInstanceOf(PaymentFeedsConnectError)
    expect(err).toMatchObject({ code: 'CONNECTOR_KEY_INVALID', status: 401, retryable: false })
    expect(PAYMENT_FEEDS_ACTION_REQUIRED_CODES.has(err.code)).toBe(true)
  })

  it('carries Retry-After from a rate limit, and answers HTTP_<status> for a body that is not an envelope', async () => {
    const limited = respond(429, { error: 'wait', code: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_RATE_LIMITED', retryable: true }, { 'retry-after': '90' })
    await expect(fetchPaymentFeedStatus(COMPANY, HANDLE, deps(limited))).rejects.toMatchObject({
      code: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_RATE_LIMITED',
      status: 429,
      retryable: true,
      retryAfterSec: 90,
    })
    await expect(disconnectPaymentFeed(COMPANY, HANDLE, deps(respond(503, '<html>')))).rejects.toMatchObject({ code: 'HTTP_503', retryable: true })
  })

  it('refuses an answer that breaks the contract instead of using it', async () => {
    const fetchImpl = respond(200, { payouts: [{ ...feedPayout(), currency: 'sek' }], more: false, nextCursor: null, fetchedAt: SERVER_TIME })
    await expect(fetchPaymentFeedPayouts(COMPANY, HANDLE, { dateFrom: '2026-12-01', dateTo: '2026-12-14' }, deps(fetchImpl))).rejects.toMatchObject({
      code: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR,
      retryable: false,
    })
  })

  it('refuses a request the contract would not take, before anything is sent', async () => {
    const fetchImpl = respond(200, {})
    await expect(
      fetchPaymentFeedTransactions(COMPANY, HANDLE, { accountRef: '', dateFrom: '2026-12-01', dateTo: '2026-12-14' }, deps(fetchImpl)),
    ).rejects.toMatchObject({ code: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR, retryable: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reports an unreachable service as retryable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(listPaymentFeedProviders(COMPANY, deps(fetchImpl))).rejects.toMatchObject({ code: PAYMENT_FEEDS_CONNECT_UNREACHABLE, retryable: true })
  })

  it('is unavailable without a connector key, and refuses a plain-http origin', async () => {
    expect(isPaymentFeedsConnectConfigured({ config: null })).toBe(false)
    expect(isPaymentFeedsConnectConfigured({ config: CONNECT_CONFIG })).toBe(true)
    await expect(listPaymentFeedProviders(COMPANY, { config: null })).rejects.toMatchObject({ code: PAYMENT_FEEDS_CONNECT_UNCONFIGURED, retryable: false })
    const fetchImpl = respond(200, {})
    await expect(
      listPaymentFeedProviders(COMPANY, deps(fetchImpl, { ...CONNECT_CONFIG, baseUrl: 'http://connect.example.se' })),
    ).rejects.toMatchObject({ code: PAYMENT_FEEDS_CONNECT_UNCONFIGURED })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  describe('the credentials of a connect', () => {
    /** Everything an error holds, own and inherited, as one string. */
    const everythingIn = (err: unknown): string => {
      const seen: unknown[] = []
      for (let node: unknown = err; node instanceof Error; node = node.cause) {
        seen.push(node.message, node.stack, JSON.stringify(node, Object.getOwnPropertyNames(node)))
      }
      return seen.join('\n')
    }
    const connect = (fetchImpl: ReturnType<typeof vi.fn>, credentials: Record<string, string> = CREDENTIALS) =>
      connectPaymentFeed(COMPANY, { provider: 'examplepay', orgNumber: '5566778899', credentials }, deps(fetchImpl)).catch((e) => e)

    it('never travel with the error, whatever the service wrote back', async () => {
      const echoing = respond(400, {
        error: `the provider refused client_secret=${SECRET}`,
        code: 'CONNECTOR_PAYMENT_FEEDS_CREDENTIALS_INVALID',
        retryable: false,
        detail: `sent: ${SECRET}`,
      })
      const refused = await connect(echoing)
      expect(refused).toMatchObject({ code: 'CONNECTOR_PAYMENT_FEEDS_CREDENTIALS_INVALID', status: 400 })
      expect(everythingIn(refused)).not.toContain(SECRET)

      const unreachable = await connect(
        vi.fn(async (_url: string, init: RequestInit) => {
          throw new Error(`socket closed while sending ${String(init.body)}`)
        }),
      )
      expect(unreachable).toMatchObject({ code: PAYMENT_FEEDS_CONNECT_UNREACHABLE })
      expect(everythingIn(unreachable)).not.toContain(SECRET)

      const broken = await connect(respond(200, { echoed: SECRET }))
      expect(broken).toMatchObject({ code: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR })
      expect(everythingIn(broken)).not.toContain(SECRET)
    })

    it('never travel with the refusal of a request the contract would not take', async () => {
      const fetchImpl = respond(200, connectionAnswer())
      const tooLong = await connect(fetchImpl, { client_secret: SECRET.repeat(400) })
      expect(tooLong).toMatchObject({ code: PAYMENT_FEEDS_CONNECT_PROTOCOL_ERROR })
      expect(everythingIn(tooLong)).not.toContain(SECRET)
      expect(fetchImpl).not.toHaveBeenCalled()
    })

    it('are not written to the console by the adapter', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}))
      await connect(respond(200, connectionAnswer()))
      await connect(respond(500, { error: SECRET, code: 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ERROR', retryable: true }))
      for (const spy of spies) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET)
        spy.mockRestore()
      }
    })
  })
})
