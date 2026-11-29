import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { readSameFileOnEntry } from '../same-file'

const HASH = 'a'.repeat(64)
const client = (supabase: unknown) => supabase as SupabaseClient

describe('readSameFileOnEntry', () => {
  it('names the posted verifikat another copy of the same file sits on', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [{ journal_entry_id: 'je-158' }] }],
      journal_entries: { data: [{ id: 'je-158', voucher_series: 'A', voucher_number: 158 }] },
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox')).toEqual({ journal_entry_id: 'je-158', voucher: 'A158' })

    // The same bytes, never this document itself, only current versions on a verifikat.
    const twinFilters = findCalls('document_attachments', 'eq')
    expect(twinFilters).toContainEqual(['sha256_hash', HASH])
    expect(twinFilters).toContainEqual(['is_current_version', true])
    expect(findCalls('document_attachments', 'neq')).toEqual([['id', 'doc-inbox']])
    expect(findCalls('document_attachments', 'not')).toEqual([['journal_entry_id', 'is', null]])
    // Only a posted verifikat books the purchase: a draft or a reversed one is no answer.
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['status', 'posted'])
    expect(findCalls('journal_entries', 'in')).toEqual([['id', ['je-158']]])
    // Every read is the company's own.
    expect(findCalls('document_attachments', 'eq').filter(([column]) => column === 'company_id')).toEqual([
      ['company_id', 'company-1'],
      ['company_id', 'company-1'],
    ])
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('with several, answers the first in series and number order, whatever order the read returned', async () => {
    const { supabase } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [{ journal_entry_id: 'je-b' }, { journal_entry_id: 'je-a' }, { journal_entry_id: 'je-b' }] }],
      journal_entries: {
        data: [
          { id: 'je-b', voucher_series: 'B', voucher_number: 3 },
          { id: 'je-late', voucher_series: 'A', voucher_number: 210 },
          { id: 'je-a', voucher_series: 'A', voucher_number: 41 },
        ],
      },
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox')).toEqual({ journal_entry_id: 'je-a', voucher: 'A41' })
  })

  it('null when no other copy of the file is on a posted verifikat', async () => {
    const { supabase } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [{ journal_entry_id: 'je-draft' }] }],
      // The filter on posted leaves the draft out.
      journal_entries: { data: [] },
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox')).toBeNull()
  })

  it('null without reading entries when no other copy is on a verifikat', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [] }],
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox')).toBeNull()
    expect(findCalls('journal_entries', 'select')).toEqual([])
  })

  it('null without looking for copies when the document has no hash or is not found', async () => {
    for (const own of [{ sha256_hash: null }, null]) {
      const { supabase, findCalls } = createTableMockSupabase({ document_attachments: [{ data: own }] })
      expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox')).toBeNull()
      expect(findCalls('document_attachments', 'neq')).toEqual([])
    }
  })

  it('throws on a failed read, so the caller says nothing rather than something wrong', async () => {
    const { supabase } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: null, error: { message: 'timeout' } }],
    })
    await expect(readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox')).rejects.toThrow('twin read failed: timeout')
  })
})
