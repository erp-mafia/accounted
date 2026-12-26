import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { bokslutAvsattningVoucher, bokslutTaxVoucher } from '../bokslut-tax-voucher'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const read = (bookedTax: number) =>
  bokslutTaxVoucher(supabase as unknown as SupabaseClient, 'company-1', 'period-1', bookedTax)

const voucher = (amount: number) => ({
  id: 'tax-1',
  voucher_series: 'I',
  voucher_number: 4,
  entry_date: '2025-12-31',
  lines: [
    { account_number: '8910', debit_amount: amount, credit_amount: 0 },
    { account_number: '2512', debit_amount: 0, credit_amount: amount },
  ],
})

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('bokslutTaxVoucher', () => {
  it('names the verifikat that holds the whole booked tax', async () => {
    enqueue({ data: voucher(20_600), error: null })
    expect(await read(20_600)).toEqual({ id: 'tax-1', voucher: 'I4', date: '2025-12-31' })
  })

  it('names none when part of the tax was booked another way', async () => {
    enqueue({ data: voucher(20_600), error: null })
    expect(await read(25_000)).toBeNull()
  })

  it('names none when the step booked no tax', async () => {
    enqueue({ data: null, error: null })
    expect(await read(20_600)).toBeNull()
  })

  it('does not take a failed read for no verifikat', async () => {
    enqueue({ data: null, error: { message: 'timeout', code: '57014' } })
    await expect(read(20_600)).rejects.toThrow()
  })
})

describe('bokslutAvsattningVoucher', () => {
  const readAvsattning = (booked: number) =>
    bokslutAvsattningVoucher(supabase as unknown as SupabaseClient, 'company-1', 'period-1', booked)
  const avsattning = (id: string, amount: number) => ({
    ...voucher(amount),
    id,
    lines: [
      { account_number: '8811', debit_amount: amount, credit_amount: 0 },
      { account_number: '2125', debit_amount: 0, credit_amount: amount },
    ],
  })

  it('names the verifikat that holds the whole avsättning, and none when it holds a part of it', async () => {
    enqueue({ data: [avsattning('fond-1', 137_500)], error: null })
    expect(await readAvsattning(137_500)).toEqual({ id: 'fond-1', voucher: 'I4', date: '2025-12-31' })
    enqueue({ data: [avsattning('fond-1', 137_500)], error: null })
    expect(await readAvsattning(150_000)).toBeNull()
    enqueue({ data: [avsattning('fond-1', 137_500), avsattning('fond-2', 0)], error: null })
    expect(await readAvsattning(137_500)).toBeNull()
  })

  it('names none when the step booked no avsättning, and does not take a failed read for that', async () => {
    enqueue({ data: [], error: null })
    expect(await readAvsattning(137_500)).toBeNull()
    enqueue({ data: null, error: { message: 'timeout', code: '57014' } })
    await expect(readAvsattning(137_500)).rejects.toThrow()
  })
})
