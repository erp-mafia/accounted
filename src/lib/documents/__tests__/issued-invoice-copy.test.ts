import { describe, it, expect, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { isIssuedInvoiceCopy } from '../issued-invoice-copy'

const mock = createQueuedMockSupabase()
const { enqueue, reset, findCalls } = mock
const supabase = mock.supabase as unknown as SupabaseClient

beforeEach(() => reset())

describe('isIssuedInvoiceCopy', () => {
  it('is true for a document an invoice delivery of the company holds', async () => {
    enqueue({ data: [{ id: 'delivery-1' }] })
    expect(await isIssuedInvoiceCopy(supabase, 'co-1', 'doc-1')).toBe(true)
    expect(findCalls('invoice_deliveries', 'eq')).toEqual([
      ['company_id', 'co-1'],
      ['document_attachment_id', 'doc-1'],
    ])
  })

  it('is false when no delivery holds it', async () => {
    enqueue({ data: [] })
    expect(await isIssuedInvoiceCopy(supabase, 'co-1', 'doc-1')).toBe(false)
  })

  it('throws when the deliveries cannot be read, so an unknown hold never reads as free', async () => {
    enqueue({ error: { code: '57014', message: 'statement timeout' } })
    await expect(isIssuedInvoiceCopy(supabase, 'co-1', 'doc-1')).rejects.toMatchObject({ code: '57014' })
  })
})
