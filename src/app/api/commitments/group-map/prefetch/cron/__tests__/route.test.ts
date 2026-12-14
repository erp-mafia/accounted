/**
 * Tests for the group tree prefetch cron: it runs the prefetch with the
 * service client and the run size from GROUP_TREE_PREFETCH_PER_RUN, and
 * answers what the run did. The cron secret is checked by
 * withServiceCronContext (lib/api/with-cron-context.ts), tested there.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  logInfo: vi.fn(),
  prefetch: vi.fn(),
  supabase: { rpc: vi.fn() },
}))

vi.mock('@/lib/api/with-cron-context', () => ({
  withServiceCronContext:
    (_name: string, handler: (req: Request, ctx: unknown) => Promise<Response>) =>
    (req: Request) =>
      handler(req, {
        log: { info: h.logInfo, error: vi.fn(), warn: vi.fn() },
        requestId: 'req_test',
        supabase: h.supabase,
      }),
}))

vi.mock('@/lib/commitments/tree-prefetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/commitments/tree-prefetch')>()),
  prefetchGroupTrees: h.prefetch,
}))

import { GET, maxDuration } from '../route'
import { createCronRequest } from '@/tests/helpers'

describe('GET /api/commitments/group-map/prefetch/cron', () => {
  const saved = process.env.GROUP_TREE_PREFETCH_PER_RUN

  beforeEach(() => {
    vi.clearAllMocks()
    h.prefetch.mockResolvedValue({ candidates: 3, fetched: 2, skipped: 1, stopped: null })
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.GROUP_TREE_PREFETCH_PER_RUN
    else process.env.GROUP_TREE_PREFETCH_PER_RUN = saved
  })

  it('reserves the cron time a run of register calls needs', () => {
    expect(maxDuration).toBe(300)
  })

  it('runs the prefetch with the service client and the configured run size, and answers what it did', async () => {
    process.env.GROUP_TREE_PREFETCH_PER_RUN = '10'
    const res = await GET(createCronRequest('/api/commitments/group-map/prefetch/cron'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ candidates: 3, fetched: 2, skipped: 1, stopped: null })
    expect(h.prefetch).toHaveBeenCalledWith(h.supabase, expect.objectContaining({ perRun: 10 }))
    expect(h.logInfo).toHaveBeenCalledWith('group tree prefetch summary', { candidates: 3, fetched: 2, skipped: 1, stopped: null })
  })

  it('passes a stopped prefetch through as a run size of 0', async () => {
    process.env.GROUP_TREE_PREFETCH_PER_RUN = '0'
    await GET(createCronRequest('/api/commitments/group-map/prefetch/cron'))
    expect(h.prefetch).toHaveBeenCalledWith(h.supabase, expect.objectContaining({ perRun: 0 }))
  })
})
