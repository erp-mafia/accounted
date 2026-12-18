import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FULLY_PAID_EPSILON } from '@/lib/bookkeeping/supplier-invoice-rest-status'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { openSupplierCreditsBeside, openSupplierCreditsOrNone } from '../open-credits'

const { supabase, enqueueMany, reset, findCalls } = createQueuedMockSupabase()

const credit = (over: Record<string, unknown> = {}) => ({
  id: 'cre-1',
  supplier_id: 'sup-1',
  supplier_invoice_number: 'K-1',
  arrival_number: 8,
  currency: 'SEK',
  remaining_amount: -500,
  invoice_date: '2026-05-10',
  supplier: { name: 'Leverantör AB' },
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('openSupplierCreditsBeside', () => {
  it("gives the paid suppliers' open credits with what each has left, above zero, oldest first", async () => {
    enqueueMany([
      { data: [{ supplier_id: 'sup-1' }, { supplier_id: 'sup-2' }, { supplier_id: 'sup-1' }] },
      {
        data: [
          credit({ id: 'cre-2', supplier_id: 'sup-2', invoice_date: '2026-05-20', remaining_amount: -120.5, supplier: [{ name: 'Annan AB' }] }),
          credit(),
        ],
      },
    ])
    expect(await openSupplierCreditsBeside(supabase as never, 'co-1', ['inv-1', 'inv-2', 'inv-3'])).toEqual([
      { supplier_invoice_id: 'cre-1', supplier_id: 'sup-1', supplier_name: 'Leverantör AB', number: 'K-1', arrival_number: 8, currency: 'SEK', remaining_amount: 500 },
      { supplier_invoice_id: 'cre-2', supplier_id: 'sup-2', supplier_name: 'Annan AB', number: 'K-1', arrival_number: 8, currency: 'SEK', remaining_amount: 120.5 },
    ])
  })

  it('asks for kronor and more than öre-dust before the limit, so a qualifying credit is never crowded out', async () => {
    enqueueMany([{ data: [{ supplier_id: 'sup-1' }] }, { data: [credit()] }])
    await openSupplierCreditsBeside(supabase as never, 'co-1', ['inv-1'])
    expect(findCalls('supplier_invoices', 'eq')).toContainEqual(['currency', 'SEK'])
    expect(findCalls('supplier_invoices', 'lt')).toContainEqual(['remaining_amount', -FULLY_PAID_EPSILON])
  })

  it('leaves out a credit with only öre-dust left', async () => {
    enqueueMany([{ data: [{ supplier_id: 'sup-1' }] }, { data: [credit({ remaining_amount: -0.001 })] }])
    expect(await openSupplierCreditsBeside(supabase as never, 'co-1', ['inv-1'])).toEqual([])
  })

  it('leaves out a credit in another currency than kronor, which set-off does not take', async () => {
    enqueueMany([{ data: [{ supplier_id: 'sup-1' }] }, { data: [credit({ id: 'cre-eur', currency: 'EUR' }), credit()] }])
    expect((await openSupplierCreditsBeside(supabase as never, 'co-1', ['inv-1'])).map((c) => c.supplier_invoice_id)).toEqual(['cre-1'])
  })

  it('reads nothing when nothing is paid, and no credits when the invoices have no supplier', async () => {
    expect(await openSupplierCreditsBeside(supabase as never, 'co-1', [])).toEqual([])
    expect(supabase.from).not.toHaveBeenCalled()
    enqueueMany([{ data: [{ supplier_id: null }] }])
    expect(await openSupplierCreditsBeside(supabase as never, 'co-1', ['inv-1'])).toEqual([])
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('throws when a read fails, never "no open credit"', async () => {
    enqueueMany([{ data: null, error: { message: 'down' } }])
    await expect(openSupplierCreditsBeside(supabase as never, 'co-1', ['inv-1'])).rejects.toMatchObject({ message: 'down' })
    enqueueMany([{ data: [{ supplier_id: 'sup-1' }] }, { data: null, error: { message: 'credits down' } }])
    await expect(openSupplierCreditsBeside(supabase as never, 'co-1', ['inv-1'])).rejects.toMatchObject({ message: 'credits down' })
  })
})

describe('openSupplierCreditsOrNone', () => {
  it('leaves the notice out of a preview when the read fails, and logs it', async () => {
    const log = { warn: vi.fn() }
    enqueueMany([{ data: null, error: { message: 'down' } }])
    expect(await openSupplierCreditsOrNone(supabase as never, 'co-1', ['inv-1'], log)).toEqual([])
    expect(log.warn).toHaveBeenCalledWith('open supplier credits not read', { reason: 'down' })
  })
})
