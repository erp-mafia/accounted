/**
 * countImportedVouchersWithoutUnderlag: how many imported verifikat came in
 * without any underlag, said only when the books show that no run brought a
 * single file (a run from before runs were kept leaves documents, not a
 * summary).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { countImportedVouchersWithoutUnderlag } from '../underlag-not-fetched'

const db = createQueuedMockSupabase()
const supabase = db.supabase as unknown as SupabaseClient

describe('countImportedVouchersWithoutUnderlag', () => {
  beforeEach(() => { vi.clearAllMocks(); db.reset() })

  it('counts the posted imported verifikat when none has a document', async () => {
    db.enqueueMany([{ data: [] }, { data: null, count: 1240 }])
    expect(await countImportedVouchersWithoutUnderlag(supabase, 'company-1')).toBe(1240)
    // Company scoped, posted imported verifikat only, both reads.
    expect(db.findCalls('journal_entries', 'eq')).toEqual(expect.arrayContaining([
      ['company_id', 'company-1'], ['source_type', 'import'], ['status', 'posted'],
    ]))
    // The count is of the previous system's verifikat: a mailed SIE file's
    // are the books kept here, and their underlag is the file itself.
    expect(db.findCall('imported_entries', 'not')).toEqual(['mailed_file', 'is', true])
    expect(db.findCalls('imported_entries', 'eq')).toEqual(expect.arrayContaining([
      ['company_id', 'company-1'], ['status', 'posted'],
    ]))
    // The document read joins on the verifikat's own documents.
    expect(db.findCall('journal_entries', 'select')?.[0]).toContain(
      'document_attachments!document_attachments_journal_entry_id_fkey!inner(id)')
  })

  it('says nothing once any imported verifikat has a document, without counting', async () => {
    db.enqueue({ data: [{ id: 'je-1', document_attachments: [{ id: 'doc-1' }] }] })
    expect(await countImportedVouchersWithoutUnderlag(supabase, 'company-1')).toBeNull()
    expect(db.supabase.from).toHaveBeenCalledOnce()
  })

  it('says nothing without an imported verifikat', async () => {
    db.enqueueMany([{ data: [] }, { data: null, count: 0 }])
    expect(await countImportedVouchersWithoutUnderlag(supabase, 'company-1')).toBeNull()
  })

  it('says nothing when a read fails', async () => {
    db.enqueue({ error: { code: '57014', message: 'statement timeout' } })
    expect(await countImportedVouchersWithoutUnderlag(supabase, 'company-1')).toBeNull()
    db.reset()
    db.enqueueMany([{ data: [] }, { error: { code: '57014', message: 'statement timeout' } }])
    expect(await countImportedVouchersWithoutUnderlag(supabase, 'company-1')).toBeNull()
  })
})
