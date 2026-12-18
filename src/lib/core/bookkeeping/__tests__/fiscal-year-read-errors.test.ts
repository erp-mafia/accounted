import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { createFiscalPeriod, updateFiscalPeriod } from '@/lib/core/bookkeeping/fiscal-year-service'

/**
 * A read that fails for a moment answers `{ data: null, error }`. Before, the
 * create and re-date doors read that as "no other year": no overlap, no
 * neighbour to stay contiguous with, so a year could be placed or moved
 * where the checks would have refused it.
 */

const COMPANY = 'company-1'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger
const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }

const year = (id: string, start: string, end: string) => ({
  id,
  company_id: COMPANY,
  name: id,
  period_start: start,
  period_end: end,
  is_closed: false,
  locked_at: null,
  closed_externally: false,
  closing_entry_id: null,
  opening_balances_set: false,
  previous_period_id: null,
})

/**
 * Two stored years, with the fiscal_periods read selecting `columns`
 * answering an error. The other fiscal_periods reads are filtered as
 * PostgREST would.
 */
function companyWithFailingRead(columns: string) {
  const years = [year('fy2025', '2025-01-01', '2025-12-31'), year('fy2026', '2026-01-01', '2026-12-31')]
  const fiscalPeriods: TableMockResolver = (chain) => {
    if (chain.some((c) => c.method === 'select' && c.args[0] === columns)) return { data: null, error: TIMEOUT }
    let rows: Array<Record<string, unknown>> = years
    for (const { method, args } of chain) {
      const [column, value] = args as [string, unknown]
      if (method === 'eq') rows = rows.filter((r) => r[column] === value)
      if (method === 'neq') rows = rows.filter((r) => r[column] !== value)
      if (method === 'lte') rows = rows.filter((r) => String(r[column]) <= String(value))
      if (method === 'gte') rows = rows.filter((r) => String(r[column]) >= String(value))
    }
    const single = chain.some((c) => c.method === 'single' || c.method === 'maybeSingle')
    return { data: single ? (rows[0] ?? null) : rows, error: null }
  }
  const { supabase } = createTableMockSupabase({
    fiscal_periods: fiscalPeriods,
    companies: { data: { id: COMPANY, entity_type: 'aktiebolag' } },
    company_settings: { data: { entity_type: 'aktiebolag', bookkeeping_locked_through: null } },
  })
  return { client: supabase as never, rpc: supabase.rpc }
}

const ctx = (supabase: never) => ({ supabase, companyId: COMPANY, userId: 'user-1', log })

describe('createFiscalPeriod: a failed overlap read', () => {
  it('stops instead of reading as no overlapping year', async () => {
    const { client } = companyWithFailingRead('id, name')
    const outcome = await createFiscalPeriod(ctx(client), { name: '2027', period_start: '2027-01-01', period_end: '2027-12-31' }, {
      dryRun: true,
    })
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
  })
})

describe('updateFiscalPeriod: a failed read', () => {
  it('of the neighbouring years stops instead of letting a re-date open a gap', async () => {
    const { client, rpc } = companyWithFailingRead('id, period_start, period_end, previous_period_id')
    const outcome = await updateFiscalPeriod(ctx(client), 'fy2026', { period_start: '2026-02-01' })
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('of the other years stops instead of granting the first year its exceptions', async () => {
    const { client, rpc } = companyWithFailingRead('period_start')
    const outcome = await updateFiscalPeriod(ctx(client), 'fy2026', { period_start: '2026-02-01' })
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('of the year itself answers a failure, not "no such period"', async () => {
    const { client, rpc } = companyWithFailingRead('*')
    const outcome = await updateFiscalPeriod(ctx(client), 'fy2026', { period_start: '2026-02-01' })
    expect(outcome).toMatchObject({ ok: false, code: 'FISCAL_PERIOD_UPDATE_FAILED' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a year that is not there is still PERIOD_NOT_FOUND', async () => {
    const { client } = companyWithFailingRead('none')
    const outcome = await updateFiscalPeriod(ctx(client), 'fy-missing', { period_start: '2026-02-01' })
    expect(outcome).toMatchObject({ ok: false, code: 'PERIOD_NOT_FOUND' })
  })
})
