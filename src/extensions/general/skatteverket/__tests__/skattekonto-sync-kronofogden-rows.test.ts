/**
 * Kronofogden-only rows in Skatteverket's transaktioner answer: a carried-out
 * row with an amount at Kronofogden and none at Skatteverket ("Inbetalt till
 * KFM", kostnadsränta charged at Kronofogden). The sync used to skip them as
 * rows missing beloppSkatteverket and keep them only in the skipped-row trace;
 * it now stores them with status 'kronofogden' (0 kr at Skatteverket), apart
 * from Skatteverket's rows, so nothing that reads Skatteverket's side (the AGI
 * settlement, the booked count, the synced event) sees them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const getSaldoMock = vi.fn()
const getTransaktionerMock = vi.fn()
vi.mock('../lib/skattekonto-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/skattekonto-client')>()),
  getSaldo: (...args: unknown[]) => getSaldoMock(...args),
  getTransaktioner: (...args: unknown[]) => getTransaktionerMock(...args),
}))

const settleMock = vi.fn().mockResolvedValue(undefined)
vi.mock('../lib/agi-tax-settlement', () => ({
  settleAgiTaxPayments: (...args: unknown[]) => settleMock(...args),
}))

const warnMock = vi.fn()
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: (...args: unknown[]) => warnMock(...args),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

import { syncSkattekonto, SKATTEKONTO_SKIPPED_ROWS_KEY } from '../lib/skattekonto-sync'
import type { ExtensionContext } from '@/lib/extensions/types'

const settingsSetMock = vi.fn().mockResolvedValue(undefined)

function makeCtx(previousTrace: unknown = null): ExtensionContext {
  return {
    supabase,
    companyId: 'company-1',
    userId: 'user-1',
    settings: {
      get: vi.fn((key: string) => Promise.resolve(key === SKATTEKONTO_SKIPPED_ROWS_KEY ? previousTrace : null)),
      set: settingsSetMock,
      clear: vi.fn().mockResolvedValue(undefined),
    },
    emit: vi.fn().mockResolvedValue(undefined),
  } as unknown as ExtensionContext
}

function traceWrites(): Array<{ rows: Array<{ row: { transaktionsidentitet: number | null } }> }> {
  return settingsSetMock.mock.calls.filter(([key]) => key === SKATTEKONTO_SKIPPED_ROWS_KEY).map(([, value]) => value)
}

const SALDO = {
  nastaAvstamningsdatum: '2026-09-05',
  senastUppdaterad: '2026-08-17',
  informationstext: [],
  saldoSkatteverket: 1000,
  saldoKronofogden: -1200,
  rantaSkatteverket: 0,
  rantaKronofogden: 0,
  ocrNummer: '1234567897',
}

const SKV_ROW = {
  transaktionsidentitet: 9001,
  transaktionsdatum: '2026-07-13',
  ranteberakningsdatum: '2026-07-13',
  transaktionstext: 'Inbetalning bokförd 260713',
  beloppSkatteverket: 2000,
  beloppKronofogden: 0,
}

/** Paid at Kronofogden: Skatteverket's answer leaves beloppSkatteverket out. */
const KFM_PAYMENT = {
  transaktionsidentitet: 9101,
  transaktionsdatum: '2026-07-20',
  ranteberakningsdatum: null,
  transaktionstext: 'Inbetalt till KFM',
  beloppSkatteverket: undefined as unknown as number,
  beloppKronofogden: 800,
}

/** Kostnadsränta charged at Kronofogden. */
const KFM_INTEREST = {
  transaktionsidentitet: 9102,
  transaktionsdatum: '2026-07-31',
  ranteberakningsdatum: null,
  transaktionstext: 'Kostnadsränta',
  beloppSkatteverket: null as unknown as number,
  beloppKronofogden: -35,
}

/** A queued answer for each read and write the sync makes before the Kronofogden rows. */
function enqueueSkatteverketSide(withSkvRow: boolean) {
  enqueue({ data: { org_number: '556677-8899', entity_type: 'aktiebolag' } }) // company_settings
  enqueue({ data: [] }) // fiscal_periods
  if (!withSkvRow) return
  enqueue({ data: [] }) // existing dedup_key lookup
  enqueue({ data: [] }) // takeover candidate scan
  enqueue({ data: null }) // upsert of Skatteverket's rows
}

