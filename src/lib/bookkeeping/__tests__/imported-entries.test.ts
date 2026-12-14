import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { mailedFileBatches, mailedFileSyncOverlap, previousSystemEntries } from '../imported-entries'

const WINDOW = { fromDate: '2026-10-01', toDate: '2026-10-31' }

describe('previousSystemEntries', () => {
  it('reads imported_entries whose mailed_file is not true: a verifikat without an import batch counts', () => {
    const { supabase, findCall } = createTableMockSupabase()
    previousSystemEntries(supabase as unknown as SupabaseClient, 'id, entry_date', { count: 'exact', head: true })
    expect(findCall('imported_entries', 'select')).toEqual(['id, entry_date', { count: 'exact', head: true }])
    expect(findCall('imported_entries', 'not')).toEqual(['mailed_file', 'is', true])
  })
})

describe('mailedFileSyncOverlap', () => {
  const log = () => ({ error: vi.fn() })

  it('asks only the accounts read, for the window, among the mailed files\' verifikat', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      imported_entries: { data: [{ id: 'k1' }] },
      journal_entry_lines: { data: [{ id: 'l1', journal_entry_id: 'k1', account_number: '1930' }] },
    })
    expect(await mailedFileSyncOverlap(supabase as unknown as SupabaseClient, 'company-1', ['1930'], WINDOW, log())).toBe(true)
    expect(findCalls('imported_entries', 'eq')).toEqual([['mailed_file', true], ['company_id', 'company-1'], ['status', 'posted']])
    expect(findCalls('imported_entries', 'gte')).toEqual([['entry_date', '2026-10-01']])
    expect(findCalls('imported_entries', 'lte')).toEqual([['entry_date', '2026-10-31']])
    expect(findCalls('journal_entry_lines', 'in')).toEqual([['journal_entry_id', ['k1']], ['account_number', ['1930']]])
  })

  it('asks every bank account of the company for an account whose ledger account is not known', async () => {
    const { supabase, findCalls, tables } = createTableMockSupabase({
      cash_accounts: { data: [{ ledger_account: '1930' }, { ledger_account: '1940' }] },
      imported_entries: { data: [{ id: 'k1' }] },
      journal_entry_lines: { data: [] },
    })
    expect(await mailedFileSyncOverlap(supabase as unknown as SupabaseClient, 'company-1', [undefined], WINDOW, log())).toBe(false)
    expect(tables()).toContain('cash_accounts')
    expect(findCalls('journal_entry_lines', 'in')).toContainEqual(['account_number', ['1930', '1940']])
  })

  it('reads nothing for a company without a mailed file in the window', async () => {
    const { supabase, tables } = createTableMockSupabase({ imported_entries: { data: [] } })
    expect(await mailedFileSyncOverlap(supabase as unknown as SupabaseClient, 'company-1', ['1930'], WINDOW, log())).toBe(false)
    expect(tables()).toEqual(['imported_entries'])
  })

  it('counts an unanswered read as an overlap, and says so', async () => {
    const { supabase } = createTableMockSupabase({ imported_entries: { data: null, error: { message: 'statement timeout' } } })
    const errors = log()
    expect(await mailedFileSyncOverlap(supabase as unknown as SupabaseClient, 'company-1', ['1930'], WINDOW, errors)).toBe(true)
    expect(errors.error).toHaveBeenCalledWith(
      'mailed SIE file overlap check failed: treating the window as covered by its verifikat',
      expect.objectContaining({ companyId: 'company-1' }),
    )
  })
})

describe('mailedFileBatches', () => {
  it('names the batches that are a mailed file\'s import, asked in slices of the company\'s own', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ sie_imports: { data: [{ id: 'b2' }] } })
    const mailed = await mailedFileBatches(supabase as unknown as SupabaseClient, 'company-1', ['b1', 'b2', null, 'b2'])
    expect([...mailed]).toEqual(['b2'])
    expect(findCalls('sie_imports', 'eq')).toEqual([['company_id', 'company-1'], ['mailed_file', true]])
    expect(findCalls('sie_imports', 'in')).toEqual([['id', ['b1', 'b2']]])
  })
})
