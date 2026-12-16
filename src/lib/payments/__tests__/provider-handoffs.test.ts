import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { loadInvoiceTakingProviders, loadOpenProviderHandoffs, wasHandedToProvider } from '../provider-handoffs'

const row = { id: 'handoff-1', supplier_invoice_id: 'si-1', connection_id: 'conn-1', provider_name: 'Examplepay', status: 'sent', refusal: null, created_at: '2026-12-16T08:00:00Z' }

describe('loadOpenProviderHandoffs', () => {
  it('reads the open ones by invoice, inside the companies asked about', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [row] })
    const found = await loadOpenProviderHandoffs(mock.supabase as never, 'company-1', ['si-1', 'si-2', 'si-1'])
    expect([...found]).toEqual([['si-1', row]])
    expect(mock.findCalls('supplier_invoice_provider_handoffs', 'in')).toEqual([
      ['company_id', ['company-1']],
      ['supplier_invoice_id', ['si-1', 'si-2']],
      ['status', ['sending', 'sent', 'ending']],
    ])
  })

  it('asks nothing for no invoices', async () => {
    const mock = createQueuedMockSupabase()
    expect((await loadOpenProviderHandoffs(mock.supabase as never, 'company-1', [])).size).toBe(0)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('never reads a failed read as none, but a table that is not there yet is none', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    await expect(loadOpenProviderHandoffs(mock.supabase as never, 'company-1', ['si-1'])).rejects.toMatchObject({ code: '57014' })
    for (const code of ['42P01', 'PGRST205']) {
      mock.enqueue({ data: null, error: { code, message: 'missing' } })
      expect((await loadOpenProviderHandoffs(mock.supabase as never, 'company-1', ['si-1'])).size).toBe(0)
      mock.enqueue({ data: null, error: { code, message: 'missing' } })
      expect(await wasHandedToProvider(mock.supabase as never, 'company-1', 'si-1')).toBe(false)
    }
  })
})

describe('wasHandedToProvider', () => {
  it('is true whatever became of the hand-over, and throws on a failed read', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany([{ data: [{ id: 'handoff-1' }] }, { data: [] }, { data: null, error: { code: '57014', message: 'timeout' } }])
    expect(await wasHandedToProvider(mock.supabase as never, 'company-1', 'si-1')).toBe(true)
    expect(mock.findCalls('supplier_invoice_provider_handoffs', 'in')).toEqual([])
    expect(await wasHandedToProvider(mock.supabase as never, 'company-1', 'si-1')).toBe(false)
    await expect(wasHandedToProvider(mock.supabase as never, 'company-1', 'si-1')).rejects.toMatchObject({ code: '57014' })
  })
})

describe('loadInvoiceTakingProviders', () => {
  it('names the live connections that take supplier invoices', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [{ id: 'conn-1', provider_name: 'Examplepay' }] })
    expect(await loadInvoiceTakingProviders(mock.supabase as never, 'company-1')).toEqual([{ connection_id: 'conn-1', name: 'Examplepay' }])
    expect(mock.findCalls('payment_feed_connections', 'eq')).toEqual([['company_id', 'company-1'], ['status', 'active']])
  })
})