describe('syncSkattekonto: Kronofogden-only rows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    reset()
    getSaldoMock.mockResolvedValue(SALDO)
    settingsSetMock.mockResolvedValue(undefined)
  })

  it('stores them with status kronofogden and 0 kr at Skatteverket, apart from Skatteverket\'s rows', async () => {
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [SKV_ROW, KFM_PAYMENT, KFM_INTEREST],
      kommandeTransaktioner: [],
    })
    enqueueSkatteverketSide(true)
    enqueue({ data: [] }) // stored keys of the Kronofogden rows
    enqueue({ data: [{ id: 'row-payment' }] }) // upsert of the payment: inserted
    enqueue({ data: [{ id: 'row-interest' }] }) // upsert of the interest: inserted

    const ctx = makeCtx()
    const result = await syncSkattekonto(ctx)

    expect(result).toMatchObject({ booked: 1, upcoming: 0, skipped: 0, kronofogden: 2 })

    const upserts = findCalls('skattekonto_transactions', 'upsert')
    expect(upserts).toHaveLength(3)
    // Skatteverket's rows: the Kronofogden rows are not among them.
    expect((upserts[0][0] as Array<{ dedup_key: string; status: string }>).map(r => [r.dedup_key, r.status])).toEqual([
      ['id:9001', 'booked'],
    ])
    expect(upserts[1][0]).toEqual(
      expect.objectContaining({
        company_id: 'company-1',
        dedup_key: 'id:9101',
        transaktionsidentitet: 9101,
        transaktionstext: 'Inbetalt till KFM',
        status: 'kronofogden',
        belopp_skatteverket: 0,
        belopp_kronofogden: 800,
        source: 'api',
      }),
    )
    expect(upserts[2][0]).toEqual(
      expect.objectContaining({
        dedup_key: 'id:9102',
        status: 'kronofogden',
        belopp_skatteverket: 0,
        belopp_kronofogden: -35,
      }),
    )
    // Never overwrites: a row another sync stored meanwhile keeps what it holds.
    expect(upserts[1][1]).toEqual({ onConflict: 'company_id,dedup_key', ignoreDuplicates: true })

    // The AGI settlement and the synced event read Skatteverket's rows only.
    const settledRows = settleMock.mock.calls[0][2] as Array<{ dedup_key: string }>
    expect(settledRows.map(r => r.dedup_key)).toEqual(['id:9001'])
    const synced = (ctx.emit as ReturnType<typeof vi.fn>).mock.calls.find(
      c => (c[0] as { type: string }).type === 'skattekonto.synced',
    )
    expect((synced?.[0] as { payload: { booked: number } }).payload.booked).toBe(1)

    // Nothing is skipped, so the hourly warning stays quiet and the trace is empty.
    expect(warnMock).not.toHaveBeenCalled()
    expect(traceWrites()).toEqual([expect.objectContaining({ rows: [] })])
  })

  it('takes rows the trace held out of it once they are stored', async () => {
    const previousTrace = {
      updatedAt: '2026-08-01T00:00:00.000Z',
      rows: [KFM_PAYMENT, KFM_INTEREST].map(row => ({
        status: 'booked',
        missing: ['beloppSkatteverket'],
        row,
        firstSeenAt: '2026-08-01T00:00:00.000Z',
        lastSeenAt: '2026-08-01T00:00:00.000Z',
      })),
    }
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [KFM_PAYMENT, KFM_INTEREST],
      kommandeTransaktioner: [],
    })
    enqueueSkatteverketSide(false)
    enqueue({ data: [] }) // stored keys of the Kronofogden rows
    enqueue({ data: [{ id: 'row-payment' }] }) // upsert of the payment: inserted
    enqueue({ data: [{ id: 'row-interest' }] }) // upsert of the interest: inserted

    const result = await syncSkattekonto(makeCtx(previousTrace))

    expect(result).toMatchObject({ skipped: 0, kronofogden: 2 })
    const writes = traceWrites()
    // Kept until the rows are stored, then gone.
    expect(writes).toHaveLength(2)
    expect(writes[0].rows).toHaveLength(2)
    expect(writes[1].rows).toEqual([])
  })

  it('keeps them in the trace, counted as skipped, when the store is refused, and the sync goes on', async () => {
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [SKV_ROW, KFM_PAYMENT],
      kommandeTransaktioner: [],
    })
    enqueueSkatteverketSide(true)
    enqueue({ data: [] }) // stored keys of the Kronofogden rows
    // A database without the status yet.
    enqueue({ error: { code: '23514', message: 'violates check constraint "skattekonto_transactions_status_check"' } })

    const result = await syncSkattekonto(makeCtx())

    expect(result).toMatchObject({ booked: 1, skipped: 1, kronofogden: 0 })
    expect(warnMock).toHaveBeenCalledWith(
      'kronofogden rows not stored; kept in the skipped-row trace',
      expect.objectContaining({ companyId: 'company-1', rows: 1 }),
    )
    const writes = traceWrites()
    expect(writes[writes.length - 1].rows).toEqual([
      expect.objectContaining({ status: 'booked', missing: ['beloppSkatteverket'], row: KFM_PAYMENT }),
    ])
  })

  it('writes a row already stored as one no more, and counts it stored', async () => {
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [KFM_PAYMENT, KFM_INTEREST],
      kommandeTransaktioner: [],
    })
    enqueueSkatteverketSide(false)
    enqueue({ data: [{ dedup_key: 'id:9101', status: 'kronofogden' }] }) // stored keys of the Kronofogden rows
    enqueue({ data: [{ id: 'row-interest' }] }) // upsert of the interest, the one not stored yet

    const result = await syncSkattekonto(makeCtx())

    expect(result).toMatchObject({ skipped: 0, kronofogden: 2 })
    const upserts = findCalls('skattekonto_transactions', 'upsert')
    expect(upserts.map(u => (u[0] as { dedup_key: string }).dedup_key)).toEqual(['id:9102'])
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('counts a row another sync took the key of meanwhile as not stored, and keeps it in the trace', async () => {
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [KFM_PAYMENT],
      kommandeTransaktioner: [],
    })
    enqueueSkatteverketSide(false)
    enqueue({ data: [] }) // stored keys of the Kronofogden rows: none yet
    enqueue({ data: [] }) // upsert of the payment: ON CONFLICT DO NOTHING, nothing inserted

    const result = await syncSkattekonto(makeCtx())

    expect(result).toMatchObject({ skipped: 1, kronofogden: 0 })
    const writes = traceWrites()
    expect(writes[writes.length - 1].rows).toEqual([
      expect.objectContaining({ status: 'booked', missing: ['beloppSkatteverket'], row: KFM_PAYMENT }),
    ])
  })

  it('leaves a row the table holds on Skatteverket\'s side alone', async () => {
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [KFM_PAYMENT],
      kommandeTransaktioner: [],
    })
    enqueueSkatteverketSide(false)
    enqueue({ data: [{ dedup_key: 'id:9101', status: 'booked' }] }) // stored keys of the Kronofogden rows

    const result = await syncSkattekonto(makeCtx())

    expect(result).toMatchObject({ skipped: 1, kronofogden: 0 })
    expect(findCalls('skattekonto_transactions', 'upsert')).toHaveLength(0)
  })

  it('still skips a row with no amount at either side, and a kommande row with an amount at Kronofogden only', async () => {
    const noAmounts = { ...KFM_PAYMENT, transaktionsidentitet: 9103, beloppKronofogden: null }
    const kommandeKfm = {
      transaktionsidentitet: null,
      transaktionsdatum: '2026-09-12',
      forfallodatum: '2026-09-12',
      ranteberakningsdatum: null,
      transaktionstext: 'Kostnadsränta',
      beloppSkatteverket: undefined as unknown as number,
      beloppKronofogden: -40,
    }
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [noAmounts],
      kommandeTransaktioner: [kommandeKfm],
    })
    enqueueSkatteverketSide(false)

    const result = await syncSkattekonto(makeCtx())

    expect(result).toMatchObject({ booked: 0, upcoming: 0, skipped: 2, kronofogden: 0 })
    expect(findCalls('skattekonto_transactions', 'upsert')).toHaveLength(0)
    expect(warnMock).toHaveBeenCalledWith(
      'skipped transaktioner rows missing required fields',
      expect.objectContaining({ skipped: 2 }),
    )
  })
})
