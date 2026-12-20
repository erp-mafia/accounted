/**
 * The capital view tells which step of each dividend has no posted verifikat
 * (unposted_step), from the verifikat the dividend itself names.
 */
import { expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/bolaget/people', () => ({ loadRegisterParties: vi.fn(async () => new Map()) }))
vi.mock('../contributions', () => ({ loadContributions: vi.fn(async () => []) }))
vi.mock('../capital-changes', () => ({ loadCapitalChanges: vi.fn(async () => []) }))

const { loadCapitalView } = await import('../view')

it('each dividend carries its own unfinished step, and null when it has none', async () => {
  const dividend = (id: string, status: string, decision_entry_id: string | null, payout_entry_id: string | null = null, origin = 'register') => ({ id, status, origin, decision_entry_id, payout_entry_id, total_amount: '100.00' })
  const mock = createTableMockSupabase({
    dividends: {
      data: [
        dividend('decided', 'decided', null),
        dividend('booked', 'booked', 'je-posted'),
        dividend('no-name', 'booked', null),
        dividend('draft', 'booked', 'je-draft'),
        dividend('paid', 'paid', 'je-posted', 'je-reversed'),
        dividend('payout-draft', 'paid', 'je-posted', 'je-draft'),
        dividend('from-ledger', 'paid', null, null, 'ledger'),
      ],
    },
    dividend_distributions: { data: [] },
    journal_entries: { data: [{ id: 'je-posted', status: 'posted' }, { id: 'je-draft', status: 'draft' }, { id: 'je-reversed', status: 'reversed' }] },
  })
  const view = await loadCapitalView({ supabase: mock.supabase, companyId: 'c', userId: 'u', log: console } as unknown as OperationContext)
  expect(Object.fromEntries(view.dividends.map((d) => [d.dividend_id, d.unposted_step]))).toEqual({
    decided: null,
    booked: null,
    'no-name': 'decision',
    draft: 'decision',
    paid: null,
    'payout-draft': 'payout',
    'from-ledger': null,
  })
})
