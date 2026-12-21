import { describe, it, expect, vi, beforeEach } from 'vitest'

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

function fakeSupabase() {
  const rows: Record<string, unknown[]> = {
    supplier_payment_batch_items: [
      { supplier_invoice_id: 'si-1', batch: { id: 'b-1', status: 'created', created_at: '2026-10-01T08:00:00Z' } },
      { supplier_invoice_id: 'si-1', batch: { id: 'b-old', status: 'created', created_at: '2026-09-01T08:00:00Z' } },
      { supplier_invoice_id: 'si-3', batch: { id: 'b-sent', status: 'sent', created_at: '2026-10-01T08:00:00Z' } },
    ],
    payment_orders: [
      { id: 'po-1', supplier_invoice_id: 'si-2', status: 'pending', created_at: '2026-10-01T09:00:00Z', requested_execution_date: '2026-10-05', supplier_invoice_payment_id: null, provider_status: null, provider_error_code: null },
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
  })
})
