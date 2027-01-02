import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/transactions/previous-system-rows', () => ({ findPreviousSystemRows: vi.fn() }))

import { findPreviousSystemRows, type PreviousSystemRows } from '@/lib/transactions/previous-system-rows'
import { readPreviousSystem } from '../previous-system'

const supabase = {} as SupabaseClient
const found = (over: Partial<PreviousSystemRows>): PreviousSystemRows => ({
  cutoff: null, ids: [], first_date: null, last_date: null, sums: [], accounts: [], ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('readPreviousSystem: what Hem does not count as work', () => {
  it('answers where the imported books end and how many open bank rows they hold, a feed\'s rows left out', async () => {
    vi.mocked(findPreviousSystemRows).mockResolvedValue(found({ cutoff: '2026-09-30', ids: ['a', 'b'] }))
    await expect(readPreviousSystem(supabase, 'company-1')).resolves.toEqual({ booksEnd: '2026-09-30', rows: 2 })
    expect(findPreviousSystemRows).toHaveBeenCalledWith(supabase, 'company-1', { withoutFeedRows: true })
  })

  it('takes no row off while the sweep after an import has still to pair them', async () => {
    vi.mocked(findPreviousSystemRows).mockResolvedValue(found({ cutoff: '2026-09-30', relink_pending: true }))
    await expect(readPreviousSystem(supabase, 'company-1')).resolves.toEqual({ booksEnd: '2026-09-30', rows: 0 })
  })

  it('answers nothing without imported books, and when it cannot be read: every row then counts as work', async () => {
    vi.mocked(findPreviousSystemRows).mockResolvedValue(found({}))
    await expect(readPreviousSystem(supabase, 'company-1')).resolves.toBeUndefined()
    vi.mocked(findPreviousSystemRows).mockRejectedValue(new Error('canceling statement due to statement timeout'))
    await expect(readPreviousSystem(supabase, 'company-1')).resolves.toBeUndefined()
  })
})
