import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/webshop-orders/ingest', () => ({ upsertWebshopOrders: vi.fn() }))
vi.mock('@/lib/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils')>()
  return { ...actual, sleep: vi.fn().mockResolvedValue(undefined) }
})

import { upsertWebshopOrders } from '@/lib/webshop-orders/ingest'
import type { WebshopOrderUpsert, WebshopOrderUpsertResult } from '@/lib/webshop-orders/types'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { encryptCredential } from '../lib/credentials'
import { LATE_EVENT_WINDOW_MS, sliceFrom, syncNyehandelOrders } from '../lib/order-sync'
import type { NyehandelConnection, NyehandelOrder } from '../types'
import { makeConnection, makeOrder, makePayment, makeReturn, sek } from './fixtures'

const NOW = '2026-12-20T03:50:00.000Z'
const DAY = 24 * 60 * 60 * 1000
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never

/** A store behind the real client: it filters, sorts and pages as the API documents. */
class FakeStore {
  orders: NyehandelOrder[] = []
  pageSize = 100
  /** Every /orders request, as its filters. */
  requests: Array<Record<string, string>> = []
  /** Runs before each /orders answer; may throw, or return an answer of its own. */
  onList: ((filters: Record<string, string>, n: number) => Response | void) | null = null
  tokenAnswer: () => Response = () => json(200, { access_token: 'tok' })

  fetch = async (input: string): Promise<Response> => {
    const url = new URL(input)
    if (url.pathname === '/oauth/token') return this.tokenAnswer()
    if (url.pathname.endsWith('/payment_methods')) {
      return json(200, { data: [{ id: 5, gateway: 'kustom', name: 'Kustom Checkout' }], links: { next: null } })
    }
    const filters = Object.fromEntries(url.searchParams)
    this.requests.push(filters)
    const own = this.onList?.(filters, this.requests.length)
    if (own) return own
    const at = (value: string | null) => Date.parse(value ?? '')
    const matching = this.orders
      .filter((order) => !filters['updated_at[gt]'] || at(order.updated_at) > at(filters['updated_at[gt]']))
      .filter((order) => !filters['updated_at[lte]'] || at(order.updated_at) <= at(filters['updated_at[lte]']))
      .filter((order) => !filters['created_at[gt]'] || at(order.created_at) > at(filters['created_at[gt]']))
      .filter((order) => order.id > Number(filters['id[gt]'] ?? 0))
      .sort((a, b) => a.id - b.id)
    return json(200, {
      data: matching.slice(0, this.pageSize),
      links: { next: matching.length > this.pageSize ? 'next' : null },
    })
  }

  /** The first pass's requests. */
  get changed() {
    return this.requests.filter((filters) => 'updated_at[gt]' in filters)
  }
  /** The second pass's requests. */
  get late() {
    return this.requests.filter((filters) => 'created_at[gt]' in filters)
  }
}

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers })
}

/** An order placed and last changed at `at`. */
const orderAt = (id: number, at: string, overrides: Partial<NyehandelOrder> = {}) =>
  makeOrder({ id, number: `#${id}`, created_at: at, updated_at: at, ...overrides })

const wrote = (rows: WebshopOrderUpsert[], patch: Partial<WebshopOrderUpsertResult> = {}): WebshopOrderUpsertResult => ({
  inserted: rows.length,
  updated: 0,
  unchanged: 0,
  frozenFlagged: 0,
  crossMarked: 0,
  errors: 0,
  ...patch,
})

/** platform_order_id of every row handed to the ingest, in order. */
const storedIds = () =>
  vi.mocked(upsertWebshopOrders).mock.calls.flatMap(([, , , rows]) => rows.map((row) => `${row.row_type}:${row.platform_order_id}`))

