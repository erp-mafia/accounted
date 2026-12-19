import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The route delegates to the batch function: stub it so these tests cover
// the route's validation/envelope behaviour only (the batch logic itself is
// covered in skattekonto-booking-batch.test.ts).
vi.mock('../lib/skattekonto-booking', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/skattekonto-booking')>()
  return {
    ...actual,
    bokforSkattekontoTransactionsBatch: vi.fn(),
    failedBeforeAnyBooking: vi.fn(actual.failedBeforeAnyBooking),
  }
})

import { skatteverketExtension } from '../index'
import { bokforSkattekontoTransactionsBatch, failedBeforeAnyBooking } from '../lib/skattekonto-booking'
import type { ExtensionContext } from '@/lib/extensions/types'
import type { SkattekontoBatchResult } from '@/types/skatteverket'
import { testRoutes } from '@/tests/helpers'
import { skattekontoNotInBooksRefusal } from '@/lib/company/skattekonto-in-books'

const ROUTE_PATH = '/skattekonto/transaktioner/bokfor-batch'
const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'

function findRoute() {
  const route = testRoutes(skatteverketExtension).find(
    (r) => r.method === 'POST' && r.path === ROUTE_PATH,
  )
  if (!route) throw new Error('bokfor-batch route not registered')
  return route
}

