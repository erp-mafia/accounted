import { describe, it, expect, vi } from 'vitest'
import { readReversingVouchers, reversedByMap, reversingIdsOf } from '../reversed-by'

describe('reversingIdsOf', () => {
  it('takes the reversing id of the reversed rows only', () => {
    const ids = reversingIdsOf([
      { id: 'a', status: 'reversed', reversed_by_id: 's1' },
      { id: 'b', status: 'posted', reversed_by_id: null },
      // A posted row never carries one; if it did it would not be named.
      { id: 'c', status: 'posted', reversed_by_id: 's2' },
      { id: 'd', status: 'reversed', reversed_by_id: null },
    ])
    expect([...ids]).toEqual([['a', 's1']])
  })
})

describe('reversedByMap', () => {
  it('keys the reversing verifikat by the reversed row, and skips one without a number', () => {
    const map = reversedByMap(
      new Map([
        ['a', 's1'],
        ['b', 's2'],
        ['c', 'missing'],
      ]),
      [
        { id: 's1', voucher_series: 'A', voucher_number: 414 },
        { id: 's2', voucher_series: 'A', voucher_number: 0 },
      ],
    )
    expect(map).toEqual({ a: { id: 's1', voucher_series: 'A', voucher_number: 414 } })
  })
})

describe('readReversingVouchers', () => {
  function client(result: { data: unknown; error: unknown }) {
    const calls: Array<[string, ...unknown[]]> = []
    const chain: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'in']) {
      chain[method] = (...args: unknown[]) => {
        calls.push([method, ...args])
        return chain
      }
    }
    chain.then = (resolve: (value: unknown) => void) => resolve(result)
    const from = vi.fn(() => chain)
    return { supabase: { from } as never, from, calls }
  }

  it('reads nothing when no row is reversed', async () => {
    const { supabase, from } = client({ data: [], error: null })
    expect(await readReversingVouchers(supabase, 'company-1', [{ id: 'a', status: 'posted', reversed_by_id: null }])).toEqual({})
    expect(from).not.toHaveBeenCalled()
  })

  it('reads the reversing verifikat in the company, once per id', async () => {
    const { supabase, from, calls } = client({ data: [{ id: 's1', voucher_series: 'B', voucher_number: 12 }], error: null })
    const map = await readReversingVouchers(supabase, 'company-1', [
      { id: 'a', status: 'reversed', reversed_by_id: 's1' },
      { id: 'b', status: 'reversed', reversed_by_id: 's1' },
    ])
    expect(from).toHaveBeenCalledWith('journal_entries')
    expect(calls).toContainEqual(['eq', 'company_id', 'company-1'])
    expect(calls).toContainEqual(['in', 'id', ['s1']])
    expect(map).toEqual({
      a: { id: 's1', voucher_series: 'B', voucher_number: 12 },
      b: { id: 's1', voucher_series: 'B', voucher_number: 12 },
    })
  })

  it('throws a failed read', async () => {
    const { supabase } = client({ data: null, error: { message: 'down' } })
    await expect(
      readReversingVouchers(supabase, 'company-1', [{ id: 'a', status: 'reversed', reversed_by_id: 's1' }]),
    ).rejects.toEqual({ message: 'down' })
  })
})
