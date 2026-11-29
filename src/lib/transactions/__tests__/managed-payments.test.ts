import { describe, expect, it, vi } from 'vitest'
import { isManagedPaymentsRow, readWithManagedPayments } from '../managed-payments'

describe('isManagedPaymentsRow', () => {
  it('is a row the Stripe feed marked, and no other', () => {
    expect(isManagedPaymentsRow({ stripe_managed_payments: true })).toBe(true)
    expect(isManagedPaymentsRow({ stripe_managed_payments: false })).toBe(false)
    expect(isManagedPaymentsRow({})).toBe(false)
  })
})

describe('readWithManagedPayments', () => {
  it('reads once when the column is there', async () => {
    const run = vi.fn(async (_with: boolean) => ({ data: { id: 't-1', stripe_managed_payments: true }, error: null }))
    expect(await readWithManagedPayments(run)).toEqual({ data: { id: 't-1', stripe_managed_payments: true }, error: null })
    expect(run.mock.calls.map(([w]) => w)).toEqual([true])
  })

  it('reads again without the column before its migration, and gives every row the default', async () => {
    const run = vi.fn(async (withColumn: boolean) =>
      withColumn
        ? { data: null, error: { code: '42703', message: 'column does not exist' }, count: null }
        : { data: [{ id: 't-1' }, { id: 't-2' }], error: null, count: 2 },
    )
    expect(await readWithManagedPayments(run)).toEqual({
      data: [
        { stripe_managed_payments: false, id: 't-1' },
        { stripe_managed_payments: false, id: 't-2' },
      ],
      error: null,
      count: 2,
    })
    expect(run.mock.calls.map(([w]) => w)).toEqual([true, false])
  })

  it('passes any other error on, without a second read', async () => {
    const run = vi.fn(async (_with: boolean) => ({ data: null, error: { code: '57014', message: 'timeout' } }))
    expect((await readWithManagedPayments(run)).error).toEqual({ code: '57014', message: 'timeout' })
    expect(run).toHaveBeenCalledTimes(1)
  })
})
