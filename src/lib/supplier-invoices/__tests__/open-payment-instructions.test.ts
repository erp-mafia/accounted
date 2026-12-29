import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

/**
 * loadOpenPaymentInstructions reads an invoice's open payment file, its
 * payment order and its provider handoff: three reads that need only the
 * invoice ids, started together, and applied in that order as before.
 */

const started: string[] = []
let release: Array<() => void> = []
const hold = (name: string) =>
  new Promise<void>((resolve) => {
    started.push(name)
    release.push(resolve)
  })

vi.mock('@/lib/payments/provider-handoffs', () => ({
  loadOpenProviderHandoffs: async () => {
    await hold('provider_handoffs')
    return new Map([['si-2', { id: 'h-1', provider_name: 'Bank', status: 'sent', refusal: null, created_at: '2026-10-02T08:00:00Z' }]])
  },
}))

const { loadOpenPaymentInstructions } = await import('../lifecycle-stages')

function fakeSupabase(order: Record<string, unknown> = {}) {
  const rows: Record<string, unknown[]> = {
    supplier_payment_batch_items: [
      { supplier_invoice_id: 'si-1', batch: { id: 'b-1', status: 'created', created_at: '2026-10-01T08:00:00Z' } },
      { supplier_invoice_id: 'si-1', batch: { id: 'b-old', status: 'created', created_at: '2026-09-01T08:00:00Z' } },
      { supplier_invoice_id: 'si-3', batch: { id: 'b-sent', status: 'sent', created_at: '2026-10-01T08:00:00Z' } },
    ],
    payment_orders: [
      { id: 'po-1', supplier_invoice_id: 'si-2', status: 'pending', created_at: '2026-10-01T09:00:00Z', requested_execution_date: '2026-10-05', supplier_invoice_payment_id: null, provider_status: null, provider_error_code: null, ...order },
    ],
  }
  return {
    from: (table: string) => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          hold(table).then(() => ({ data: rows[table] ?? [], error: null })).then(resolve, reject),
      }
      return builder
    },
  } as never
}

beforeEach(() => {
  started.length = 0
  release = []
})

describe('loadOpenPaymentInstructions', () => {
  it('starts the three reads before any of them answers', async () => {
    const read = loadOpenPaymentInstructions(fakeSupabase(), 'company-1', ['si-1', 'si-2', 'si-3'])
    await vi.waitFor(() => expect(started).toHaveLength(3))
    expect(new Set(started)).toEqual(new Set(['supplier_payment_batch_items', 'payment_orders', 'provider_handoffs']))
    for (const r of release) r()
    await read
  })

  it('applies the newest open file, the open order and the handoff, keyed in the order the reads are applied', async () => {
    const read = loadOpenPaymentInstructions(fakeSupabase(), 'company-1', ['si-1', 'si-2', 'si-3'])
    await vi.waitFor(() => expect(started).toHaveLength(3))
    for (const r of release.reverse()) r()
    const out = await read
    expect([...out.keys()]).toEqual(['si-1', 'si-2'])
    expect(out.get('si-1')).toEqual({ batch: { id: 'b-1', created_at: '2026-10-01T08:00:00Z' }, payment_order: null })
    expect(out.get('si-2')?.payment_order?.id).toBe('po-1')
    expect(out.get('si-2')?.provider_handoff?.id).toBe('h-1')
    expect(out.get('si-2')?.payment_order).not.toHaveProperty('not_found_at_bank')
  })

  it('says when the bank does not find the order\'s payment, until the bank answers about it again', async () => {
    const lost = { status: 'accepted', provider_payment_id: 'pay-1', provider_status_at: '2026-10-02T08:00:00Z', provider_not_found_at: '2026-10-02T09:00:00Z' }
    const orderOf = async (row: Record<string, unknown>) => {
      const read = loadOpenPaymentInstructions(fakeSupabase(row), 'company-1', ['si-2'])
      await vi.waitFor(() => expect(started).toHaveLength(3))
      for (const r of release) r()
      const found = (await read).get('si-2')?.payment_order
      started.length = 0
      release = []
      return found
    }
    expect(await orderOf(lost)).toMatchObject({ id: 'po-1', status: 'accepted', not_found_at_bank: true })
    expect(await orderOf({ ...lost, provider_status_at: '2026-10-02T10:00:00Z' })).not.toHaveProperty('not_found_at_bank')
  })

  it('says when a payment the bank calls unsigned may be signed all the same, with another of its signing that was', async () => {
    const payment = (invoiceId: string, overrides: Record<string, unknown>) => ({
      id: `po-${invoiceId}`, company_id: 'company-1', supplier_invoice_id: invoiceId, batch_id: 'signing-1', created_at: '2026-10-01T09:00:00Z', requested_execution_date: '2026-10-05', supplier_invoice_payment_id: null,
      provider_payment_id: `pay-${invoiceId}`, provider_status: 'RCVD', provider_status_at: '2026-10-02T08:00:00Z', provider_not_found_at: null, signed_at: null, ...overrides,
    })
    const { supabase } = createRowsMockSupabase({
      supplier_payment_batch_items: [],
      payment_order_events: [],
      payment_orders: [
        payment('si-1', { status: 'submitted' }),
        payment('si-2', { status: 'accepted', signed_at: '2026-10-01T09:05:00Z' }),
        payment('si-3', { status: 'submitted', batch_id: 'signing-2' }),
      ],
    })
    const read = loadOpenPaymentInstructions(supabase as never, 'company-1', ['si-1', 'si-2', 'si-3'])
    await vi.waitFor(() => expect(release).toHaveLength(1))
    release[0]!()
    const out = await read
    expect(['si-1', 'si-2', 'si-3'].map((id) => out.get(id)?.payment_order?.maybe_signed)).toEqual([true, undefined, undefined])
  })
})
