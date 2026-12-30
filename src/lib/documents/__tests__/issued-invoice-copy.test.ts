import { describe, it, expect, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { isIssuedCustomerInvoiceCopy, isIssuedInvoiceCopy, issuedInvoiceCopiesAmong } from '../issued-invoice-copy'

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

describe('isIssuedCustomerInvoiceCopy', () => {
  it('asks for a delivery of an invoice, not of a quote or a proforma', async () => {
    enqueue({ data: [{ id: 'delivery-1' }] })
    expect(await isIssuedCustomerInvoiceCopy(supabase, 'co-1', 'doc-1')).toBe(true)
    expect(findCalls('invoice_deliveries', 'eq')).toEqual([
      ['company_id', 'co-1'],
      ['document_attachment_id', 'doc-1'],
      ['invoices.document_type', 'invoice'],
    ])
    enqueue({ data: [] })
    expect(await isIssuedCustomerInvoiceCopy(supabase, 'co-1', 'doc-1')).toBe(false)
  })

  it('throws when the deliveries cannot be read', async () => {
    enqueue({ error: { code: '57014', message: 'statement timeout' } })
    await expect(isIssuedCustomerInvoiceCopy(supabase, 'co-1', 'doc-1')).rejects.toMatchObject({ code: '57014' })
  })
})

describe('issuedInvoiceCopiesAmong', () => {
  it('names the documents an invoice delivery of the company holds', async () => {
    enqueue({ data: [{ document_attachment_id: 'doc-2' }] })
    expect(await issuedInvoiceCopiesAmong(supabase, 'co-1', ['doc-1', 'doc-2'])).toEqual(new Set(['doc-2']))
    expect(findCalls('invoice_deliveries', 'eq')).toEqual([['company_id', 'co-1']])
    expect(findCalls('invoice_deliveries', 'in')).toEqual([['document_attachment_id', ['doc-1', 'doc-2']]])
  })

  it('throws when the deliveries cannot be read', async () => {
    enqueue({ error: { code: '57014', message: 'statement timeout' } })
    await expect(issuedInvoiceCopiesAmong(supabase, 'co-1', ['doc-1'])).rejects.toMatchObject({ code: '57014' })
  })
})
