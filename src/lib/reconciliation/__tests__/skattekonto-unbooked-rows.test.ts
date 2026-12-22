import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { readUnbookedSkattekontoRows } from '../skattekonto-reconciliation'

const COMPANY = 'company-1'
const TODAY = '2026-01-03'

const row = (id: string, over: Record<string, unknown>) => ({
  id,
  company_id: COMPANY,
  status: 'booked',
  journal_entry_id: null,
  is_ignored: false,
  transaktionsdatum: '2026-01-02',
  forfallodatum: null,
  belopp_skatteverket: 100,
  ...over,
})

describe('readUnbookedSkattekontoRows', () => {
  it('reads open rows from the IB date through today only', async () => {
    const { supabase } = createRowsMockSupabase({
      skattekonto_transactions: [
        row('before-ib', { transaktionsdatum: '2024-12-31' }),
        row('at-ib', { transaktionsdatum: '2025-01-01' }),
        row('today', { transaktionsdatum: TODAY }),
        row('future', { transaktionsdatum: '2026-01-04' }),
        row('linked', { journal_entry_id: 'je-1' }),
      ],
    })
    const out = await readUnbookedSkattekontoRows(supabase as never, COMPANY, TODAY, { openingDate: '2025-01-01', maxRows: 100 })
    expect(out.open.map((r) => r.id).sort()).toEqual(['at-ib', 'today'])
  })

  it('reads only the upcoming charges due within the IB date and today (due day, else the transaction day)', async () => {
    const up = (id: string, transaktionsdatum: string, forfallodatum: string | null) => row(id, { status: 'upcoming', transaktionsdatum, forfallodatum })
    const { supabase, findCalls } = createRowsMockSupabase({
      skattekonto_transactions: [
        up('due-today', '2025-12-01', TODAY),
        up('due-later', '2025-12-01', '2026-02-12'),
        up('due-before-ib', '2024-11-01', '2024-12-12'),
        up('no-due-past', '2025-06-01', null),
        up('no-due-future', '2026-03-01', null),
        up('no-due-before-ib', '2024-06-01', null),
      ],
    })
    const out = await readUnbookedSkattekontoRows(supabase as never, COMPANY, TODAY, { openingDate: '2025-01-01', maxRows: 100 })
    expect(out.upcoming.map((r) => r.id).sort()).toEqual(['due-today', 'no-due-past'])
    // The window is in the query, not applied afterwards.
    expect(findCalls('skattekonto_transactions', 'lte')).toEqual(
      expect.arrayContaining([
        ['forfallodatum', TODAY],
        ['transaktionsdatum', TODAY],
      ]),
    )
    expect(findCalls('skattekonto_transactions', 'gte')).toEqual(
      expect.arrayContaining([
        ['forfallodatum', '2025-01-01'],
        ['transaktionsdatum', '2025-01-01'],
      ]),
    )
  })

  it('without an IB bounds the reads by today alone', async () => {
    const { supabase } = createRowsMockSupabase({
      skattekonto_transactions: [
        row('old', { transaktionsdatum: '2019-01-01' }),
        row('old-upcoming', { status: 'upcoming', transaktionsdatum: '2019-01-01', forfallodatum: '2019-02-12' }),
        row('future-upcoming', { status: 'upcoming', transaktionsdatum: '2026-01-01', forfallodatum: '2026-01-12' }),
      ],
    })
    const out = await readUnbookedSkattekontoRows(supabase as never, COMPANY, TODAY, { openingDate: null, maxRows: 100 })
    expect(out.open.map((r) => r.id)).toEqual(['old'])
    expect(out.upcoming.map((r) => r.id)).toEqual(['old-upcoming'])
  })

  it('throws past the cap on the open rows instead of returning a partial read', async () => {
    const { supabase } = createRowsMockSupabase({
      skattekonto_transactions: [row('a', {}), row('b', {}), row('c', {})],
    })
    await expect(readUnbookedSkattekontoRows(supabase as never, COMPANY, TODAY, { openingDate: null, maxRows: 2 })).rejects.toThrow(
      /more than 2 open skattekonto rows/,
    )
  })

  it('throws past the cap on the upcoming rows instead of returning a partial read', async () => {
    const up = (id: string) => row(id, { status: 'upcoming', forfallodatum: '2026-01-01' })
    const { supabase } = createRowsMockSupabase({
      skattekonto_transactions: [up('a'), up('b'), up('c')],
    })
    await expect(readUnbookedSkattekontoRows(supabase as never, COMPANY, TODAY, { openingDate: null, maxRows: 2 })).rejects.toThrow(
      /more than 2 upcoming skattekonto rows/,
    )
  })

  it('reads exactly the cap without throwing', async () => {
    const { supabase } = createRowsMockSupabase({
      skattekonto_transactions: [row('a', {}), row('b', {})],
    })
    const out = await readUnbookedSkattekontoRows(supabase as never, COMPANY, TODAY, { openingDate: null, maxRows: 2 })
    expect(out.open).toHaveLength(2)
  })

  it('throws on a failed read', async () => {
    const { supabase } = createTableMockSupabase({
      skattekonto_transactions: { data: null, error: { message: 'timeout', code: '57014' } },
    })
    await expect(readUnbookedSkattekontoRows(supabase as never, COMPANY, TODAY, { openingDate: null, maxRows: 2 })).rejects.toBeTruthy()
  })
})
