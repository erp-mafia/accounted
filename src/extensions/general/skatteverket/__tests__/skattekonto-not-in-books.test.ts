import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { bokforSkattekontoTransaction, bokforSkattekontoTransactionsBatch } from '../lib/skattekonto-booking'
import { matchSkattekontoToEntry } from '../lib/skattekonto-match'

/**
 * A company that keeps its skattekonto outside the books
 * (lib/company/skattekonto-in-books.ts) books, matches and links nothing
 * from it: every door refuses with SKATTEKONTO_NOT_IN_BOOKS before it reads a
 * row or writes a verifikat.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111'
const NOT_IN_BOOKS = { data: { entity_type: 'enskild_firma', skattekonto_in_books: false } }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('a skattekonto kept outside the books', () => {
  it('books no row', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue(NOT_IN_BOOKS)
    const err = await bokforSkattekontoTransaction(supabase as never, COMPANY, 'user-1', 'skv-1').catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('SKATTEKONTO_NOT_IN_BOOKS')
    expect(findCalls('skattekonto_transactions', 'select')).toEqual([])
  })

  it('books no batch, refused whole rather than row by row', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue(NOT_IN_BOOKS)
    const err = await bokforSkattekontoTransactionsBatch(supabase as never, COMPANY, 'user-1', ['skv-1', 'skv-2']).catch(
      (e: unknown) => e,
    )
    expect((err as { code?: string }).code).toBe('SKATTEKONTO_NOT_IN_BOOKS')
    expect(findCalls('skattekonto_transactions', 'select')).toEqual([])
  })

  it('links no row to a verifikat', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue(NOT_IN_BOOKS)
    const err = await matchSkattekontoToEntry(supabase as never, COMPANY, 'skv-1', 'je-1').catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('SKATTEKONTO_NOT_IN_BOOKS')
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })
})
