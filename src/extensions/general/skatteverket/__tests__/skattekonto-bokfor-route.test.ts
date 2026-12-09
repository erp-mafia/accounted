import { describe, it, expect, vi, beforeEach } from 'vitest'

// The route delegates to the booking function: stub it so these tests cover
// the route's parsing, override flag and error-to-status mapping only (the
// guard itself is covered in skattekonto-booking-batch.test.ts and the search
// in skattekonto-match-twins.test.ts).
vi.mock('../lib/skattekonto-booking', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/skattekonto-booking')>()
  return {
    ...actual,
    bokforSkattekontoTransaction: vi.fn(),
  }
})

import { skatteverketExtension } from '../index'
import {
  bokforSkattekontoTransaction,
  SkattekontoBookingError,
} from '../lib/skattekonto-booking'
import type { ExtensionContext } from '@/lib/extensions/types'
import type { SkattekontoLedgerTwin } from '@/types/skatteverket'
import { testRoutes } from '@/tests/helpers'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'
import { REFUSAL_SAMPLES } from '@/lib/bookkeeping/__tests__/refusal-samples'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const ROUTE_PATH = '/skattekonto/transaktioner/:id/bokfor'
const ROW_ID = '11111111-1111-4111-8111-111111111111'

const TWIN: SkattekontoLedgerTwin = {
  journal_entry_id: 'je-185',
  voucher_series: 'A',
  voucher_number: 185,
  entry_date: '2026-01-15',
  description: 'Kostnadsränta',
  status: 'posted',
}

