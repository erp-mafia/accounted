/**
 * A read that fails (a statement timeout) is no answer about the bank row or
 * the document: attach and detach answer it as the read's error and write
 * nothing, never as "not found". An id that is no uuid (22P02) can match no
 * row and stays not found.
 */
import { describe, it, expect } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { attachDocumentToTransaction, detachDocumentFromTransaction } from '../document-attach'

const TX = '1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a0b'
const DOC = '4f1c2b3a-4d5e-4f60-8a9b-0c1d2e3f4a5b'
const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
const TX_ROW = { id: TX, document_id: null, journal_entry_id: null, description: 'AVGIFT', amount: -29, currency: 'SEK', date: '2026-11-30' }

function ctx(supabase: unknown) {
  return { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') }
}

describe('document attach: a failed read is not "not found"', () => {
  it('attach: a failed read of the bank row is its error, and nothing is written', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ transactions: { data: null, error: timeout } })
    expect(await attachDocumentToTransaction(ctx(supabase), TX, DOC)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: timeout })
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('attach: a failed read of the document is its error, and nothing is written', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      transactions: { data: TX_ROW },
      document_attachments: { data: null, error: timeout },
    })
    expect(await attachDocumentToTransaction(ctx(supabase), TX, DOC)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: timeout })
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('detach: a failed read of the bank row is its error, and nothing is written', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ transactions: { data: null, error: timeout } })
    expect(await detachDocumentFromTransaction(ctx(supabase), TX)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: timeout })
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('an id that is no uuid, or no row, is still not found', async () => {
    const cast = createTableMockSupabase({ transactions: { data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } } })
    expect(await attachDocumentToTransaction(ctx(cast.supabase), 'nope', DOC)).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_TX_NOT_FOUND' })
    const none = createTableMockSupabase({ transactions: { data: TX_ROW }, document_attachments: { data: null } })
    expect(await attachDocumentToTransaction(ctx(none.supabase), TX, DOC)).toMatchObject({ ok: false, code: 'DOC_NOT_FOUND' })
  })
})
