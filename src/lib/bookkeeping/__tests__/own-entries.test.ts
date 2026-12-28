/**
 * A company's own verifikat (lib/bookkeeping/own-entries.ts): every posted or
 * reversed verifikat but an import and an opening balance, plus what a mailed
 * SIE file brought.
 */
import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase, withImportedEntries } from '@/tests/helpers'
import { fetchFirstOwnEntryDate, hasOwnEntry, countOwnEntriesSince } from '../own-entries'

const COMPANY = 'co-1'
type Row = Record<string, unknown>

const entry = (id: string, entry_date: string, source_type: string, extra: Row = {}): Row => ({
  id, company_id: COMPANY, entry_date, status: 'posted', source_type, ...extra,
})

function read(entries: Row[], imports: Row[] = []) {
  const { supabase } = createRowsMockSupabase(withImportedEntries({ journal_entries: entries, sie_imports: imports }))
  return fetchFirstOwnEntryDate(supabase as unknown as SupabaseClient, COMPANY)
}

describe('fetchFirstOwnEntryDate', () => {
  it('answers null for a company with only imported verifikat, opening balances, drafts or none', async () => {
    expect(await read([])).toBeNull()
    expect(await read([
      entry('i', '2026-01-10', 'import', { import_batch_id: 'imp-1' }),
      entry('ib', '2026-01-01', 'opening_balance'),
      entry('d', '2026-02-01', 'manual', { status: 'draft' }),
      entry('x', '2026-02-02', 'manual', { company_id: 'co-2' }),
    ], [{ id: 'imp-1', company_id: COMPANY }])).toBeNull()
  })

  it('answers the earliest own verifikat, posted or reversed', async () => {
    expect(await read([
      entry('a', '2026-05-04', 'bank_transaction'),
      entry('b', '2026-03-02', 'manual', { status: 'reversed' }),
      entry('c', '2026-01-01', 'opening_balance'),
    ])).toBe('2026-03-02')
  })

  it('counts a mailed SIE file\'s verifikat as the company\'s own', async () => {
    expect(await read(
      [entry('m', '2026-02-14', 'import', { import_batch_id: 'mailed-1' }), entry('a', '2026-05-04', 'invoice_created')],
      [{ id: 'mailed-1', company_id: COMPANY, mailed_file: true }],
    )).toBe('2026-02-14')
  })

  it('throws when a read fails: an unanswered question is not "nothing booked"', async () => {
    const { supabase, setTable } = createTableMockSupabase()
    setTable('journal_entries', { data: null, error: { message: 'timeout', code: '57014' } })
    setTable('imported_entries', { data: null, error: null })
    await expect(fetchFirstOwnEntryDate(supabase as unknown as SupabaseClient, COMPANY)).rejects.toThrow()
  })
})

describe('hasOwnEntry', () => {
  const has = (entries: Row[], imports: Row[] = []) => {
    const { supabase } = createRowsMockSupabase(withImportedEntries({ journal_entries: entries, sie_imports: imports }))
    return hasOwnEntry(supabase as unknown as SupabaseClient, COMPANY)
  }
  const imported = entry('i', '2026-01-10', 'import', { import_batch_id: 'imp-1' })

  it('is false for imported books, opening balances and drafts', async () => {
    expect(await has([])).toBe(false)
    expect(await has([
      imported,
      entry('ib', '2026-01-01', 'opening_balance'),
      entry('d', '2026-02-01', 'manual', { status: 'draft' }),
    ], [{ id: 'imp-1', company_id: COMPANY }])).toBe(false)
  })

  it('is true for a verifikat booked here, also a reversed one, and for a mailed SIE file\'s', async () => {
    expect(await has([imported, entry('a', '2026-05-04', 'bank_transaction')])).toBe(true)
    expect(await has([entry('b', '2026-03-02', 'manual', { status: 'reversed' })])).toBe(true)
    expect(await has([entry('m', '2026-02-14', 'import', { import_batch_id: 'mailed-1' })], [{ id: 'mailed-1', company_id: COMPANY, mailed_file: true }])).toBe(true)
  })

  it.each(['journal_entries', 'imported_entries'])('throws when the read of %s fails', async (table) => {
    const { supabase, setTable } = createTableMockSupabase()
    setTable(table, { data: null, error: { message: 'timeout', code: '57014' } })
    await expect(hasOwnEntry(supabase as unknown as SupabaseClient, COMPANY)).rejects.toThrow()
  })
})

describe('countOwnEntriesSince', () => {
  const since = '2026-12-25T23:00:00.000Z'

  it('counts what was booked here from the moment on, not what was imported', async () => {
    const at = (id: string, committed_at: string | null, source = 'bank_transaction', over: Partial<Row> = {}) =>
      entry(id, '2026-12-20', source, { committed_at, ...over })
    const { supabase } = createRowsMockSupabase({
      journal_entries: [
        at('a', '2026-12-26T08:00:00.000Z'),
        at('b', since, 'manual'),
        at('r', '2026-12-26T09:00:00.000Z', 'manual', { status: 'reversed' }),
        at('earlier', '2026-12-25T22:59:00.000Z'),
        at('imported', '2026-12-26T08:00:00.000Z', 'import'),
        at('ib', '2026-12-26T08:00:00.000Z', 'opening_balance'),
        at('draft', null, 'manual', { status: 'draft' }),
      ],
    })
    expect(await countOwnEntriesSince(supabase as unknown as SupabaseClient, COMPANY, since)).toBe(3)
  })

  it('throws when the read fails', async () => {
    const { supabase, setTable } = createTableMockSupabase()
    setTable('journal_entries', { count: null, error: { message: 'timeout', code: '57014' } })
    await expect(countOwnEntriesSince(supabase as unknown as SupabaseClient, COMPANY, since)).rejects.toThrow()
  })
})
