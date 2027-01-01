import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { countVouchersWithoutFiles } from '../vouchers-without-files'
import { foldDocumentImportSlice, parseDocumentImportRun, type DocumentImportRunSummary } from '../document-import-run'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const supabase = mockSupabase as unknown as SupabaseClient

const RUN: DocumentImportRunSummary = {
  provider: 'fortnox', startedAt: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T09:10:00Z', complete: true,
  total: 12, scanned: 12, linked: 12, skipped: 0, unmatched: 0, failed: 0, locked: 0, lockedPeriods: [],
  unmatchedSamples: [], nextCursor: null, needsReconnect: false,
  unreachableSources: [{ source: 'voucher_files', scope: 'connectfile', reason: 'permission', providerMessage: null }],
}
const row = (id: string, value: unknown = RUN) => ({ id, company_id: `company-${id}`, value, updated_at: `version-${id}` })
const listed = (total: number) => ({ data: { ok: true, total_count: total } })

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('countVouchersWithoutFiles', () => {
  it('stores the imported verifikat without a file on the run, against the version it read', async () => {
    enqueue({ data: [row('1')] })
    // With the imported ones, then only the company's own.
    enqueue(listed(1250))
    enqueue(listed(10))
    enqueue({ data: [{ id: '1' }] })

    await expect(countVouchersWithoutFiles(supabase)).resolves.toBe(1)

    expect(findCalls('extension_data', 'update')).toEqual([[{ value: { ...RUN, vouchersWithoutFiles: 1240 } }]])
    expect(findCalls('extension_data', 'eq')).toEqual(expect.arrayContaining([['id', '1'], ['updated_at', 'version-1']]))
  })

  it('asks only for runs without access to the files that have no number yet, in companies in use', async () => {
    enqueue({ data: [] })
    await countVouchersWithoutFiles(supabase)
    expect(findCalls('extension_data', 'contains')).toEqual([
      ['value', { complete: true, unreachableSources: [{ source: 'voucher_files', reason: 'permission' }] }],
    ])
    expect(findCalls('extension_data', 'is')).toEqual([['companies.archived_at', null], ['value->>vouchersWithoutFiles', null]])
  })

  it('marks a run that cannot be counted, so it is not picked again, and goes on to the next', async () => {
    enqueue({ data: [row('1'), row('2')] })
    enqueue({ data: null, error: { message: 'statement timeout' } })
    enqueue(listed(0))
    enqueue({ data: [{ id: '1' }] })
    enqueue(listed(8))
    enqueue(listed(3))
    enqueue({ data: [{ id: '2' }] })

    await expect(countVouchersWithoutFiles(supabase)).resolves.toBe(1)
    expect(findCalls('extension_data', 'update')).toEqual([
      [{ value: { ...RUN, vouchersWithoutFiles: -1 } }],
      [{ value: { ...RUN, vouchersWithoutFiles: 5 } }],
    ])
    // The mark is written like a number: only over the version read.
    expect(findCalls('extension_data', 'eq')).toEqual(expect.arrayContaining([['id', '1'], ['updated_at', 'version-1']]))
  })

  it('does not count a run someone else wrote in between', async () => {
    enqueue({ data: [row('1')] })
    enqueue(listed(8))
    enqueue(listed(3))
    enqueue({ data: [] })
    await expect(countVouchersWithoutFiles(supabase)).resolves.toBe(0)
  })
})

describe('the number on the kept run', () => {
  it('is read back, and a new run starts without it', () => {
    const counted = { ...RUN, vouchersWithoutFiles: 1240 }
    expect(parseDocumentImportRun(counted)).toEqual(counted)
    const next = foldDocumentImportSlice(counted, {
      provider: 'fortnox', scanned: 5, linked: 5, skipped: 0, unmatched: 0, failed: 0, empty: 0, locked: 0, lockedPeriods: [],
      dryRun: false, unmatchedSamples: [], failedSamples: [], total: 900, partial: true, nextCursor: 'file-5', unreachableSources: [],
    }, null, '2026-12-15T09:00:00Z')
    expect(next).not.toHaveProperty('vouchersWithoutFiles')
  })
})
