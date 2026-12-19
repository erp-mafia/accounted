/**
 * linkToJournalEntry pins a document to a line only when the line is one of
 * the verifikat's. The line FK only checks existence and bypasses
 * RLS, and the immutability trigger makes a set line permanent, so a line of
 * another verifikat (or company) used to be pinned for good by every caller
 * that did not check it itself (the dashboard route, the MCP approvals).
 */
import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { deleteDocument, linkToJournalEntry } from '../document-service'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import type { SupabaseClient } from '@supabase/supabase-js'

describe('linkToJournalEntry: line check', () => {
  it('refuses a line that is not on the verifikat and writes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'je-1' } }) // the verifikat is the company's
    enqueue({ data: null }) // no such line on it

    await expect(
      linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'je-1', { link_basis: 'user_confirmed', link_evidence: null }, 'line-of-another-entry'),
    ).rejects.toThrow(/journal entry line not found/)
    expect(findCalls('journal_entry_lines', 'eq')).toEqual([
      ['id', 'line-of-another-entry'],
      ['journal_entry_id', 'je-1'],
    ])
    expect(findCalls('document_attachments', 'update')).toHaveLength(0)
  })

  it('pins a line of the verifikat', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'je-1' } })
    enqueue({ data: { id: 'line-1' } })
    enqueue({ data: { id: 'doc-1', journal_entry_id: 'je-1', journal_entry_line_id: 'line-1' } })

    const linked = await linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'je-1', { link_basis: 'user_confirmed', link_evidence: null }, 'line-1')

    expect(linked).toMatchObject({ journal_entry_line_id: 'line-1' })
    expect(findCall('document_attachments', 'update')).toEqual([
      { journal_entry_id: 'je-1', journal_entry_line_id: 'line-1', link_basis: 'user_confirmed', link_evidence: null },
    ])
  })

  it('needs no line lookup without a line', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'je-1' } })
    enqueue({ data: { id: 'doc-1', journal_entry_id: 'je-1', journal_entry_line_id: null } })

    await linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'je-1', { link_basis: 'system_derived', link_evidence: null })

    expect(findCalls('journal_entry_lines', 'select')).toHaveLength(0)
  })

  it('records why the document is the underlag (link basis)', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'je-1' } })
    enqueue({ data: { id: 'doc-1', journal_entry_id: 'je-1', journal_entry_line_id: null } })

    await linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'je-1', {
      link_basis: 'system_derived',
      link_evidence: { rule_id: 'invoice_document_anchor' },
    })

    expect(findCall('document_attachments', 'update')).toEqual([
      {
        journal_entry_id: 'je-1',
        journal_entry_line_id: null,
        link_basis: 'system_derived',
        link_evidence: { rule_id: 'invoice_document_anchor' },
      },
    ])
  })
})

describe('linkToJournalEntry: a year an SIE import holds for a moment (55P03)', () => {
  it('keeps the SQLSTATE, so every door answers TRANSIENT_ERROR, retryable', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'je-1' } })
    enqueue({ data: null, error: { code: '55P03', message: 'could not obtain lock on row in relation "fiscal_periods"' } })

    const thrown = await linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'je-1', {
      link_basis: 'user_confirmed',
      link_evidence: null,
    }).catch((error: unknown) => error)

    expect(thrown).toMatchObject({ code: '55P03', message: expect.stringMatching(/^Failed to link document: could not obtain lock/) })
    expect(getStructuredError(thrown)).toMatchObject({ code: 'TRANSIENT_ERROR', retryable: true })
  })
})

describe('document-service: a failed read is not "not found"', () => {
  const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }
  const BASIS = { link_basis: 'user_confirmed', link_evidence: null } as const

  it('linkToJournalEntry throws the verifikat read with its SQLSTATE, not "journal entry not found", and links nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null, error: TIMEOUT })
    const err = await linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'je-1', BASIS).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: '57014' })
    expect((err as Error).message).not.toMatch(/not found/)
    expect(findCalls('document_attachments', 'update')).toHaveLength(0)
  })

  it('linkToJournalEntry throws the line read with its SQLSTATE, not "line not found"', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'je-1' } })
    enqueue({ data: null, error: TIMEOUT })
    const err = await linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'je-1', BASIS, 'line-1').catch((e: unknown) => e)
    expect(err).toMatchObject({ code: '57014' })
    expect((err as Error).message).not.toMatch(/not found/)
    expect(findCalls('document_attachments', 'update')).toHaveLength(0)
  })

  it('linkToJournalEntry still answers a verifikat id that is no uuid as not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } })
    await expect(linkToJournalEntry(supabase as unknown as SupabaseClient, 'company-1', 'doc-1', 'x', BASIS)).rejects.toThrow(/journal entry not found/)
  })

  it('deleteDocument throws a failed read instead of answering not_found, and deletes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null, error: TIMEOUT })
    await expect(deleteDocument(supabase as unknown as SupabaseClient, 'company-1', 'doc-1')).rejects.toMatchObject({ code: '57014' })
    expect(findCalls('document_attachments', 'delete')).toHaveLength(0)
  })

  it('deleteDocument still answers a document that is not there as not_found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    expect(await deleteDocument(supabase as unknown as SupabaseClient, 'company-1', 'doc-1')).toMatchObject({ ok: false, reason: 'not_found' })
  })
})
