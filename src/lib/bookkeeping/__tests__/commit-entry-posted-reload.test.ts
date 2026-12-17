/**
 * Once commit_journal_entry has posted, a verifikat that cannot be read back
 * is posted all the same. commitEntry answered null, which every caller reads
 * as a date without a fiscal year, and announced a verifikat of null.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const { emit } = vi.hoisted(() => ({ emit: vi.fn().mockResolvedValue([]) }))
vi.mock('@/lib/events', () => ({ eventBus: { emit } }))

import { commitEntry } from '../engine'

const header = { data: { source_type: 'manual' } }
const timeout = { error: { message: 'canceling statement due to statement timeout', code: '57014' } }
const posted = { id: 'je-1', status: 'posted', voucher_number: 7, lines: [] }

describe('commitEntry: the posted verifikat is read back', () => {
  beforeEach(() => vi.clearAllMocks())

  const commit = (...reloads: object[]) => {
    const db = createTableMockSupabase({
      journal_entries: [header, ...reloads],
      'rpc:commit_journal_entry': { data: [{ voucher_number: 7 }] },
    })
    return commitEntry(db.supabase as never, 'company-1', 'user-1', 'je-1')
  }

  it('asks once more when the read fails', async () => {
    await expect(commit(timeout, { data: posted })).resolves.toEqual(posted)
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      type: 'journal_entry.committed',
      payload: { entry: posted, userId: 'user-1', companyId: 'company-1' },
    })
  })

  it('says it is committed when it cannot be read, and never answers or announces none', async () => {
    await expect(commit(timeout, timeout)).rejects.toMatchObject({
      operation: 'fetch_committed_entry',
      message: expect.stringContaining('committed but could not be reloaded'),
    })
    expect(emit).not.toHaveBeenCalled()
  })
})
