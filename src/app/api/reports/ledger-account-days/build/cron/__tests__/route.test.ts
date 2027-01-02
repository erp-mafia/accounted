import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCronRequest } from '@/tests/helpers'

const rpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => ({ rpc }) }))

// The run's warn/error lines (accounted#115): only those two levels are
// swapped, every other export of the logger stays real.
const { logWarn, logError } = vi.hoisted(() => ({ logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base?: Parameters<typeof actual.createLogger>[1]) => ({
      ...actual.createLogger(module, base),
      warn: logWarn,
      error: logError,
    }),
  }
})

// The fill's pauses advance the faked clock instead of waiting.
const { sleep } = vi.hoisted(() => ({ sleep: vi.fn() }))
vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  sleep,
}))

import { GET } from '../route'

const PATH = '/api/reports/ledger-account-days/build/cron'

/** A pending company of `entries` verifikat (small unless said). */
type Pending = string | [string, number]

type FillState = 'more' | 'listed' | 'unexplained' | 'unbuilt'

/**
 * pending (then unfolded) answer the given batches in turn, then nothing. A
 * fill answers each company's `sums.answers` in turn, then 'listed'.
 */
function serve(
  batches: Pending[][],
  errors: Record<string, { code: string; message: string }> = {},
  unfoldedBatches: string[][] = [],
  tagsets: { pending?: string[][]; unfolded?: string[][]; missing?: boolean } = {},
  sums: { pending?: string[][]; missing?: boolean; answers?: Record<string, FillState[]> } = {},
) {
  const pending = batches.map((batch) =>
    batch.map((p) => (typeof p === 'string' ? { company_id: p, entry_count: 100 } : { company_id: p[0], entry_count: p[1] })),
  )
  const unfolded = [...unfoldedBatches]
  const tagsetPending = [...(tagsets.pending ?? [])]
  const tagsetUnfolded = [...(tagsets.unfolded ?? [])]
  const sumsPending = [...(sums.pending ?? [])]
  const fillAnswers = new Map(Object.entries(sums.answers ?? {}).map(([id, states]) => [id, [...states]]))
  rpc.mockImplementation(async (fn: string, args: { p_company_id?: string }) => {
    if (fn === 'ledger_account_days_pending') return { data: pending.shift() ?? [], error: null }
    if (fn === 'ledger_account_days_unfolded') return { data: unfolded.shift() ?? [], error: null }
    if (fn === 'ledger_tagset_days_pending' || fn === 'ledger_tagset_days_unfolded') {
      // Before the migration reaches the database: PostgREST knows no such function.
      if (tagsets.missing) return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}` } }
      return { data: (fn === 'ledger_tagset_days_pending' ? tagsetPending : tagsetUnfolded).shift() ?? [], error: null }
    }
    if (fn === 'ledger_entry_sums_pending') {
      if (sums.missing) return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}` } }
      return { data: sumsPending.shift() ?? [], error: null }
    }
    if (
      fn === 'build_ledger_account_days' ||
      fn === 'compact_ledger_account_days' ||
      fn === 'build_ledger_tagset_days' ||
      fn === 'compact_ledger_tagset_days'
    ) {
      const error = errors[`${fn}:${args.p_company_id ?? ''}`]
      return error ? { data: null, error } : { data: 12, error: null }
    }
    if (fn === 'fill_ledger_entry_sums') {
      const error = errors[`${fn}:${args.p_company_id ?? ''}`]
      if (error) return { data: null, error }
      const state = fillAnswers.get(args.p_company_id ?? '')?.shift() ?? 'listed'
      return { data: { state, rows: state === 'unbuilt' ? 0 : 7 }, error: null }
    }
    return { data: null, error: { message: `unexpected rpc ${fn}` } }
  })
}

