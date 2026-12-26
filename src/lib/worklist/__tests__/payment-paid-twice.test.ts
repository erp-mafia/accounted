import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const listPaymentsPaidTwice = vi.hoisted(() => vi.fn())
vi.mock('../paid-twice', () => ({ listPaymentsPaidTwice }))

import { countPaymentsPaidTwiceDue, listPaymentsPaidTwiceDue, watchCountFailures } from '../categories'

const supabase = {} as SupabaseClient
const EXTRA = { transaction_id: 't1', purpose: 'salary', payee_name: 'Anna Lindqvist', amount: 25140.25, currency: 'SEK', date: '2026-12-22' }

beforeEach(() => vi.clearAllMocks())

describe('payments that seem to have left the account twice', () => {
  it('are one row each, and as many in the count', async () => {
    listPaymentsPaidTwice.mockResolvedValue([EXTRA])
    expect(await listPaymentsPaidTwiceDue(supabase, 'company-1')).toEqual([EXTRA])
    expect(await countPaymentsPaidTwiceDue(supabase, 'company-1')).toBe(1)
    expect(listPaymentsPaidTwice).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('soft-fail to none when a read breaks, and say that the counts are incomplete', async () => {
    listPaymentsPaidTwice.mockRejectedValue(new Error('timeout'))
    const { result, failed } = await watchCountFailures('company-1', () => listPaymentsPaidTwiceDue(supabase, 'company-1'))
    expect(result).toEqual([])
    expect(failed).toEqual(['payment_paid_twice'])
  })
})
