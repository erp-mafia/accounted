import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
const { balance } = vi.hoisted(() => ({ balance: vi.fn() }))
vi.mock('@/lib/bookkeeping/account-balance', () => ({ accountBalanceThrough: balance }))
import { payoutPots } from '../payout-pots'
// Debit minus credit, as the ledger reads it: a debt is negative.
let books: Record<string, number | null>
let entity: string, orders: unknown[]
const order = (id: string, amount: number, payout_type: string, debit: unknown = null) =>
  ({ id, idempotency_key: `key-${id}`, amount, transfer_snapshot: { payout_type }, debit })
let db: ReturnType<typeof createTableMockSupabase>
const read = (own?: { orderId?: string; idempotencyKey?: string }) => {
  db = createTableMockSupabase({ companies: { data: { entity_type: entity } }, payment_orders: { data: orders } })
  return payoutPots(db.supabase as unknown as SupabaseClient, 'company-1', '2026-12-10', own)
}
beforeEach(() => {
  entity = 'aktiebolag'; orders = []; books = { '2893': -1000.5, '2820': -200, '2898': -5000, '2821': 300 }
  balance.mockReset().mockImplementation(async (_db: unknown, _company: string, account: string) => books[account] ?? (account in books ? null : 0))
})
describe('payout pots', () => {
  it('shows what is booked per pot for a limited company', async () => {
    expect(await read()).toEqual([
      { type: 'expense', accounts: ['2893', '2820'], booked_ore: 120050, reserved_ore: 0, available_ore: 120050 },
      { type: 'dividend', accounts: ['2898'], booked_ore: 500000, reserved_ore: 0, available_ore: 500000 },
      { type: 'salary', accounts: ['2821'], booked_ore: -30000, reserved_ore: 0, available_ore: -30000 },
    ])
    expect(balance).toHaveBeenCalledWith(db.supabase, 'company-1', '2898', '2026-12-10')
  })
  it('never counts the equity of a sole trader as money owed', async () => {
    entity = 'enskild_firma'
    expect((await read())[0]).toMatchObject({ accounts: ['2820'], booked_ore: 20000 })
  })
  it('holds the amount of every open payout until its debit is booked', async () => {
    orders = [order('draft', 100, 'dividend'), order('unbooked', 50.25, 'dividend', { journal_entry_id: null }),
      order('booked', 900, 'dividend', { journal_entry_id: 'entry' }), order('salary', 10, 'salary')]
    expect((await read())[1]).toMatchObject({ booked_ore: 500000, reserved_ore: 15025, available_ore: 484975 })
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(db.findCalls('payment_orders', 'not')).toContainEqual(['status', 'in', '(cancelled,failed,rejected)'])
  })
  it('does not count the checked payout against itself', async () => {
    orders = [order('a', 100, 'dividend'), order('b', 200, 'dividend')]
    expect((await read({ orderId: 'a' }))[1]!.reserved_ore).toBe(20000)
    expect((await read({ idempotencyKey: 'key-b' }))[1]!.reserved_ore).toBe(10000)
  })
  it('throws instead of reporting zero when a balance cannot be read', async () => {
    books['2898'] = null
    await expect(read()).rejects.toThrow('could not be read')
  })
})
