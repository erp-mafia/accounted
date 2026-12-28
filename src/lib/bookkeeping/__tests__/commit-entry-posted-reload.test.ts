/**
 * Once commit_journal_entry has posted, a verifikat that cannot be read back
 * is posted all the same. commitEntry answered null, which every caller reads
 * as a date without a fiscal year, and announced a verifikat of null. A throw
 * would be as wrong: the callers that claimed a row (a trip, a dividend) let
 * go of it and book it again.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const { emit } = vi.hoisted(() => ({ emit: vi.fn().mockResolvedValue([]) }))
vi.mock('@/lib/events', () => ({ eventBus: { emit } }))

import { commitEntry } from '../engine'

const draft = { id: 'je-1', status: 'draft', source_type: 'manual', voucher_number: 0, lines: [{ account_number: '1930' }] }
const timeout = { error: { message: 'canceling statement due to statement timeout', code: '57014' } }
const posted = { ...draft, status: 'posted', voucher_number: 7, committed_at: '2026-06-01T10:00:00Z' }

describe('commitEntry: the posted verifikat is read back', () => {
  beforeEach(() => vi.clearAllMocks())

  const commitAnswering = (answer: object, ...reloads: object[]) => {
    const db = createTableMockSupabase({
      journal_entries: [{ data: draft }, ...reloads],
      'rpc:commit_journal_entry': answer,
    })
    return commitEntry(db.supabase as never, 'company-1', 'user-1', 'je-1')
  }
  const commit = (...reloads: object[]) => commitAnswering({ data: [{ voucher_number: 7 }] }, ...reloads)

  it('asks once more when the read fails', async () => {
    await expect(commit(timeout, { data: posted })).resolves.toEqual(posted)
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      type: 'journal_entry.committed',
      payload: { entry: posted, userId: 'user-1', companyId: 'company-1' },
    })
  })

  it('answers and announces what it knows of the verifikat when it cannot be read', async () => {
    const known = { ...draft, status: 'posted', voucher_number: 7 }
    await expect(commit(timeout, timeout)).resolves.toEqual(known)
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      type: 'journal_entry.committed',
      payload: { entry: known, userId: 'user-1', companyId: 'company-1' },
    })
  })

  it('says it is committed when its number is not known either', async () => {
    await expect(commitAnswering({ data: null }, timeout, timeout)).rejects.toMatchObject({
      code: 'VOUCHER_POSTED_THEN_FAILED',
      postedEntryId: 'je-1',
      operation: 'fetch_committed_entry',
      message: expect.stringContaining('committed but could not be reloaded'),
    })
    expect(emit).not.toHaveBeenCalled()
  })
})

/**
 * The answer of the commit itself can be lost after the database posted: a
 * dropped connection, a timeout on the way back. Told that it failed, a person
 * books the same thing again.
 */
describe('commitEntry: the commit answered an error', () => {
  beforeEach(() => vi.clearAllMocks())

  const lost = { error: { message: 'TypeError: fetch failed' } }
  const answered = (answer: object, read: object, ...then: object[]) =>
    commitEntry(
      createTableMockSupabase({ journal_entries: [{ data: read }, ...then], 'rpc:commit_journal_entry': answer }).supabase as never,
      'company-1', 'user-1', 'je-1',
    )
  const commitAfter = (read: object, ...then: object[]) => answered(lost, read, ...then)

  it('and the draft is posted: that verifikat is the answer, announced once', async () => {
    await expect(commitAfter(draft, { data: posted }, { data: posted })).resolves.toEqual(posted)
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      type: 'journal_entry.committed',
      payload: { entry: posted, userId: 'user-1', companyId: 'company-1' },
    })
  })

  it.each([
    ['is still a draft', draft, { data: draft }],
    ['cannot be read', draft, timeout],
    ['was posted before this commit', posted, { data: posted }],
  ])('and the entry %s: the commit failed', async (_case, read, then) => {
    await expect(commitAfter(read, then, then)).rejects.toMatchObject({ operation: 'commit_entry', message: expect.stringContaining('fetch failed') })
    expect(emit).not.toHaveBeenCalled()
  })

  it('and the error is the database\'s own refusal: another call posted the draft, and announced it', async () => {
    const refusal = { error: { message: 'Draft journal entry not found: je-1', code: 'P0001' } }
    await expect(answered(refusal, draft, { data: posted }, { data: posted })).rejects.toMatchObject({ operation: 'commit_entry', pgCode: 'P0001' })
    expect(emit).not.toHaveBeenCalled()
  })
})
