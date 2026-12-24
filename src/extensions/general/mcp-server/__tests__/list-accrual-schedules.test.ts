/**
 * Pin tests for gnubok_list_accrual_schedules.
 *
 * The scope mapping is load-bearing: tools missing from TOOL_SCOPE_MAP are
 * usable by ANY API key, so the reports:read pin guards against the tool
 * silently becoming scope-less again.
 *
 * What is left is accrualRemaining, the figure "Ändra periodisering" and the
 * periodiseringar page show for the same schedule.
 */
import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { tools } from '../server'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { computeInstallments } from '@/lib/bookkeeping/accruals/compute'

describe('gnubok_list_accrual_schedules: registration', () => {
  it('is registered and read-only', () => {
    const tool = tools.find((t) => t.name === 'gnubok_list_accrual_schedules')
    expect(tool).toBeDefined()
    expect(tool?.annotations.readOnlyHint).toBe(true)
    expect(tool?.annotations.destructiveHint).toBe(false)
  })

  it('is mapped to reports:read scope', () => {
    expect(TOOL_SCOPE_MAP.gnubok_list_accrual_schedules).toBe('reports:read')
  })
})

describe('gnubok_list_accrual_schedules: what is left', () => {
  const scheduleRow = (id: string, status: string, total: number, periodEnd: string, posted: number) => ({
    id,
    status,
    total_amount: total,
    installments: computeInstallments(total, '2026-01-01', periodEnd).map((m, i) => ({
      ...m,
      status: i < posted ? 'posted' : status === 'cancelled' ? 'cancelled' : 'pending',
    })),
  })

  async function list(rows: unknown[]) {
    const tool = tools.find((t) => t.name === 'gnubok_list_accrual_schedules')!
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: rows })
    return (await tool.execute({ status: 'all' }, 'company-1', 'user-1', supabase as never)) as {
      schedules: Array<{ id: string; dissolved_amount: number; remaining_amount: number }>
      count: number
    }
  }

  it('answers the posted months and the rest, and nothing left on a cancelled schedule', async () => {
    const { schedules, count } = await list([
      scheduleRow('none-posted', 'active', 25000, '2026-12-31', 0),
      scheduleRow('one-posted', 'active', 25000, '2026-12-31', 1),
      scheduleRow('all-posted', 'completed', 25000, '2026-12-31', 12),
      scheduleRow('credited', 'cancelled', 25000, '2026-12-31', 1),
    ])
    expect(count).toBe(4)
    expect(schedules.map(({ id, dissolved_amount, remaining_amount }) => ({ id, dissolved_amount, remaining_amount }))).toEqual([
      { id: 'none-posted', dissolved_amount: 0, remaining_amount: 25000 },
      { id: 'one-posted', dissolved_amount: 2083.34, remaining_amount: 22916.66 },
      { id: 'all-posted', dissolved_amount: 25000, remaining_amount: 0 },
      { id: 'credited', dissolved_amount: 2083.34, remaining_amount: 0 },
    ])
  })

  it('is exact to the öre on a total near the column ceiling: the two add up to the total', async () => {
    const { schedules } = await list([scheduleRow('ceiling', 'active', 9000000000000.32, '2028-12-31', 35)])
    expect(schedules[0].remaining_amount).toBe(250000000000)
    expect(schedules[0].dissolved_amount).toBe(8750000000000.32)
  })
})
