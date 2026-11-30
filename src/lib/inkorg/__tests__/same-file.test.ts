import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

import { readSameFileOnEntry, type ReleasedEntries } from '../same-file'

// The supplier invoices' release rule, passed in by the caller (the item detail route).
const releasedEntries = vi.fn<ReleasedEntries>()

const HASH = 'a'.repeat(64)
const client = (supabase: unknown) => supabase as SupabaseClient

describe('readSameFileOnEntry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    releasedEntries.mockResolvedValue(new Set())
  })

  it('names the posted verifikat another copy of the same file sits on', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [{ journal_entry_id: 'je-158' }] }],
      journal_entries: { data: [{ id: 'je-158', voucher_series: 'A', voucher_number: 158 }] },
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).toEqual({ journal_entry_id: 'je-158', voucher: 'A158' })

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
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).toEqual({ journal_entry_id: 'je-a', voucher: 'A41' })
  })

  it('reads every copy before judging any: copies on drafts cannot crowd out the one posted verifikat', async () => {
    // 150 copies of one file; the posted verifikat is the last one read. No cap is
    // taken before the posted filter, and the entry ids are read in parts.
    const ids = Array.from({ length: 150 }, (_, i) => `je-${String(i).padStart(3, '0')}`)
    const { supabase, findCalls } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: ids.map((id) => ({ journal_entry_id: id })) }],
      journal_entries: (calls) => {
        const asked = calls.find((c) => c.method === 'in')?.args[1] as string[]
        return { data: asked.includes('je-149') ? [{ id: 'je-149', voucher_series: 'A', voucher_number: 158 }] : [] }
      },
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).toEqual({ journal_entry_id: 'je-149', voucher: 'A158' })

    expect(findCalls('document_attachments', 'limit')).toEqual([])
    // Paged in a stable order (fetchAllRows), so no copy is skipped on a page boundary.
    expect(findCalls('document_attachments', 'order')).toEqual([['id', { ascending: true }]])
    const asked = findCalls('journal_entries', 'in').map(([, part]) => part as string[])
    expect(asked.map((part) => part.length)).toEqual([100, 50])
    expect(asked.flat()).toEqual(ids)
  })

  it('passes over a verifikat that released its underlag with a credit: the copy here may be registered again', async () => {
    const twins = { data: [{ journal_entry_id: 'je-a' }, { journal_entry_id: 'je-b' }] }
    const entries = {
      data: [
        { id: 'je-a', voucher_series: 'A', voucher_number: 41 },
        { id: 'je-b', voucher_series: 'B', voucher_number: 3 },
      ],
    }
    releasedEntries.mockResolvedValue(new Set(['je-a']))
    const first = createTableMockSupabase({ document_attachments: [{ data: { sha256_hash: HASH } }, twins], journal_entries: entries })
    expect(await readSameFileOnEntry(client(first.supabase), 'company-1', 'doc-inbox', releasedEntries)).toEqual({ journal_entry_id: 'je-b', voucher: 'B3' })
    // Asked of the company's own posted verifikat, in voucher order.
    expect(releasedEntries).toHaveBeenCalledWith(first.supabase, 'company-1', ['je-a', 'je-b'])

    releasedEntries.mockResolvedValue(new Set(['je-a', 'je-b']))
    const both = createTableMockSupabase({ document_attachments: [{ data: { sha256_hash: HASH } }, twins], journal_entries: entries })
    expect(await readSameFileOnEntry(client(both.supabase), 'company-1', 'doc-inbox', releasedEntries)).toBeNull()
  })

  it('throws when the release read fails, so the caller says nothing rather than something wrong', async () => {
    releasedEntries.mockRejectedValue(new Error('released underlag: holder lookup failed'))
    const { supabase } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [{ journal_entry_id: 'je-158' }] }],
      journal_entries: { data: [{ id: 'je-158', voucher_series: 'A', voucher_number: 158 }] },
    })
    await expect(readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).rejects.toThrow('holder lookup failed')
  })

  it('null when no other copy of the file is on a posted verifikat', async () => {
    const { supabase } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [{ journal_entry_id: 'je-draft' }] }],
      // The filter on posted leaves the draft out.
      journal_entries: { data: [] },
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).toBeNull()
  })

  it('null without reading entries when no other copy is on a verifikat', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: [] }],
    })
    expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).toBeNull()
    expect(findCalls('journal_entries', 'select')).toEqual([])
  })

  it('null without looking for copies when the document has no hash or is not found', async () => {
    for (const own of [{ sha256_hash: null }, null]) {
      const { supabase, findCalls } = createTableMockSupabase({ document_attachments: [{ data: own }] })
      expect(await readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).toBeNull()
      expect(findCalls('document_attachments', 'neq')).toEqual([])
    }
  })

  it('throws on a failed read, so the caller says nothing rather than something wrong', async () => {
    const { supabase } = createTableMockSupabase({
      document_attachments: [{ data: { sha256_hash: HASH } }, { data: null, error: { message: 'timeout' } }],
    })
    await expect(readSameFileOnEntry(client(supabase), 'company-1', 'doc-inbox', releasedEntries)).rejects.toThrow('twin read failed: timeout')
  })
})
