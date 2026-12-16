/**
 * The day's ceiling on model reads, proven through the cron route itself:
 * however many runs there are, also two at a time, the model is never asked
 * for more than ASSISTANT_READS_PER_DAY reads in a Swedish day, nor for more
 * than its share for one company.
 *
 * The plan is made the worst it can be: a full run every time, whatever the
 * day has spent, so nothing but the reservation holds the line. The database
 * function is stood in for by its own rules (count and check in one step,
 * refused calls cost nothing); that the real one keeps them under
 * concurrency is tests/pg/external-call-budget.pg.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: vi.fn(() => null) }))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/ai', () => ({ getAiStatus: () => ({ configured: true }) }))
const db = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => db.client }))
const planAssistantReads = vi.hoisted(() => vi.fn())
vi.mock('@/lib/agent/categorize/plan-reads', () => ({ planAssistantReads }))
const model = vi.hoisted(() => vi.fn())
vi.mock('@/lib/agent/categorize/read', () => ({ readTransaction: model, storeRead: vi.fn(async () => undefined) }))

import {
  ASSISTANT_READS_PER_COMPANY_PER_DAY,
  ASSISTANT_READS_PER_DAY,
  type AssistantReadKind,
} from '@/lib/agent/categorize/read-budget'
import { GET } from '../route'

type ReserveArgs = {
  p_cycle_start: string
  p_total_cap: number
  p_subject: string
  p_subject_day_cap: number
}

const pause = () => new Promise<void>((resolve) => setImmediate(resolve))

/** reserve_external_call as the migration writes it, on counters two runs share. */
function budgetDatabase(opts: { fail?: boolean } = {}) {
  const total = new Map<string, number>()
  const subjects = new Map<string, number>()
  const rows = (data: unknown) => {
    const chain: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown) => resolve({ data, error: null }),
      maybeSingle: async () => ({ data: null, error: null }),
    }
    for (const method of ['select', 'eq']) chain[method] = () => chain
    return chain
  }
  return {
    total,
    client: {
      from: () => rows([]),
      rpc: async (_name: string, a: ReserveArgs) => {
        await pause()
        if (opts.fail) return { data: null, error: { message: 'timeout' } }
        const day = (total.get(a.p_cycle_start) ?? 0) + 1
        const key = `${a.p_cycle_start}/${a.p_subject}`
        const subject = (subjects.get(key) ?? 0) + 1
        if (day > a.p_total_cap) return { data: { ok: false, scope: 'total' }, error: null }
        if (subject > a.p_subject_day_cap) return { data: { ok: false, scope: 'subject' }, error: null }
        total.set(a.p_cycle_start, day)
        subjects.set(key, subject)
        return { data: { ok: true, total_calls: day, subject_calls: subject }, error: null }
      },
    },
  }
}

/** Twenty five rows for a run, over `companies` companies. */
const fullRun = (companies: number, kind: AssistantReadKind, prefix = 'co') =>
  Array.from({ length: 25 }, (_, i) => ({
    companyId: `${prefix}-${i % companies}`,
    entityType: 'aktiebolag',
    vatRegistered: true,
    kind,
    tx: { id: `tx-${i}`, company_id: `${prefix}-${i % companies}` },
  }))

let asked: string[] = []
let inFlight = 0
let mostInFlight = 0

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  asked = []
  inFlight = 0
  mostInFlight = 0
  delete process.env.ASSISTANT_READS_MODE
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
  model.mockReset()
  model.mockImplementation(async (_db: unknown, companyId: string, tx: { id: string }) => {
    asked.push(companyId)
    mostInFlight = Math.max(mostInFlight, ++inFlight)
    await pause()
    inFlight--
    return { read: { transaction_id: tx.id, account: '5410', confidence: 0.5, has_underlag: false } }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const run = async () => (await GET(new Request('https://app.accounted.se/api/agent/categorize/cron'))).json()

/** Every half hour of 2026-11-10 in Stockholm, two overlapping runs each time. */
async function overlappingDay(day = 10) {
  for (let tick = 0; tick < 48; tick++) {
    vi.setSystemTime(new Date(Date.UTC(2026, 10, day, -1, 5 + tick * 30)))
    await Promise.all([run(), run()])
  }
}

describe('the daily ceiling on assistant reads', () => {
  it('holds over a day of overlapping runs that each want a full run of receipts', async () => {
    const { client, total } = budgetDatabase()
    db.client = client
    planAssistantReads.mockImplementation(async () => fullRun(25, 'document'))
    await overlappingDay()
    // 2 400 reads were wanted, and the runs did overlap.
    expect(planAssistantReads.mock.calls.length * 25).toBeGreaterThanOrEqual(2400)
    expect(mostInFlight).toBe(2)
    expect(asked).toHaveLength(ASSISTANT_READS_PER_DAY)
    expect(total.get('2026-11-10')).toBe(ASSISTANT_READS_PER_DAY)
  })

  it('opens again the next Swedish day, with a ceiling of its own', async () => {
    const { client } = budgetDatabase()
    db.client = client
    planAssistantReads.mockImplementation(async () => fullRun(25, 'document'))
    await overlappingDay(10)
    await overlappingDay(11)
    expect(asked).toHaveLength(2 * ASSISTANT_READS_PER_DAY)
  })

  it('gives one company no more than its share, also from two runs at once', async () => {
    const { client } = budgetDatabase()
    db.client = client
    planAssistantReads.mockImplementation(async () => fullRun(1, 'document'))
    await overlappingDay()
    expect(asked).toHaveLength(ASSISTANT_READS_PER_COMPANY_PER_DAY)
  })

  it('shares the rows without a receipt out over the day and leaves room for receipts at the end of it', async () => {
    const { client } = budgetDatabase()
    db.client = client
    planAssistantReads.mockImplementation(async () => fullRun(25, 'bank_line'))
    vi.setSystemTime(new Date('2026-11-10T11:00:00Z'))
    await Promise.all([run(), run(), run(), run(), run(), run(), run()])
    expect(asked).toHaveLength(150)
    await overlappingDay()
    expect(asked.length).toBeLessThanOrEqual(300)
    planAssistantReads.mockImplementation(async () => fullRun(25, 'document', 'with-receipt'))
    const body = await run()
    expect(body).toMatchObject({ planned: 25, succeeded: 25, refused: 0 })
  })

  it('counts a read that failed: what was asked of the model is spent', async () => {
    const { client } = budgetDatabase()
    db.client = client
    planAssistantReads.mockImplementation(async () => fullRun(25, 'document'))
    model.mockImplementation(async (_db: unknown, companyId: string) => {
      asked.push(companyId)
      throw new Error('model down')
    })
    await overlappingDay()
    expect(asked).toHaveLength(ASSISTANT_READS_PER_DAY)
  })

  it('asks the model nothing when the count cannot be reached', async () => {
    db.client = budgetDatabase({ fail: true }).client
    planAssistantReads.mockImplementation(async () => fullRun(25, 'document'))
    vi.setSystemTime(new Date('2026-11-10T11:00:00Z'))
    expect(await run()).toMatchObject({ planned: 25, succeeded: 0, failed: 25 })
    expect(model).not.toHaveBeenCalled()
  })

  it('leaves a self-hosted installation the volume it has: every run reads what it planned, and nothing is counted', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    // A count that cannot be reached: it is never asked for.
    const { client, total } = budgetDatabase({ fail: true })
    db.client = client
    planAssistantReads.mockImplementation(async () => fullRun(1, 'bank_line'))
    await overlappingDay()
    expect(asked).toHaveLength(48 * 2 * 25)
    expect(total.size).toBe(0)
  })
})