function findRoute() {
  const route = testRoutes(skatteverketExtension).find(
    (r) => r.method === 'POST' && r.path === ROUTE_PATH,
  )
  if (!route) throw new Error('bokfor route not registered')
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

/** The dispatcher hands the :id path param over as `_id`. */
function makeRequest(body?: unknown, id: string | null = ROW_ID): Request {
  const url = new URL('http://localhost/api/extensions/ext/skatteverket/skattekonto/transaktioner/x/bokfor')
  if (id) url.searchParams.set('_id', id)
  return new Request(url.toString(), {
    method: 'POST',
    ...(body === undefined
      ? {}
      : {
          headers: { 'Content-Type': 'application/json' },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
  })
}

describe('POST /skattekonto/transaktioner/:id/bokfor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 500 without an extension context (the dispatcher authenticates first)', async () => {
    const res = await findRoute().handler(makeRequest())
    expect(res.status).toBe(500)
    expect(vi.mocked(bokforSkattekontoTransaction)).not.toHaveBeenCalled()
  })

  it('rejects a missing id with 400', async () => {
    const res = await findRoute().handler(makeRequest(undefined, null), makeContext())
    expect(res.status).toBe(400)
  })

  it('rejects invalid JSON with 400', async () => {
    const res = await findRoute().handler(makeRequest('not json{'), makeContext())
    expect(res.status).toBe(400)
    expect(vi.mocked(bokforSkattekontoTransaction)).not.toHaveBeenCalled()
  })

  it('rejects a non-boolean allow_duplicate with 400', async () => {
    const res = await findRoute().handler(makeRequest({ allow_duplicate: 'yes' }), makeContext())
    expect(res.status).toBe(400)
    expect(vi.mocked(bokforSkattekontoTransaction)).not.toHaveBeenCalled()
  })

  it('maps TRANSACTION_NOT_FOUND to 404', async () => {
    vi.mocked(bokforSkattekontoTransaction).mockRejectedValue(
      new SkattekontoBookingError('Skattekonto-transaktionen hittades inte.', 'TRANSACTION_NOT_FOUND'),
    )
    const res = await findRoute().handler(makeRequest(), makeContext())
    expect(res.status).toBe(404)
  })

  // The booking names a lock the engine refused (a locked period, the lock
  // date) PERIOD_LOCKED: the door answers 423 with the code and its sentence.
  it('maps PERIOD_LOCKED to 423 with the code and the Swedish sentence', async () => {
    const sentence = 'Datumet 2026-01-15 ligger i en låst räkenskapsperiod. Lås upp perioden eller hoppa över raden.'
    vi.mocked(bokforSkattekontoTransaction).mockRejectedValue(new SkattekontoBookingError(sentence, 'PERIOD_LOCKED'))
    const res = await findRoute().handler(makeRequest(), makeContext())
    expect(res.status).toBe(423)
    expect(await res.json()).toEqual({ error: sentence, code: 'PERIOD_LOCKED' })
  })

  // The booking named a counter account that is not active in the company's
  // chart. The engine refuses that by name (ACCOUNTS_NOT_IN_CHART, 400), but
  // the door knew only its own booking errors: the refusal fell to the
  // extension's last resort, which answered 500 without a code and logged a
  // Skatteverket API error. The sentence was the engine's own; the status
  // called it a server failure, for something the person settles by
  // activating the account.
  it('answers an account that is not active in the chart with the engine\'s own 400 and code, naming the account', async () => {
    vi.mocked(bokforSkattekontoTransaction).mockRejectedValue(new AccountsNotInChartError(['2512']))

    const res = await findRoute().handler(makeRequest(), makeContext())

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: 'Följande konton behöver aktiveras: 2512',
      code: 'ACCOUNTS_NOT_IN_CHART',
      details: { account_numbers: ['2512'] },
    })
  })

  // The same holds for every typed error of the bookkeeping engine: its code,
  // the status the registry gives the code, its own Swedish sentence and its
  // details, in the { error, code } shape the panels read.
  it.each(REFUSAL_SAMPLES.map((sample) => [`${sample.error.name} (${sample.error.code})`, sample] as const))(
    'answers %s with its code and registry status, not a 500 without a code',
    async (_label, { error, details }) => {
      vi.mocked(bokforSkattekontoTransaction).mockRejectedValue(error)

      const res = await findRoute().handler(makeRequest(), makeContext())
      const body = (await res.json()) as { error: string; code?: string; details?: unknown }

      expect(body.code).toBe(error.code)
      expect(res.status).toBe(getErrorEntry(error.code)?.httpStatus)
      expect(body.error).toBe(getErrorMessage(error))
      expect(body.details).toEqual(details)
    },
  )

  it('creates the draft with the guard on when there is no body (the historical call)', async () => {
    vi.mocked(bokforSkattekontoTransaction).mockResolvedValue({ id: 'je-draft-1' } as never)
    const ctx = makeContext()
    const res = await findRoute().handler(makeRequest(), ctx)
    expect(res.status).toBe(200)
    expect((await res.json()).data.entry.id).toBe('je-draft-1')
    expect(vi.mocked(bokforSkattekontoTransaction)).toHaveBeenCalledWith(
      ctx.supabase,
      'company-1',
      'user-1',
      ROW_ID,
      undefined,
      {},
    )
  })

  it('answers LEDGER_TWIN_EXISTS with 409, the Swedish reason and the twins', async () => {
    vi.mocked(bokforSkattekontoTransaction).mockRejectedValue(
      new SkattekontoBookingError('Händelsen finns redan i bokföringen.', 'LEDGER_TWIN_EXISTS', [TWIN]),
    )
    const res = await findRoute().handler(makeRequest(), makeContext())
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'Händelsen finns redan i bokföringen.',
      code: 'LEDGER_TWIN_EXISTS',
      ledger_twins: [TWIN],
    })
  })

  it('passes allow_duplicate: true with its reason through as the override', async () => {
    vi.mocked(bokforSkattekontoTransaction).mockResolvedValue({ id: 'je-draft-2' } as never)
    const res = await findRoute().handler(
      makeRequest({ allow_duplicate: true, duplicate_reason: ' Räntan debiterades två gånger ' }),
      makeContext(),
    )
    expect(res.status).toBe(200)
    expect(vi.mocked(bokforSkattekontoTransaction).mock.calls[0][5]).toEqual({
      duplicateReason: 'Räntan debiterades två gånger',
    })
  })

  it('refuses allow_duplicate without a reason with 400: the override needs one', async () => {
    const res = await findRoute().handler(makeRequest({ allow_duplicate: true }), makeContext())
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain('duplicate_reason')
    expect(vi.mocked(bokforSkattekontoTransaction)).not.toHaveBeenCalled()
  })

  it('rejects a non-string or too long duplicate_reason with 400', async () => {
    for (const duplicate_reason of [42, 'x'.repeat(501)]) {
      const res = await findRoute().handler(makeRequest({ allow_duplicate: true, duplicate_reason }), makeContext())
      expect(res.status).toBe(400)
    }
    expect(vi.mocked(bokforSkattekontoTransaction)).not.toHaveBeenCalled()
  })

  it('answers LEDGER_COVER_EXISTS for a planned row with 409 and its one verifikat', async () => {
    const cover = {
      account_number: '1630',
      through_date: '2027-03-26',
      kind: 'planned_link' as const,
      event_count: 2,
      event_total: -5100,
      event_ids: [ROW_ID, 'other-row'],
      entries: [{ ...TWIN, open_amount: -5100 }],
      entry_count: 1,
    }
    vi.mocked(bokforSkattekontoTransaction).mockRejectedValue(
      new SkattekontoBookingError('Händelsen finns redan i bokföringen.', 'LEDGER_COVER_EXISTS', undefined, cover),
    )
    const res = await findRoute().handler(makeRequest(), makeContext())
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'LEDGER_COVER_EXISTS', ledger_cover: cover })
  })

  it('answers LEDGER_DIRECT_EXISTS with 409 and the bank verifikat that already book the event (PH 171)', async () => {
    const holder: SkattekontoLedgerTwin = { ...TWIN, journal_entry_id: 'je-14', voucher_number: 14, description: 'Avstämning skattekonto' }
    vi.mocked(bokforSkattekontoTransaction).mockRejectedValue(
      new SkattekontoBookingError('Händelsen finns redan i bokföringen utan skattekontot.', 'LEDGER_DIRECT_EXISTS', undefined, undefined, [holder]),
    )
    const res = await findRoute().handler(makeRequest(), makeContext())
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json).toMatchObject({ code: 'LEDGER_DIRECT_EXISTS', ledger_direct: [holder] })
    expect(json).not.toHaveProperty('ledger_twins')
    expect(json).not.toHaveProperty('ledger_cover')
  })
})
