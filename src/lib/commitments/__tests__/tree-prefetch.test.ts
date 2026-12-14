import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  DEFAULT_PREFETCH_PER_RUN,
  PREFETCH_ACTIVE_DAYS,
  SCAN_BATCH,
  groupAccountRanges,
  prefetchGroupTrees,
  prefetchPerRun,
} from '../tree-prefetch'

const NOW = new Date('2026-12-14T12:00:00Z')

function serviceWith(rpcAnswer: { data: unknown; error: { message: string } | null }) {
  const rpc = vi.fn().mockResolvedValue(rpcAnswer)
  return { client: { rpc } as unknown as SupabaseClient, rpc }
}

describe('prefetchPerRun', () => {
  it('fetches the default number when the setting is missing, empty or not a whole number', () => {
    expect(prefetchPerRun({})).toBe(DEFAULT_PREFETCH_PER_RUN)
    expect(prefetchPerRun({ GROUP_TREE_PREFETCH_PER_RUN: ' ' })).toBe(DEFAULT_PREFETCH_PER_RUN)
    expect(prefetchPerRun({ GROUP_TREE_PREFETCH_PER_RUN: 'many' })).toBe(DEFAULT_PREFETCH_PER_RUN)
    expect(prefetchPerRun({ GROUP_TREE_PREFETCH_PER_RUN: '-3' })).toBe(DEFAULT_PREFETCH_PER_RUN)
  })

  it('stops at 0 and never runs more than the cron has time for', () => {
    expect(prefetchPerRun({ GROUP_TREE_PREFETCH_PER_RUN: '0' })).toBe(0)
    expect(prefetchPerRun({ GROUP_TREE_PREFETCH_PER_RUN: '40' })).toBe(40)
    expect(prefetchPerRun({ GROUP_TREE_PREFETCH_PER_RUN: '5000' })).toBe(100)
  })
})

describe('groupAccountRanges', () => {
  const within = (account: string) => groupAccountRanges().some((r) => account >= r.start && account <= r.end)

  it('covers shares in, receivables from and debts to group companies, their results and koncernbidrag', () => {
    for (const account of ['1310', '1320', '1560', '1660', '1860', '2360', '2460', '2860', '8010', '8820', '8830']) {
      expect(within(account), account).toBe(true)
    }
  })

  it('leaves out accounts every company uses', () => {
    for (const account of ['1510', '1930', '2440', '3001', '8310', '8910']) {
      expect(within(account), account).toBe(false)
    }
  })
})

