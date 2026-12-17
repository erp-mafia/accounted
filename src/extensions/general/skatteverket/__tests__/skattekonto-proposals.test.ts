import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createQueuedMockSupabase } from '@/tests/helpers'

const bulkMock = vi.fn()
vi.mock('../lib/skattekonto-match', () => ({
  matchOpenRows: async (...args: unknown[]) => ({
    suggestions: await bulkMock(...args),
    candidatesByRow: new Map(),
    entryViews: new Map(),
    account: '1630',
  }),
}))
const linkMock = vi.fn()
const releaseMock = vi.fn()
vi.mock('../lib/skattekonto-exact-links', () => ({
  linkExactSkattekontoMatches: (...args: unknown[]) => linkMock(...args),
  releaseReversedExactLinks: (...args: unknown[]) => releaseMock(...args),
}))

import { refreshSkattekontoProposals } from '../lib/skattekonto-proposals'

const COMPANY = 'company-1'

function openRow(id: string, suggested: string | null = null) {
  return {
    id,
    transaktionsdatum: '2026-08-12',
    transaktionstext: 'Inbetalning bokförd',
    belopp_skatteverket: 30000,
    journal_entry_id: null,
    suggested_journal_entry_id: suggested,
    link_removed_at: null,
  }
}

describe('refreshSkattekontoProposals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    bulkMock.mockReset()
    linkMock.mockReset().mockResolvedValue([])
  })

  it('writes new proposals, clears stale ones and leaves unchanged rows alone', async () => {
    const { supabase, enqueue, findCalls, calls } = createQueuedMockSupabase()
    enqueue({ data: [openRow('r-new'), openRow('r-stale', 'E-old'), openRow('r-same', 'E-same')] })
    bulkMock.mockResolvedValue(
      new Map([
        ['r-new', { journal_entry_id: 'E-new' }],
        ['r-same', { journal_entry_id: 'E-same' }],
      ]),
    )
    enqueue({ data: null }) // update r-new
    enqueue({ data: null }) // update r-stale

    const result = await refreshSkattekontoProposals(supabase as never, COMPANY)

    expect(result).toEqual({ considered: 3, proposed: 1, cleared: 1, unchanged: 1, linked: [] })
    const updates = findCalls('skattekonto_transactions', 'update')
    expect(updates).toHaveLength(2)
    expect(updates[0][0]).toMatchObject({ suggested_journal_entry_id: 'E-new' })
    expect((updates[0][0] as { suggested_at: string | null }).suggested_at).toBeTruthy()
    expect(updates[1][0]).toEqual({ suggested_journal_entry_id: null, suggested_at: null })
    // Only still-open rows may receive a proposal: the write is guarded on journal_entry_id IS NULL.
    const isCalls = calls.filter((c) => c.table === 'skattekonto_transactions' && c.method === 'is')
    expect(isCalls.every((c) => c.args[0] === 'journal_entry_id' && c.args[1] === null)).toBe(true)
    // Only open, non-ignored, SKV-posted rows are considered.
    expect(findCalls('skattekonto_transactions', 'eq')).toContainEqual(['status', 'booked'])
    expect(findCalls('skattekonto_transactions', 'eq')).toContainEqual(['is_ignored', false])
  })

  it('writes no proposal on a row the exact match linked, and reports the link', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [openRow('r-exact', 'E-exact'), openRow('r-other')] })
    const suggestions = new Map([
      ['r-exact', { journal_entry_id: 'E-exact' }],
      ['r-other', { journal_entry_id: 'E-other' }],
    ])
    bulkMock.mockResolvedValue(suggestions)
    const link = { skattekonto_transaction_id: 'r-exact', journal_entry_id: 'E-exact' }
    linkMock.mockResolvedValue([link])
    enqueue({ data: null }) // update r-other

    const result = await refreshSkattekontoProposals(supabase as never, COMPANY)

    expect(result).toEqual({ considered: 2, proposed: 1, cleared: 0, unchanged: 0, linked: [link] })
    expect(linkMock.mock.calls[0][2]).toEqual([
      expect.objectContaining({ id: 'r-exact', link_removed_at: null }),
      expect.objectContaining({ id: 'r-other' }),
    ])
    const updates = findCalls('skattekonto_transactions', 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0][0]).toMatchObject({ suggested_journal_entry_id: 'E-other' })
  })

  it('lets go of the links to reversed verifikat before it reads the open rows', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    releaseMock.mockImplementationOnce(async () => {
      expect(calls).toHaveLength(0)
    })
    enqueue({ data: [] })
    await refreshSkattekontoProposals(supabase as never, COMPANY)
    expect(releaseMock).toHaveBeenCalledExactlyOnceWith(supabase, COMPANY)
    expect(calls.length).toBeGreaterThan(0)
  })

  it.each<[CommitActor['type'], boolean]>([
    ['cron', true],
    ['user', true],
    ['api_key', false],
    ['service_account', false],
    ['mcp_oauth', false],
    ['agent_chat', false],
  ])('started by %s: links = %s, and what is not linked is proposed', async (type, links) => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [openRow('r-exact')] })
    enqueue({ data: null }) // the proposal, when the row is not linked
    bulkMock.mockResolvedValue(new Map([['r-exact', { journal_entry_id: 'E' }]]))
    linkMock.mockResolvedValue([{ skattekonto_transaction_id: 'r-exact', journal_entry_id: 'E' }])

    const result = await runWithActor({ type }, () => refreshSkattekontoProposals(supabase as never, COMPANY))

    expect(result.linked).toHaveLength(links ? 1 : 0)
    expect(linkMock).toHaveBeenCalledTimes(links ? 1 : 0)
    expect(releaseMock).toHaveBeenCalledTimes(links ? 1 : 0)
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(links ? 0 : 1)
  })

  it('returns zeros and never throws when the row read fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'boom' } })
    await expect(refreshSkattekontoProposals(supabase as never, COMPANY)).resolves.toEqual({
      considered: 0,
      proposed: 0,
      cleared: 0,
      unchanged: 0,
      linked: [],
    })
    expect(bulkMock).not.toHaveBeenCalled()
  })

  it('skips the matcher entirely when there are no open rows', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    const result = await refreshSkattekontoProposals(supabase as never, COMPANY)
    expect(result.considered).toBe(0)
    expect(bulkMock).not.toHaveBeenCalled()
  })
})
