/**
 * A read that fails for a moment answers { data: null, error }: these paths
 * stop on it instead of reading the failure as "there is nothing".
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))

import { cancelForClosedInvoice } from '../release'
import { loadSigningLinkBasket, type PaymentSigningLinkRow } from '../signing-links'
import { COMPANY, fakeProvider, order, USER } from './fixtures'

const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never

describe('cancelForClosedInvoice', () => {
  it('asks the bank nothing and tries again later when the order cannot be read, never "moved"', async () => {
    const db = createTableMockSupabase({ payment_orders: { data: null, error: TIMEOUT } })
    const provider = fakeProvider()
    const submitted = order('o1', { status: 'submitted', provider_payment_id: 'pay-1', batch_id: 'b1' })

    const outcome = await cancelForClosedInvoice(db.supabase as unknown as SupabaseClient, { userId: USER, log }, provider, {} as never, submitted)

    expect(outcome).toBe('retry')
    expect(provider.cancelPayment).not.toHaveBeenCalled()
  })
})

describe('loadSigningLinkBasket', () => {
  it('throws when the signing cannot be read, never answers the link as changed', async () => {
    const db = createTableMockSupabase({
      payment_orders: { data: [order('o1', { status: 'awaiting_signature', batch_id: 'b1' })] },
      payment_order_batches: { data: null, error: TIMEOUT },
    })
    const link = {
      id: 'link-1',
      company_id: COMPANY,
      created_by: USER,
      order_ids: ['o1'],
      batch_id: 'b1',
      consumed_at: null,
      cancelled_at: null,
    } as unknown as PaymentSigningLinkRow

    await expect(loadSigningLinkBasket(db.supabase as unknown as SupabaseClient, link)).rejects.toMatchObject({ code: '57014' })
  })
})
