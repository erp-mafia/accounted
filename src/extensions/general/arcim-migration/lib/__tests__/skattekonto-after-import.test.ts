/**
 * After a Bokio import the skattekonto rows get the sync's own matching step:
 * the derived ledger account goes into refreshSkattekontoProposals, and the
 * caller learns how many rows were linked and how many proposed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { derive, refresh } = vi.hoisted(() => ({ derive: vi.fn(), refresh: vi.fn() }))
vi.mock('@/lib/skatteverket/skattekonto-account', () => ({ ensureSkattekontoAccountDerived: derive }))
vi.mock('../../../skatteverket/lib/skattekonto-proposals', () => ({ refreshSkattekontoProposals: refresh }))
import { refreshSkattekontoAfterImport } from '../skattekonto-after-import'

const supabase = { tag: 'db' } as never
beforeEach(() => {
  vi.clearAllMocks()
  derive.mockResolvedValue('2012')
  refresh.mockResolvedValue({ considered: 4, proposed: 1, cleared: 0, unchanged: 0, linked: [{ id: 'a' }, { id: 'b' }] })
})

describe('refreshSkattekontoAfterImport', () => {
  it('runs the sync matching step with the derived account and reports links and proposals', async () => {
    expect(await refreshSkattekontoAfterImport(supabase, 'company')).toEqual({ linked: 2, proposed: 1 })
    expect(derive).toHaveBeenCalledWith(supabase, 'company', expect.any(Function))
    expect(refresh).toHaveBeenCalledWith(supabase, 'company', '2012')
    expect(derive.mock.invocationCallOrder[0]).toBeLessThan(refresh.mock.invocationCallOrder[0])
  })

  it('leaves the account to the reader when it cannot be derived', async () => {
    derive.mockResolvedValueOnce(undefined)
    refresh.mockResolvedValueOnce({ considered: 0, proposed: 0, cleared: 0, unchanged: 0, linked: [] })
    expect(await refreshSkattekontoAfterImport(supabase, 'company')).toEqual({ linked: 0, proposed: 0 })
    expect(refresh).toHaveBeenCalledWith(supabase, 'company', undefined)
  })
})
