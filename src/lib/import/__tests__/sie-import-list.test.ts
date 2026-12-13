import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { listSIEImports } from '../sie-import-list'

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, filename: `${id}.se`, status: 'completed', job_state: 'completed', job_kind: 'import',
  fiscal_period_id: 'fp-1', fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31',
  transactions_count: 12, base_import_id: null, error_message: null,
  created_at: '2026-12-01T08:00:00.000Z', imported_at: '2026-12-01T08:01:00.000Z', undone_at: null, ...over,
})

function listing(rows: unknown[] | null, error: unknown = null) {
  const mock = createTableMockSupabase({ sie_imports: { data: rows, error } })
  return { ...mock, list: (page = { limit: 2, cursor: null as string | null }) =>
    listSIEImports(mock.supabase as unknown as SupabaseClient, 'company-1', page) }
}

beforeEach(() => vi.clearAllMocks())

describe('listSIEImports', () => {
  it('reads only the company\'s imports, newest first', async () => {
    const { list, findCalls } = listing([row('a')])
    const { imports, nextCursor } = await list()
    expect(findCalls('sie_imports', 'eq')).toEqual([['company_id', 'company-1'], ['job_kind', 'import']])
    expect(findCalls('sie_imports', 'order')[0]).toEqual(['created_at', expect.objectContaining({ ascending: false })])
    expect(nextCursor).toBeNull()
    expect(imports).toEqual([{
      import_id: 'a', filename: 'a.se', in_place: true, status: 'completed', job_state: 'completed',
      fiscal_period_id: 'fp-1', fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31',
      vouchers_written: 12, base_import_id: null, error_message: null,
      created_at: '2026-12-01T08:00:00.000Z', imported_at: '2026-12-01T08:01:00.000Z', undone_at: null,
    }])
  })

  it('says which imports stand in the books', async () => {
    const { list } = listing([
      row('done'),
      row('legacy', { job_state: null }),
      row('undoing', { job_state: 'undoing' }),
      row('undone', { status: 'undone', job_state: 'undone' }),
      row('running', { status: 'pending', job_state: 'running' }),
      row('failed', { status: 'failed', job_state: 'failed' }),
    ])
    const { imports } = await list({ limit: 50, cursor: null })
    expect(imports.filter((i) => i.in_place).map((i) => i.import_id)).toEqual(['done', 'legacy'])
  })

  it('answers one page and a cursor for the next', async () => {
    const { list, findCall } = listing([row('a'), row('b'), row('c')])
    const { imports, nextCursor } = await list()
    expect(findCall('sie_imports', 'limit')).toEqual([3])
    expect(imports.map((i) => i.import_id)).toEqual(['a', 'b'])
    expect(nextCursor).toEqual(expect.any(String))
  })

  it('throws when the imports cannot be read', async () => {
    await expect(listing(null, { message: 'boom' }).list()).rejects.toMatchObject({ message: 'boom' })
  })
})
