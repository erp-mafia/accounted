import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, createRowsMockSupabase } from '@/tests/helpers'

const { createServiceClient } = vi.hoisted(() => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient }))

import { isPaidAsPrinted } from '../paid-as-printed'

const SENT = '2026-11-02T08:00:00Z'

function deliveries(...rows: Array<{ channel: string; sent_at: string | null; invoice_id?: string; company_id?: string }>) {
  const mock = createRowsMockSupabase({
    invoice_deliveries: rows.map((row, i) => ({ id: `d-${i}`, company_id: 'company-1', invoice_id: 'inv-1', ...row })),
  })
  createServiceClient.mockReturnValue(mock.supabase)
}

describe('isPaidAsPrinted: whether an invoice with öre was paid with the "Att betala" Accounted prints', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    ['emailed from here', [{ channel: 'email', sent_at: SENT }]],
    ['marked as sent here', [{ channel: 'manual', sent_at: SENT }]],
    ['emailed again after an attempt that failed', [{ channel: 'email', sent_at: null }, { channel: 'email', sent_at: SENT }]],
  ])('yes when it was %s', async (_name, rows) => {
    deliveries(...rows)
    expect(await isPaidAsPrinted('company-1', 'inv-1')).toBe(true)
  })

  it.each([
    ['nothing went out from here: registered from the books, or sent before deliveries were recorded', []],
    ["it was brought over with the other system's original", [{ channel: 'import', sent_at: SENT }]],
    ['that original was sent again from here', [{ channel: 'import', sent_at: SENT }, { channel: 'email', sent_at: SENT }]],
    ['the email from here never arrived', [{ channel: 'email', sent_at: null }]],
    ['what went out was another invoice', [{ channel: 'email', sent_at: SENT, invoice_id: 'inv-2' }]],
    ["it was another company's", [{ channel: 'email', sent_at: SENT, company_id: 'company-2' }]],
  ])('no when %s', async (_name, rows) => {
    deliveries(...rows)
    expect(await isPaidAsPrinted('company-1', 'inv-1')).toBe(false)
  })

  it('never guesses: a failed read throws', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    createServiceClient.mockReturnValue(supabase)

    await expect(isPaidAsPrinted('company-1', 'inv-1')).rejects.toThrow()
  })
})