function makeContext(): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req_test',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase: { from: vi.fn() } as any,
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
    settings: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/extensions/ext/skatteverket' + ROUTE_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('POST /skattekonto/transaktioner/bokfor-batch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 500 without an extension context', async () => {
    const res = await findRoute().handler(makeRequest({ ids: [UUID_A] }))
    expect(res.status).toBe(500)
  })

  it('rejects invalid JSON with 400', async () => {
    const res = await findRoute().handler(makeRequest('not json{'), makeContext())
    expect(res.status).toBe(400)
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).not.toHaveBeenCalled()
  })

  it('rejects an empty ids list with 400', async () => {
    const res = await findRoute().handler(makeRequest({ ids: [] }), makeContext())
    expect(res.status).toBe(400)
  })

  it('rejects non-uuid ids with 400', async () => {
    const res = await findRoute().handler(
      makeRequest({ ids: ['abc; drop table'] }),
      makeContext(),
    )
    expect(res.status).toBe(400)
  })

  it('rejects more than 200 ids with 400', async () => {
    const ids = Array.from({ length: 201 }, (_, i) =>
      `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`,
    )
    const res = await findRoute().handler(makeRequest({ ids }), makeContext())
    expect(res.status).toBe(400)
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).not.toHaveBeenCalled()
  })

  it('runs the batch and returns its results in the data envelope', async () => {
    const payload: SkattekontoBatchResult = {
      results: [
        { id: UUID_A, ok: true, journal_entry_id: 'je-1', voucher_number: 7, voucher_series: 'A' },
        { id: UUID_B, ok: false, error_code: 'PERIOD_LOCKED', error_message: 'Låst period' },
      ],
      summary: { total: 2, succeeded: 1, failed: 1 },
    }
    vi.mocked(bokforSkattekontoTransactionsBatch).mockResolvedValue(payload)

    const ctx = makeContext()
    const res = await findRoute().handler(makeRequest({ ids: [UUID_A, UUID_B] }), ctx)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toEqual(payload)
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      ctx.supabase,
      'company-1',
      'user-1',
      [UUID_A, UUID_B],
      { allowDuplicateIds: [] },
    )
  })

  it('passes an explicit series through and rejects an invalid one', async () => {
    vi.mocked(bokforSkattekontoTransactionsBatch).mockResolvedValue({
      results: [], summary: { total: 0, succeeded: 0, failed: 0 },
    })
    const ctx = makeContext()
    await findRoute().handler(makeRequest({ ids: [UUID_A], voucher_series: 'S' }), ctx)
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      ctx.supabase, 'company-1', 'user-1', [UUID_A], { voucherSeries: 'S', allowDuplicateIds: [] },
    )

    const invalid = await findRoute().handler(makeRequest({ ids: [UUID_A], voucher_series: 'AA' }), makeContext())
    expect(invalid.status).toBe(400)
  })

  it('passes allow_duplicate_ids with the reason through as the per-row override', async () => {
    vi.mocked(bokforSkattekontoTransactionsBatch).mockResolvedValue({
      results: [{ id: UUID_A, ok: true }],
      summary: { total: 1, succeeded: 1, failed: 0 },
    })

    await findRoute().handler(
      makeRequest({ ids: [UUID_A, UUID_B], allow_duplicate_ids: [UUID_A], duplicate_reason: 'Debiterades två gånger' }),
      makeContext(),
    )
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      [UUID_A, UUID_B],
      { allowDuplicateIds: [UUID_A], duplicateReason: 'Debiterades två gånger' },
    )
  })

  it('refuses allow_duplicate_ids without a reason with 400: the override needs one', async () => {
    for (const body of [
      { ids: [UUID_A], allow_duplicate_ids: [UUID_A] },
      { ids: [UUID_A], allow_duplicate_ids: [UUID_A], duplicate_reason: '   ' },
    ]) {
      const res = await findRoute().handler(makeRequest(body), makeContext())
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('duplicate_reason')
    }
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).not.toHaveBeenCalled()
  })

  it('rejects non-uuid allow_duplicate_ids with 400', async () => {
    const res = await findRoute().handler(
      makeRequest({ ids: [UUID_A], allow_duplicate_ids: ['nope'] }),
      makeContext(),
    )
    expect(res.status).toBe(400)
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).not.toHaveBeenCalled()
  })

  it('returns a LEDGER_TWIN_EXISTS row with its twins in the envelope (200: per-row outcome)', async () => {
    const payload: SkattekontoBatchResult = {
      results: [
        {
          id: UUID_A,
          ok: false,
          error_code: 'LEDGER_TWIN_EXISTS',
          error_message: 'Händelsen finns redan i bokföringen',
          ledger_twins: [
            {
              journal_entry_id: 'je-185',
              voucher_series: 'A',
              voucher_number: 185,
              entry_date: '2026-01-15',
              description: 'Intäktsränta',
              status: 'posted',
            },
          ],
        },
      ],
      summary: { total: 1, succeeded: 0, failed: 1 },
    }
    vi.mocked(bokforSkattekontoTransactionsBatch).mockResolvedValue(payload)

    const res = await findRoute().handler(makeRequest({ ids: [UUID_A] }), makeContext())
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual(payload)
  })

  it('dedupes repeated ids before running the batch', async () => {
    vi.mocked(bokforSkattekontoTransactionsBatch).mockResolvedValue({
      results: [{ id: UUID_A, ok: true }],
      summary: { total: 1, succeeded: 1, failed: 0 },
    })

    await findRoute().handler(makeRequest({ ids: [UUID_A, UUID_A] }), makeContext())
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      [UUID_A],
      { allowDuplicateIds: [] },
    )
  })
})

describe('commitBookSkattekontoRows (approved MCP op): ledger-twin override', () => {
  const service = () =>
    (skatteverketExtension.services as {
      commitBookSkattekontoRows: (
        supabase: unknown,
        userId: string,
        companyId: string,
        params: Record<string, unknown>,
      ) => Promise<unknown>
    }).commitBookSkattekontoRows

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
    vi.mocked(bokforSkattekontoTransactionsBatch).mockResolvedValue({
      results: [],
      summary: { total: 0, succeeded: 0, failed: 0 },
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('books with the guard on when the op carries no override', async () => {
    await service()({}, 'user-1', 'company-1', { ids: [UUID_A] })
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      {}, 'company-1', 'user-1', [UUID_A], { allowDuplicateIds: [] },
    )
  })

  it('passes only overrides for ids in the op, with the staged reason', async () => {
    await service()({}, 'user-1', 'company-1', {
      ids: [UUID_A, UUID_B],
      allow_duplicate_ids: [UUID_B, 'not-in-this-op'],
      duplicate_reason: 'Debiterades två gånger',
    })
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      {}, 'company-1', 'user-1', [UUID_A, UUID_B], { allowDuplicateIds: [UUID_B], duplicateReason: 'Debiterades två gånger' },
    )
  })

  it('passes the staged series through to the approved batch', async () => {
    await service()({}, 'user-1', 'company-1', { ids: [UUID_A], voucher_series: 'S' })
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      {}, 'company-1', 'user-1', [UUID_A], { voucherSeries: 'S', allowDuplicateIds: [] },
    )
  })

  it('passes no reason for an op staged before the reason existed: the batch keeps the guard on', async () => {
    await service()({}, 'user-1', 'company-1', { ids: [UUID_A], allow_duplicate_ids: [UUID_A] })
    expect(vi.mocked(bokforSkattekontoTransactionsBatch)).toHaveBeenCalledWith(
      {}, 'company-1', 'user-1', [UUID_A], { allowDuplicateIds: [UUID_A] },
    )
  })
})

