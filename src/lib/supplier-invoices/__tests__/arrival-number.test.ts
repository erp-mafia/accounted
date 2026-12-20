import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { insertWithArrivalNumber } from '../arrival-number'

const COMPANY = 'company-1'
const refused = (index: string) => ({
  data: null,
  error: { code: '23505', message: `duplicate key value violates unique constraint "${index}"` },
})
const TAKEN = refused('idx_supplier_invoices_company_arrival_number')

/** A register that answers the largest number plus one and, like the index, lets each number in once. */
function register(taken: number[] = []) {
  const numbers = new Set(taken)
  const rpc = vi.fn(async () => ({ data: Math.max(0, ...numbers) + 1, error: null }))
  const insert = vi.fn(async (n: number) => {
    if (numbers.has(n)) return TAKEN
    numbers.add(n)
    return { data: { id: `invoice-${n}` }, error: null }
  })
  return { numbers, rpc, insert, supabase: { rpc } as unknown as SupabaseClient }
}

describe('insertWithArrivalNumber', () => {
  it('gives invoices registered at the same moment a number each, every one written once', async () => {
    const { numbers, rpc, insert, supabase } = register([41])
    const results = await Promise.all(
      Array.from({ length: 4 }, () => insertWithArrivalNumber(supabase, COMPANY, insert)),
    )
    // The race happened: more were drawn than there are invoices.
    expect(rpc.mock.calls.length).toBeGreaterThan(4)
    expect(results.map((r) => r.drawn && r.arrivalNumber).sort()).toEqual([42, 43, 44, 45])
    expect(results.every((r) => r.error === null)).toBe(true)
    expect([...numbers]).toEqual([41, 42, 43, 44, 45])
  })

  it.each([
    ['the supplier invoice number', refused('idx_supplier_invoices_company_supplier_number')],
    ['a self-billing draft', refused('idx_supplier_invoices_self_billing_draft')],
    ['something else', { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } }],
  ])('answers a refusal over %s at once', async (_name, refusal) => {
    const { supabase } = register()
    const insert = vi.fn(async () => refusal)
    expect(await insertWithArrivalNumber(supabase, COMPANY, insert)).toEqual({ drawn: true, arrivalNumber: 1, ...refusal })
    expect(insert).toHaveBeenCalledTimes(1)
  })

  it('tries no further when the caller says the invoice is no longer right', async () => {
    const { supabase } = register()
    const insert = vi.fn(async () => TAKEN)
    expect(await insertWithArrivalNumber(supabase, COMPANY, insert, async () => false)).toMatchObject({ drawn: true, error: TAKEN.error })
    expect(insert).toHaveBeenCalledTimes(1)
  })

  it('gives up after ten numbers and answers the refusal', async () => {
    const { supabase } = register()
    const insert = vi.fn(async () => TAKEN)
    expect(await insertWithArrivalNumber(supabase, COMPANY, insert)).toMatchObject({ drawn: true, error: TAKEN.error })
    expect(insert).toHaveBeenCalledTimes(10)
  })

  it.each([
    ['the number cannot be read', { data: null, error: { message: 'boom' } }],
    ['the database answers none', { data: null, error: null }],
  ])('inserts nothing when %s', async (_name, answer) => {
    const insert = vi.fn()
    const supabase = { rpc: vi.fn(async () => answer) } as unknown as SupabaseClient
    expect(await insertWithArrivalNumber(supabase, COMPANY, insert)).toEqual({ drawn: false, error: answer.error })
    expect(insert).not.toHaveBeenCalled()
  })
})