describe('syncNyehandelOrders', () => {
  let store: FakeStore
  let db: ReturnType<typeof createQueuedMockSupabase>
  let connection: NyehandelConnection

  /** One run; `connection` then holds what the run wrote, as the next run would read it. */
  const run = async (deadlineMs?: number) => {
    const before = patches().length
    try {
      return await syncNyehandelOrders(db.supabase as unknown as SupabaseClient, connection, log, deadlineMs)
    } finally {
      connection = Object.assign({ ...connection }, ...patches().slice(before))
    }
  }
  const patches = () => db.findCalls('nyehandel_connections', 'update').map(([patch]) => patch as Record<string, unknown>)

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })
    vi.stubEnv('NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY', 'test-key')
    store = new FakeStore()
    vi.stubGlobal('fetch', vi.fn(store.fetch))
    db = createQueuedMockSupabase()
    connection = makeConnection({
      client_id_encrypted: encryptCredential('klient'),
      client_secret_encrypted: encryptCredential('hemlighet'),
      last_order_synced_at: '2026-12-19T03:50:00.000Z',
    })
    vi.mocked(upsertWebshopOrders).mockImplementation(async (_db, _company, _user, rows) => wrote(rows))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  describe('changed orders', () => {
    it('reads from a day before the cursor to now, and moves the cursor to now', async () => {
      store.orders = [orderAt(1, '2026-12-18T12:00:00Z'), orderAt(2, '2026-12-19T12:00:00Z')]
      const summary = await run()
      expect(store.changed).toEqual([
        expect.objectContaining({ 'updated_at[gt]': '2026-12-18T03:50:00Z', 'updated_at[lte]': '2026-12-20T03:50:00Z' }),
      ])
      expect(storedIds()).toEqual(['order:1', 'order:2'])
      expect(summary).toMatchObject({ fetched: 2, inserted: 2, errors: 0 })
      expect(summary.deadlineReached).toBeUndefined()
      expect(patches()).toEqual([{ last_order_synced_at: NOW, sync_resume: null, error_message: null }])
    })

    it('never reaches behind the connection moment on its own', async () => {
      connection.connected_at = connection.last_order_synced_at = '2026-12-20T01:00:00.000Z'
      store.orders = [orderAt(1, '2026-12-19T23:00:00Z'), orderAt(2, '2026-12-20T02:00:00Z')]
      await run()
      expect(storedIds()).toEqual(['order:2'])
    })

    it('reads a long window in weeks, and moves the cursor after each', async () => {
      connection.last_order_synced_at = '2026-12-01T00:00:00.000Z'
      connection.connected_at = '2026-12-01T00:00:00.000Z'
      await run()
      expect(store.changed.map((r) => [r['updated_at[gt]'], r['updated_at[lte]']])).toEqual([
        ['2026-12-01T00:00:00Z', '2026-12-08T00:00:00Z'],
        ['2026-12-08T00:00:00Z', '2026-12-15T00:00:00Z'],
        ['2026-12-15T00:00:00Z', '2026-12-20T03:50:00Z'],
      ])
      expect(patches().map((patch) => patch.last_order_synced_at)).toEqual([
        '2026-12-08T00:00:00.000Z',
        '2026-12-15T00:00:00.000Z',
        NOW,
      ])
    })

    it('misses nothing when an order changes, and leaves the list, while it is read', async () => {
      store.pageSize = 2
      store.orders = [1, 2, 3, 4].map((id) => orderAt(id, '2026-12-19T12:00:00Z'))
      store.onList = (_filters, n) => {
        // Between page one and two, order 1 is changed: by page number, order
        // 3 would now be on page one and never be read.
        if (n === 2) store.orders[0].updated_at = '2026-12-20T03:51:00Z'
      }
      await run()
      expect(storedIds()).toEqual(['order:1', 'order:2', 'order:3', 'order:4'])
    })
  })

  describe('a slice larger than one run', () => {
    beforeEach(() => {
      store.pageSize = 2
      store.orders = [1, 2, 3, 4, 5].map((id) => orderAt(id, '2026-12-19T12:00:00Z'))
    })

    it('stops at the deadline without moving the cursor, keeps its place, and goes on from there', async () => {
      const before = connection.last_order_synced_at
      store.onList = (_filters, n) => {
        if (n === 2) vi.setSystemTime(Date.parse(NOW) + 10_000)
      }
      const first = await run(Date.parse(NOW) + 5_000)
      expect(first).toMatchObject({ deadlineReached: true, latePassUnfinished: true, fetched: 4 })
      expect(connection.last_order_synced_at).toBe(before)
      const resume = { from: '2026-12-18T03:50:00Z', through: '2026-12-20T03:50:00Z', after_id: 4 }
      expect(patches()).toEqual([{ sync_resume: resume }])
      // The second pass waits for a run with time left.
      expect(store.late).toHaveLength(0)

      store.onList = null
      store.requests = []
      vi.mocked(upsertWebshopOrders).mockClear()
      vi.setSystemTime(new Date('2026-12-21T03:50:00.000Z'))
      const second = await run()
      expect(storedIds()).toEqual(['order:5'])
      expect(store.changed.map((r) => [r['updated_at[gt]'], r['updated_at[lte]'], r['id[gt]']])).toEqual([
        [resume.from, resume.through, '4'],
        ['2026-12-20T03:50:00Z', '2026-12-21T03:50:00Z', undefined],
      ])
      expect(second.deadlineReached).toBeUndefined()
      expect(connection).toMatchObject({ last_order_synced_at: '2026-12-21T03:50:00.000Z', sync_resume: null })
    })

    it('reads a slice with a failed write again from the page that failed', async () => {
      vi.mocked(upsertWebshopOrders).mockImplementation(async (_db, _company, _user, rows) =>
        rows.some((row) => row.platform_order_id === '3') ? wrote(rows, { inserted: 0, errors: 2 }) : wrote(rows),
      )
      const summary = await run()
      // The rest is still read, so newer orders are not held back.
      expect(storedIds()).toEqual(['order:1', 'order:2', 'order:3', 'order:4', 'order:5'])
      expect(summary).toMatchObject({ errors: 2, inserted: 3 })
      expect(connection.last_order_synced_at).toBe('2026-12-19T03:50:00.000Z')
      expect(connection.sync_resume).toMatchObject({ after_id: 2 })
    })

    it('keeps its place when Nyehandel fails, and lets the run fail', async () => {
      store.onList = (_filters, n) => (n >= 2 ? json(500, {}) : undefined)
      await expect(run()).rejects.toThrow('Nyehandel svarade inte')
      expect(connection.sync_resume).toMatchObject({ after_id: 2 })
      expect(connection.status).toBe('active')
    })

    it('treats a rate limit it cannot wait out as a pause, not a failure', async () => {
      store.onList = (_filters, n) => (n >= 2 ? json(429, {}, { 'retry-after': '60' }) : undefined)
      await expect(run(Date.parse(NOW) + 30_000)).resolves.toMatchObject({ deadlineReached: true, fetched: 2 })
      expect(connection.sync_resume).toMatchObject({ after_id: 2 })
    })
  })

  describe('sliceFrom', () => {
    const at = (iso: string) => Date.parse(iso)
    const resume = { from: '2026-12-10T00:00:00Z', through: '2026-12-14T00:00:00Z', after_id: 40 }

    it('ends the slice before a stored position where that one starts', () => {
      // The overlap starts the next run a day before the cursor.
      expect(sliceFrom(at('2026-12-09T00:00:00Z'), at(NOW), resume)).toMatchObject({ throughMs: at(resume.from), afterId: 0 })
      expect(sliceFrom(at(resume.from), at(NOW), resume)).toEqual({
        fromMs: at(resume.from),
        throughMs: at(resume.through),
        afterId: 40,
      })
    })

    it('ignores a position a backfill has moved past', () => {
      expect(sliceFrom(at('2026-12-15T00:00:00Z'), at(NOW), resume)).toMatchObject({ throughMs: wholeSecond(at(NOW)), afterId: 0 })
    })
    const wholeSecond = (ms: number) => Math.floor(ms / 1000) * 1000
  })

  describe('late refunds and payments', () => {
    const refunded = (id: number, overrides: Partial<NyehandelOrder> = {}) =>
      // Placed and last changed long before the cursor; refunded yesterday.
      orderAt(id, '2026-11-10T12:00:00Z', {
        returns: [makeReturn({ refund_id: 800 + id, refunded_at: '2026-12-19T16:14:05+01:00' })],
        payment_transactions: [makePayment({ created_at: '2026-11-10T12:00:00Z' })],
        ...overrides,
      })

    it('finds a refund that never touched updated_at, which the first pass cannot see', async () => {
      store.orders = [refunded(1), orderAt(2, '2026-11-11T12:00:00Z', { payment_transactions: [] })]
      const summary = await run()
      expect(store.changed).toHaveLength(1)
      expect(Date.parse(store.late[0]['created_at[gt]'])).toBe(Date.parse(NOW) - LATE_EVENT_WINDOW_MS)
      expect(LATE_EVENT_WINDOW_MS).toBe(120 * DAY)
      // Order 2 is looked at and left alone.
      expect(storedIds()).toEqual(['order:1', 'refund:801'])
      expect(summary).toMatchObject({ fetched: 2, refundsFetched: 1, inserted: 2 })
      expect(summary.latePassUnfinished).toBeUndefined()
    })

    it('never moves the cursor, and does not count what it only looked at', async () => {
      store.orders = [refunded(1)]
      vi.mocked(upsertWebshopOrders).mockImplementation(async (_db, _company, _user, rows) =>
        wrote(rows, { inserted: 0, unchanged: rows.length }),
      )
      expect((await run()).fetched).toBe(0)
      expect(patches()).toEqual([{ last_order_synced_at: NOW, sync_resume: null, error_message: null }])
    })

    it('leaves alone what the first pass has just stored', async () => {
      store.orders = [refunded(1, { updated_at: '2026-12-19T16:15:00+01:00' })]
      await run()
      expect(storedIds()).toEqual(['order:1', 'refund:801'])
    })

    it('does not fetch what was refunded before the store was connected', async () => {
      connection.connected_at = '2026-12-19T20:00:00.000Z'
      connection.last_order_synced_at = '2026-12-19T20:00:00.000Z'
      store.orders = [refunded(1)]
      await run()
      expect(storedIds()).toEqual([])
    })

    it('finds a payment that came in after the order last changed', async () => {
      store.orders = [
        orderAt(1, '2026-11-10T12:00:00Z', { payment_transactions: [makePayment({ created_at: '2026-12-19T09:00:00+01:00' })] }),
      ]
      await run()
      expect(storedIds()).toEqual(['order:1'])
    })

    it('stops at its own limit, says so, and goes on from there the next run', async () => {
      store.pageSize = 1
      store.orders = [refunded(1), refunded(2), refunded(3)]
      store.onList = (filters) => {
        // Each page takes 40 s: the pass has 60 s, the run has all the time.
        if ('created_at[gt]' in filters) vi.setSystemTime(Date.now() + 40_000)
      }
      const first = await run()
      expect(first.latePassUnfinished).toBe(true)
      expect(first.deadlineReached).toBeUndefined()
      expect(storedIds()).toEqual(['order:1', 'refund:801', 'order:2', 'refund:802'])
      expect(connection).toMatchObject({ late_pass_after_id: 2, last_order_synced_at: NOW })

      vi.mocked(upsertWebshopOrders).mockClear()
      store.requests = []
      store.onList = null
      const second = await run()
      expect(second.latePassUnfinished).toBeUndefined()
      expect(store.late[0]['id[gt]']).toBe('2')
      expect(storedIds()).toEqual(['order:3', 'refund:803'])
      // The next run starts over: any of these orders may be refunded tomorrow.
      expect(connection.late_pass_after_id).toBeNull()
    })

    it('keeps what the first pass did when it fails', async () => {
      store.orders = [orderAt(1, '2026-12-19T12:00:00Z')]
      store.onList = (filters) => ('created_at[gt]' in filters ? json(500, {}) : undefined)
      await expect(run()).rejects.toThrow('Nyehandel svarade inte')
      expect(storedIds()).toEqual(['order:1'])
      expect(connection.last_order_synced_at).toBe(NOW)
    })
  })

  it('counts and logs what it cannot read, by id only, and goes on', async () => {
    store.orders = [
      orderAt(1, '2026-12-19T12:00:00Z', { currency_iso: 'kr' }),
      orderAt(2, '2026-12-19T12:00:00Z', { total_incl_vat: sek(999) }),
      orderAt(3, '2026-12-19T12:00:00Z'),
    ]
    const summary = await run()
    expect(summary).toMatchObject({ errors: 1, vatUnclear: 1, inserted: 2 })
    // Reading the same figures again would not help, so they hold nothing back.
    expect(connection.last_order_synced_at).toBe(NOW)
    const { warn } = log as unknown as { warn: ReturnType<typeof vi.fn> }
    expect(warn.mock.calls.map(([, fields]) => [fields.orderId, fields.reason])).toEqual([
      [1, 'order_unreadable'],
      [2, 'order_vat_unclear'],
    ])
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Testsson|kund@/)
  })

  describe('credentials', () => {
    it('closes the connection and wipes them when Nyehandel refuses them', async () => {
      store.tokenAnswer = () => json(401, { error: 'invalid_client' })
      await expect(run()).resolves.toMatchObject({ revoked: true, fetched: 0 })
      expect(patches()).toEqual([
        expect.objectContaining({ status: 'revoked', client_id_encrypted: null, client_secret_encrypted: null }),
      ])
      expect(db.findCalls('nyehandel_connections', 'eq')).toContainEqual(['status', 'active'])
    })

    it('keeps them when a right is missing: the secret is shown only once', async () => {
      store.tokenAnswer = () => json(400, { error: 'invalid_scope' })
      await expect(run()).rejects.toThrow('för Betalsätt')
      expect(patches()).toEqual([])
    })

    it('does nothing for a connection that is not active', async () => {
      connection = { ...connection, status: 'revoked' }
      await expect(run()).resolves.toMatchObject({ fetched: 0 })
      expect(fetch).not.toHaveBeenCalled()
    })
  })
})