describe('prefetchGroupTrees', () => {
  const saved = process.env.BOLAGET_COMPANY_IDS

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.BOLAGET_COMPANY_IDS = '*'
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.BOLAGET_COMPANY_IDS
    else process.env.BOLAGET_COMPANY_IDS = saved
  })

  const row = (id: string, signals: number, extra: { provider?: number | null; created?: string } = {}) => ({
    company_id: id,
    org_number: `55600000${id.slice(-2)}`,
    provider_company_id: extra.provider ?? null,
    created_at: extra.created ?? '2026-01-01T00:00:00Z',
    signals,
  })

  /** A full batch (SCAN_BATCH rows) of companies without signs, ending in the given id. */
  const fullBatch = (lastId: string) => [...Array.from({ length: SCAN_BATCH - 1 }, (_, i) => row(`a-${String(i).padStart(4, '0')}`, 0)), row(lastId, 0)]

  it('asks the database nothing and fetches nothing when the prefetch is stopped', async () => {
    const { client, rpc } = serviceWith({ data: [], error: null })
    const refresh = vi.fn()
    const result = await prefetchGroupTrees(client, { now: NOW, perRun: 0, refresh })
    expect(result).toEqual({ candidates: 0, fetched: 0, skipped: 0, stopped: null })
    expect(rpc).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('asks for companies in use whose legal form keeps an aktiebok, with the group account ranges, one batch from the start', async () => {
    const { client, rpc } = serviceWith({ data: [], error: null })
    await prefetchGroupTrees(client, { now: NOW, perRun: 25, refresh: vi.fn() })
    const [name, args] = rpc.mock.calls[0]
    expect(name).toBe('group_tree_prefetch_candidates')
    expect(args.p_entity_types).toContain('aktiebolag')
    expect(args.p_entity_types).not.toContain('enskild_firma')
    expect(args.p_range_starts).toHaveLength(args.p_range_ends.length)
    expect(args.p_range_starts).toContain('1310')
    expect(args.p_active_since).toBe(new Date(NOW.getTime() - PREFETCH_ACTIVE_DAYS * 86_400_000).toISOString())
    expect(args.p_after).toBe('00000000-0000-0000-0000-000000000000')
    expect(args.p_batch).toBe(SCAN_BATCH)
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('pages on from the last id of a full batch and stops at a short one', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: fullBatch('id-first-end'), error: null })
      .mockResolvedValueOnce({ data: fullBatch('id-second-end'), error: null })
      .mockResolvedValueOnce({ data: [row('id-x1', 1)], error: null })
    const client = { rpc } as unknown as SupabaseClient
    const refresh = vi.fn().mockResolvedValue({ fetched: 1, skipped: 0, stopped: null })
    const result = await prefetchGroupTrees(client, { now: NOW, perRun: 25, refresh })
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rpc.mock.calls[1][1].p_after).toBe('id-first-end')
    expect(rpc.mock.calls[2][1].p_after).toBe('id-second-end')
    expect(refresh.mock.calls[0][1].map((c: { company_id: string }) => c.company_id)).toEqual(['id-x1'])
    expect(result).toEqual({ candidates: 1, fetched: 1, skipped: 0, stopped: null })
  })

  it('fetches the companies with the most signs first, then a known register id, then the newest, up to the run size', async () => {
    const { client } = serviceWith({
      data: [
        row('id-01', 1, { created: '2026-03-01T00:00:00Z' }),
        row('id-02', 3),
        row('id-03', 1, { provider: 77, created: '2026-01-01T00:00:00Z' }),
        row('id-04', 0),
        row('id-05', 1, { created: '2026-06-01T00:00:00Z' }),
      ],
      error: null,
    })
    const refresh = vi.fn().mockResolvedValue({ fetched: 3, skipped: 0, stopped: null })
    await prefetchGroupTrees(client, { now: NOW, perRun: 3, refresh })
    expect(refresh).toHaveBeenCalledWith(
      client,
      [
        { company_id: 'id-02', org_number: '5560000002', provider_company_id: null },
        { company_id: 'id-03', org_number: '5560000003', provider_company_id: '77' },
        { company_id: 'id-05', org_number: '5560000005', provider_company_id: null },
      ],
      [],
      { now: NOW, subject: null },
    )
  })

  it('leaves out companies outside the Bolaget rollout', async () => {
    process.env.BOLAGET_COMPANY_IDS = 'id-02'
    const { client } = serviceWith({ data: [row('id-01', 2), row('id-02', 1)], error: null })
    const refresh = vi.fn().mockResolvedValue({ fetched: 1, skipped: 0, stopped: null })
    await prefetchGroupTrees(client, { now: NOW, perRun: 25, refresh })
    expect(refresh.mock.calls[0][1].map((c: { company_id: string }) => c.company_id)).toEqual(['id-02'])
  })

  it('fetches nothing when no company shows a sign', async () => {
    const { client } = serviceWith({ data: [row('id-01', 0)], error: null })
    const refresh = vi.fn()
    const result = await prefetchGroupTrees(client, { now: NOW, perRun: 25, refresh })
    expect(refresh).not.toHaveBeenCalled()
    expect(result).toEqual({ candidates: 0, fetched: 0, skipped: 0, stopped: null })
  })

  it('passes on a stop the register answered', async () => {
    const { client } = serviceWith({ data: [row('id-01', 1)], error: null })
    const refresh = vi.fn().mockResolvedValue({ fetched: 0, skipped: 0, stopped: 'rate_limited' })
    const result = await prefetchGroupTrees(client, { now: NOW, perRun: 25, refresh })
    expect(result.stopped).toBe('rate_limited')
  })

  it('throws when the database refuses a batch, so the run is recorded as failed', async () => {
    const { client } = serviceWith({ data: null, error: { message: 'boom' } })
    await expect(prefetchGroupTrees(client, { now: NOW, perRun: 25, refresh: vi.fn() })).rejects.toThrow(/group_tree_prefetch_candidates failed: boom/)
  })
})
