import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  assertSkattekontoInBooks,
  isSkattekontoNotInBooksRefusal,
  readSkattekontoInBooks,
  readSkattekontoInBooksOrDefault,
  skattekontoInBooksFor,
  skattekontoMayStayOutsideBooks,
} from '../skattekonto-in-books'
import { skattekontoRowsInBooks } from '@/lib/skatteverket/skattekonto-open-rows'
import { ENTITY_TYPES } from '@/lib/company/entity-type'

const COMPANY = 'company-1'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('skattekontoInBooksFor', () => {
  it('keeps the skattekonto outside the books only for an enskild firma that chose it', () => {
    expect(skattekontoInBooksFor('enskild_firma', false)).toBe(false)
    expect(skattekontoInBooksFor('enskild_firma', true)).toBe(true)
    expect(skattekontoInBooksFor('enskild_firma', null)).toBe(true)
    expect(skattekontoInBooksFor('enskild_firma', undefined)).toBe(true)
  })

  it('ignores a stored false for every form that may not keep it outside', () => {
    for (const form of ENTITY_TYPES) {
      if (skattekontoMayStayOutsideBooks(form)) continue
      expect(skattekontoInBooksFor(form, false), form).toBe(true)
    }
    expect(skattekontoMayStayOutsideBooks('aktiebolag')).toBe(false)
    expect(skattekontoMayStayOutsideBooks('enskild_firma')).toBe(true)
  })
})

describe('readSkattekontoInBooks', () => {
  it('reads false for an enskild firma that keeps its skattekonto outside the books', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_in_books: false } })
    expect(await readSkattekontoInBooks(supabase as never, COMPANY)).toBe(false)
  })

  it('reads true for an aktiebolag whatever is stored, and for a company without settings', async () => {
    const ab = createQueuedMockSupabase()
    ab.enqueue({ data: { entity_type: 'aktiebolag', skattekonto_in_books: false } })
    expect(await readSkattekontoInBooks(ab.supabase as never, COMPANY)).toBe(true)

    const none = createQueuedMockSupabase()
    none.enqueue({ data: null })
    expect(await readSkattekontoInBooks(none.supabase as never, COMPANY)).toBe(true)
  })

  it('reads true while the column does not exist yet (deploy before migration)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '42703', message: 'column company_settings.skattekonto_in_books does not exist' } })
    expect(await readSkattekontoInBooks(supabase as never, COMPANY)).toBe(true)
  })

  it('throws on any other read error; the defaulting reader answers true and reports it', async () => {
    const failing = createQueuedMockSupabase()
    failing.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    await expect(readSkattekontoInBooks(failing.supabase as never, COMPANY)).rejects.toThrow(/timeout/)

    const defaulting = createQueuedMockSupabase()
    defaulting.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    const onError = vi.fn()
    expect(await readSkattekontoInBooksOrDefault(defaulting.supabase as never, COMPANY, onError)).toBe(true)
    expect(onError).toHaveBeenCalledOnce()
  })
})

describe('assertSkattekontoInBooks', () => {
  it('refuses with SKATTEKONTO_NOT_IN_BOOKS when the skattekonto is outside the books', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_in_books: false } })
    const err = await assertSkattekontoInBooks(supabase as never, COMPANY).catch((e: unknown) => e)
    expect(isSkattekontoNotInBooksRefusal(err)).toBe(true)
    expect((err as { code: string }).code).toBe('SKATTEKONTO_NOT_IN_BOOKS')
  })

  it('lets the booking through when the skattekonto is in the books, or the choice cannot be read', async () => {
    const kept = createQueuedMockSupabase()
    kept.enqueue({ data: { entity_type: 'enskild_firma', skattekonto_in_books: true } })
    await expect(assertSkattekontoInBooks(kept.supabase as never, COMPANY)).resolves.toBeUndefined()

    const unread = createQueuedMockSupabase()
    unread.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    await expect(assertSkattekontoInBooks(unread.supabase as never, COMPANY)).resolves.toBeUndefined()
  })
})

describe('skattekontoRowsInBooks', () => {
  const rows = [{ id: 'skv-1' }, { id: 'skv-2' }]

  it('gives no row of a read that says the skattekonto is outside the books', () => {
    expect(skattekontoRowsInBooks({ booked: rows, in_books: false })).toEqual([])
  })

  it('gives every row otherwise, an older answer without the flag included', () => {
    expect(skattekontoRowsInBooks({ booked: rows, in_books: true })).toEqual(rows)
    expect(skattekontoRowsInBooks({ booked: rows })).toEqual(rows)
    expect(skattekontoRowsInBooks(undefined)).toEqual([])
  })
})
