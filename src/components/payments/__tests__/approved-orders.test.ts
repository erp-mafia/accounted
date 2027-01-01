import { describe, expect, it } from 'vitest'
import { approvedOrders } from '../approved-orders'

describe('approvedOrders', () => {
  it('marks the approved orders approved and leaves the rest', () => {
    const orders = [
      { id: 'a', status: 'draft', provider: 'northmill' },
      { id: 'b', status: 'draft', provider: 'northmill' },
    ]
    expect(approvedOrders(orders, ['a'])).toEqual([
      { id: 'a', status: 'approved', provider: 'northmill' },
      { id: 'b', status: 'draft', provider: 'northmill' },
    ])
  })

  it('does not change the orders it was given', () => {
    const orders = [{ id: 'a', status: 'draft' }]
    approvedOrders(orders, ['a'])
    expect(orders[0]!.status).toBe('draft')
  })
})
