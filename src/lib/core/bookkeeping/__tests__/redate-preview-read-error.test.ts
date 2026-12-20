import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { redateJournalEntry } from '@/lib/core/bookkeeping/journal-entry-corrections'

/**
 * The redate preview reads the verifikat first. A read that failed for a
 * moment used to answer JOURNAL_ENTRY_NOT_FOUND, so the person or agent was
 * told the verifikat does not exist. It now answers a database error; a
 * verifikat that is really missing is still not found.
 */

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger
const ctx = (supabase: unknown) => ({ supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log })

describe('redateJournalEntry dry run: the verifikat read', () => {
  it('answers a failed read as a database error, not as not found', async () => {
    const { supabase } = createTableMockSupabase({
      journal_entries: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    })
    const outcome = await redateJournalEntry(ctx(supabase), 'je-1', { new_entry_date: '2026-03-01' }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'BOOKKEEPING_DATABASE_ERROR' })
  })

  it('still answers a missing verifikat as not found', async () => {
    const { supabase } = createTableMockSupabase({ journal_entries: { data: null, error: null } })
    const outcome = await redateJournalEntry(ctx(supabase), 'je-1', { new_entry_date: '2026-03-01' }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' })
  })
})