describe('GET /api/reports/ledger-account-days/build/cron', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('CRON_SECRET', 'cron-secret')
    // Midday in Stockholm unless a test says otherwise.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-23T10:00:00Z'))
    sleep.mockImplementation(async (ms: number) => {
      vi.setSystemTime(new Date(Date.now() + ms))
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns 401 without the cron secret', async () => {
    const response = await GET(createCronRequest(PATH, 'Bearer wrong'))
    expect(response.status).toBe(401)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('builds every pending company, one call each, until none is left', async () => {
    serve([['c1', 'c2'], ['c3']])
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: { built: 3, compacted: 0, skipped: 0, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 } })
    const builds = rpc.mock.calls.filter(([fn]) => fn === 'build_ledger_account_days').map(([, args]) => args)
    expect(builds).toEqual([{ p_company_id: 'c1' }, { p_company_id: 'c2' }, { p_company_id: 'c3' }])
  })

  it('skips a company whose build fails (a lock wait that timed out) and does not retry it in the same run', async () => {
    // The failed company is still pending, so the next pending read returns it again.
    serve([['c1', 'c2'], ['c2']], {
      'build_ledger_account_days:c2': { code: '55P03', message: 'canceling statement due to lock timeout' },
    })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: { built: 1, compacted: 0, skipped: 1, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 } })
    const builds = rpc.mock.calls.filter(([fn]) => fn === 'build_ledger_account_days')
    expect(builds).toHaveLength(2)
    // The next run fixes a lock wait by itself: a warning, not an error.
    expect(logWarn).toHaveBeenCalledWith('ledger_account_days build skipped', { companyId: 'c2', code: '55P03' })
    expect(logError).not.toHaveBeenCalled()
  })

  it('logs a build that fails for any other reason as an error: it fails the same way every run (accounted#115)', async () => {
    serve([['c1', 'c2'], ['c2']], {
      'build_ledger_account_days:c2': { code: '57014', message: 'canceling statement due to statement timeout' },
    })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({ data: { built: 1, compacted: 0, skipped: 1, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 } })
    expect(logError).toHaveBeenCalledWith('ledger_account_days build failed', {
      companyId: 'c2',
      code: '57014',
      reason: 'canceling statement due to statement timeout',
    })
    expect(logWarn).not.toHaveBeenCalledWith('ledger_account_days build skipped', expect.anything())
  })

  it('leaves a large company for the night: its postings wait for its build', async () => {
    serve([['c1', ['big1', 60_000], ['big2', 150_000]]])
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({ data: { built: 1, compacted: 0, skipped: 0, deferred: 2, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 } })
    const builds = rpc.mock.calls.filter(([fn]) => fn === 'build_ledger_account_days').map(([, args]) => args)
    expect(builds).toEqual([{ p_company_id: 'c1' }])
  })

  it('builds a large company between midnight and 05:00 Stockholm time', async () => {
    // 02:30 in Stockholm (CEST).
    vi.setSystemTime(new Date('2026-10-23T00:30:00Z'))
    serve([[['big1', 60_000]]])
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({ data: { built: 1, compacted: 0, skipped: 0, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 } })
  })

  it('folds the slot rows of every company that has them', async () => {
    serve([], {}, [['c7', 'c8']])
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({ data: { built: 0, compacted: 2, skipped: 0, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 } })
    const compactions = rpc.mock.calls.filter(([fn]) => fn === 'compact_ledger_account_days').map(([, args]) => args)
    expect(compactions).toEqual([{ p_company_id: 'c7' }, { p_company_id: 'c8' }])
  })

  it('does nothing when every company is built and folded', async () => {
    serve([])
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({ data: { built: 0, compacted: 0, skipped: 0, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 } })
    // Four listings: pending and unfolded, for the summaries and the tag sets.
    expect(rpc).toHaveBeenCalledTimes(4)
  })

  it('builds the tag sets of every listed company once, then folds their slots', async () => {
    serve([], {}, [], { pending: [['c1', 'c2'], ['c3']], unfolded: [['c2']] })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({
      data: { built: 0, compacted: 0, skipped: 0, deferred: 0, tagsets_built: 3, tagsets_compacted: 1, sums_filled: 0 },
    })
    const calls = rpc.mock.calls
      .filter(([fn]) => fn === 'build_ledger_tagset_days' || fn === 'compact_ledger_tagset_days')
      .map(([fn, args]) => [fn, args.p_company_id])
    expect(calls).toEqual([
      ['build_ledger_tagset_days', 'c1'],
      ['build_ledger_tagset_days', 'c2'],
      ['build_ledger_tagset_days', 'c3'],
      ['compact_ledger_tagset_days', 'c2'],
    ])
  })

  it('skips a tag set build that fails without failing the run', async () => {
    serve([], { 'build_ledger_tagset_days:c2': { code: '55P03', message: 'lock timeout' } }, [], { pending: [['c1', 'c2'], ['c2']] })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({
      data: { built: 0, compacted: 0, skipped: 1, deferred: 0, tagsets_built: 1, tagsets_compacted: 0, sums_filled: 0 },
    })
  })

  it('logs a tag set step that fails for any other reason than a lock wait as an error, like the other steps', async () => {
    serve(
      [],
      {
        'build_ledger_tagset_days:c2': { code: '57014', message: 'canceling statement due to statement timeout' },
        'compact_ledger_tagset_days:c3': { code: '55P03', message: 'lock timeout' },
      },
      [],
      { pending: [['c2'], ['c2']], unfolded: [['c3'], ['c3']] },
    )
    await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(logError).toHaveBeenCalledWith('ledger_tagset_days build failed', {
      companyId: 'c2',
      code: '57014',
      reason: 'canceling statement due to statement timeout',
    })
    expect(logWarn).toHaveBeenCalledWith('ledger_tagset_days compaction skipped', { companyId: 'c3', code: '55P03' })
    expect(logError).toHaveBeenCalledTimes(1)
  })

  it('fills the locator sums of every listed company at night, a thousand verifikat a call', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'))
    serve([], {}, [], {}, { pending: [['c1', 'c2'], ['c3']] })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({
      data: { built: 0, compacted: 0, skipped: 0, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 3 },
    })
    const calls = rpc.mock.calls.filter(([fn]) => fn === 'fill_ledger_entry_sums').map(([, args]) => args)
    expect(calls).toEqual([
      { p_company_id: 'c1', p_limit: 1000 },
      { p_company_id: 'c2', p_limit: 1000 },
      { p_company_id: 'c3', p_limit: 1000 },
    ])
  })

  it('goes on with a company call by call until it is listed, pausing at least as long as the last call', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'))
    serve([], {}, [], {}, { pending: [['c1', 'c2']], answers: { c1: ['more', 'more', 'listed'] } })
    const served = rpc.getMockImplementation()!
    let fills = 0
    rpc.mockImplementation(async (fn: string, args: { p_company_id?: string }) => {
      // The second call takes 2 s: the pause after it is 2 s, not 0.05.
      if (fn === 'fill_ledger_entry_sums' && ++fills === 2) vi.setSystemTime(new Date(Date.now() + 2_000))
      return served(fn, args)
    })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect((await response.json()).data).toMatchObject({ sums_filled: 2, skipped: 0 })
    const calls = rpc.mock.calls.filter(([fn]) => fn === 'fill_ledger_entry_sums').map(([, args]) => args.p_company_id)
    expect(calls).toEqual(['c1', 'c1', 'c1', 'c2'])
    // A pause before every call but the first.
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([50, 2_000, 50])
  })

  it('fills small companies for as long as the run has time, each costing its own call and pause', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'))
    const ids = Array.from({ length: 200 }, (_, i) => `c${i + 1}`)
    serve([], {}, [], {}, { pending: [ids] })
    const served = rpc.getMockImplementation()!
    rpc.mockImplementation(async (fn: string, args: { p_company_id?: string }) => {
      if (fn === 'fill_ledger_entry_sums') vi.setSystemTime(new Date(Date.now() + 10))
      return served(fn, args)
    })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect((await response.json()).data.sums_filled).toBe(200)
  })

  it('keeps the database busy for at most half of the run with a large company', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'))
    serve([], {}, [], {}, { pending: [['c1', 'c2']], answers: { c1: Array<FillState>(30).fill('more') } })
    const served = rpc.getMockImplementation()!
    rpc.mockImplementation(async (fn: string, args: { p_company_id?: string }) => {
      if (fn === 'fill_ledger_entry_sums') vi.setSystemTime(new Date(Date.now() + 1_000))
      return served(fn, args)
    })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect((await response.json()).data.sums_filled).toBe(0)
    // A second's call, a second's pause: the thirteenth starts at 24 s.
    const calls = rpc.mock.calls.filter(([fn]) => fn === 'fill_ledger_entry_sums').map(([, args]) => args.p_company_id)
    expect(calls).toEqual(Array(13).fill('c1'))
  })

  /** A night's first twenty runs, each ten minutes after the one before. */
  const NIGHT = Array.from({ length: 20 }, (_, run) => new Date(Date.parse('2026-10-22T22:00:00Z') + run * 600_000))

  it('starts every other run with the largest company, and the runs between spread over the rest', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `c${i}`)
    const starts: number[] = []
    for (const now of NIGHT) {
      vi.clearAllMocks()
      vi.setSystemTime(now)
      serve([], {}, [], {}, { pending: [ids] })
      await GET(createCronRequest(PATH, 'Bearer cron-secret'))
      const calls = rpc.mock.calls.filter(([fn]) => fn === 'fill_ledger_entry_sums').map(([, args]) => Number(args.p_company_id.slice(1)))
      // Down the list from there, then from the top: every company once.
      expect(calls).toEqual([...ids.keys()].map((i) => (calls[0] + i) % ids.length))
      starts.push(calls[0])
    }
    expect(starts.filter((_, run) => run % 2 === 0)).toEqual(Array(10).fill(0))
    // Ten runs over a hundred companies: nowhere more than twenty in a row without a start.
    const between = [0, ...starts.filter((_, run) => run % 2 === 1).sort((a, b) => a - b), 101]
    expect(between.slice(1).every((start, i) => start > between[i] && start - between[i] <= 20)).toBe(true)
  })

  it('fills every other company though the sixty largest cannot be, and stops a run after twenty failures', async () => {
    const ids = [...Array.from({ length: 60 }, (_, i) => `stuck${i}`), ...Array.from({ length: 40 }, (_, i) => `c${i}`)]
    const filled = new Set<string>()
    rpc.mockImplementation(async (fn: string, args: { p_company_id?: string }) => {
      if (fn === 'ledger_entry_sums_pending') return { data: ids.filter((id) => !filled.has(id)), error: null }
      if (fn !== 'fill_ledger_entry_sums') return { data: [], error: null }
      vi.setSystemTime(new Date(Date.now() + 300))
      const companyId = args.p_company_id!
      if (companyId.startsWith('stuck')) return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
      filled.add(companyId)
      return { data: { state: 'listed', rows: 7 }, error: null }
    })
    for (const now of NIGHT) {
      logError.mockClear()
      vi.setSystemTime(now)
      const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
      expect(response.status).toBe(200)
      expect(logError.mock.calls.length).toBeLessThanOrEqual(20)
    }
    expect(filled.size).toBe(40)
  })

  it('starts no fill call after 25 s, the pauses counted', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:30:00Z'))
    serve([], {}, [], {}, { pending: [['c1']], answers: { c1: ['more', 'more', 'more'] } })
    const served = rpc.getMockImplementation()!
    rpc.mockImplementation(async (fn: string, args: { p_company_id?: string }) => {
      // Each call takes 8 s and is followed by an 8 s pause: the second call
      // ends at 24 s, and a third would start at 32 s.
      if (fn === 'fill_ledger_entry_sums') vi.setSystemTime(new Date(Date.now() + 8_000))
      return served(fn, args)
    })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    expect(rpc.mock.calls.filter(([fn]) => fn === 'fill_ledger_entry_sums')).toHaveLength(2)
    // The pause that would end past the budget is not taken.
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([8_000])
  })

  it('reads the clock again after a pause, which can end later than asked', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'))
    serve([], {}, [], {}, { pending: [['c1']], answers: { c1: ['more', 'more', 'more'] } })
    // Each pause oversleeps by 15 s: the second call starts at 15.5 s, and
    // the pause after it ends at 31 s, past the budget.
    sleep.mockImplementation(async (ms: number) => {
      vi.setSystemTime(new Date(Date.now() + ms + 15_000))
    })
    await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(rpc.mock.calls.filter(([fn]) => fn === 'fill_ledger_entry_sums')).toHaveLength(2)
  })

  it('logs a company whose locator holds a row the journal does not explain, and goes on', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:20:00Z'))
    serve([], {}, [], {}, { pending: [['c1', 'c2', 'c3'], ['c1']], answers: { c1: ['more', 'unexplained'], c3: ['unbuilt'] } })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect((await response.json()).data).toMatchObject({ sums_filled: 1, skipped: 1 })
    expect(logError).toHaveBeenCalledWith('ledger_account_entries fill failed', {
      companyId: 'c1',
      code: null,
      reason: 'a locator row the journal does not explain (ledger_account_days_drift)',
    })
    expect(logError).toHaveBeenCalledTimes(1)
    // Each company is tried once a run: c1 is not taken up again from the second listing.
    const calls = rpc.mock.calls.filter(([fn]) => fn === 'fill_ledger_entry_sums').map(([, args]) => args.p_company_id)
    expect(calls).toEqual(['c1', 'c1', 'c2', 'c3'])
  })

  it('fills no locator sums by day: a fill holds the company\'s postings like a build', async () => {
    serve([], {}, [], {}, { pending: [['c1']] })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect((await response.json()).data.sums_filled).toBe(0)
    expect(rpc.mock.calls.map(([fn]) => fn)).not.toContain('ledger_entry_sums_pending')
  })

  it('skips a fill that fails, logs it, and waits for the migration when the listing is missing', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:30:00Z'))
    serve([], { 'fill_ledger_entry_sums:c2': { code: '57014', message: 'canceling statement due to statement timeout' } }, [], {}, { pending: [['c1', 'c2'], ['c2']] })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(await response.json()).toEqual({
      data: { built: 0, compacted: 0, skipped: 1, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 1 },
    })
    expect(logError).toHaveBeenCalledWith('ledger_account_entries fill failed', {
      companyId: 'c2',
      code: '57014',
      reason: 'canceling statement due to statement timeout',
    })

    vi.clearAllMocks()
    serve([], {}, [], {}, { missing: true })
    const missing = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(missing.status).toBe(200)
    expect((await missing.json()).data.sums_filled).toBe(0)
  })

  it('starts no build after 25 s: one more may run 30 s and the route is cut at 60', async () => {
    serve([['c1', 'c2', 'c3']])
    let builds = 0
    const served = rpc.getMockImplementation()!
    rpc.mockImplementation(async (fn: string, args: { p_company_id?: string }) => {
      if (fn === 'build_ledger_account_days') {
        builds++
        // Each build takes 13 s: the third would start at 26 s.
        vi.setSystemTime(new Date(Date.now() + 13_000))
      }
      return served(fn, args)
    })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    expect(builds).toBe(2)
    // Nothing else is started either: no fold, no tag set listing.
    expect(rpc.mock.calls.filter(([fn]) => fn !== 'ledger_account_days_pending' && fn !== 'build_ledger_account_days')).toEqual([])
  })

  it('leaves the tag sets for a later run while their migration is not applied', async () => {
    serve([['c1']], {}, [], { missing: true })
    const response = await GET(createCronRequest(PATH, 'Bearer cron-secret'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { built: 1, compacted: 0, skipped: 0, deferred: 0, tagsets_built: 0, tagsets_compacted: 0, sums_filled: 0 },
    })
    expect(rpc.mock.calls.filter(([fn]) => fn === 'ledger_tagset_days_unfolded')).toHaveLength(0)
  })
})