describe('commitBookSkattekontoRows (approved MCP op): a failed read', () => {
  const service = () =>
    (skatteverketExtension.services as {
      commitBookSkattekontoRows: (s: unknown, u: string, c: string, p: Record<string, unknown>) => Promise<unknown>
    }).commitBookSkattekontoRows
  const timeout = () =>
    Object.assign(new Error('skattekonto_rules read failed: canceling statement due to statement timeout'), { code: '57014' })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('keeps the operation pending when a read failed for a moment before any row was booked', async () => {
    vi.mocked(bokforSkattekontoTransactionsBatch).mockRejectedValueOnce(timeout())
    vi.mocked(failedBeforeAnyBooking).mockReturnValueOnce(true)
    const outcome = await service()({}, 'user-1', 'company-1', { ids: [UUID_A] })
    expect(outcome).toMatchObject({ ok: false, code: 'TRANSIENT_ERROR', http_status: 503, recoverable: true })
  })

  it('uses the operation up when the failure was not before the first row, or not transient', async () => {
    vi.mocked(bokforSkattekontoTransactionsBatch).mockRejectedValueOnce(timeout())
    vi.mocked(failedBeforeAnyBooking).mockReturnValueOnce(false)
    expect(await service()({}, 'user-1', 'company-1', { ids: [UUID_A] })).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_BOOKING_FAILED',
      recoverable: false,
    })

    vi.mocked(bokforSkattekontoTransactionsBatch).mockRejectedValueOnce(
      Object.assign(new Error('column does not exist'), { code: '42703' }),
    )
    vi.mocked(failedBeforeAnyBooking).mockReturnValueOnce(true)
    expect(await service()({}, 'user-1', 'company-1', { ids: [UUID_A] })).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_BOOKING_FAILED',
      recoverable: false,
    })
  })
})

describe('a skattekonto kept outside the books', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
    vi.mocked(bokforSkattekontoTransactionsBatch).mockRejectedValue(skattekontoNotInBooksRefusal())
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('refuses the batch with 409 SKATTEKONTO_NOT_IN_BOOKS in the { error, code } shape', async () => {
    const res = await findRoute().handler(makeRequest({ ids: [UUID_A] }), makeContext())
    expect(res.status).toBe(409)
    const json = (await res.json()) as { error: string; code: string }
    expect(json.code).toBe('SKATTEKONTO_NOT_IN_BOOKS')
    expect(json.error).toMatch(/förs inte i bokföringen/)
  })

  it('answers an approved op with the refusal, not an internal failure', async () => {
    const commit = (skatteverketExtension.services as {
      commitBookSkattekontoRows: (s: unknown, u: string, c: string, p: Record<string, unknown>) => Promise<unknown>
    }).commitBookSkattekontoRows
    const outcome = await commit({}, 'user-1', 'company-1', { ids: [UUID_A] })
    expect(outcome).toMatchObject({ ok: false, code: 'SKATTEKONTO_NOT_IN_BOOKS', http_status: 409, recoverable: false })
  })
})
