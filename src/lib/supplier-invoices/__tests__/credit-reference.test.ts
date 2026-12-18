import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { readCreditReferencedNumber, referencedInvoiceId } from '../credit-reference'

const { supabase, enqueueMany, reset, findCall } = createQueuedMockSupabase()

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('referencedInvoiceId', () => {
  const offered = [
    { id: 'inv-1', number: '00123' },
    { id: 'inv-2', number: 'F-2026-7' },
    { id: 'inv-3', number: null },
  ]

  it('finds the invoice by the number as people and OCR write it', () => {
    expect(referencedInvoiceId('123', offered)).toBe('inv-1')
    expect(referencedInvoiceId(' f-2026-7 ', offered)).toBe('inv-2')
  })

  it('names none when the credit note names no number, or one that fits none', () => {
    expect(referencedInvoiceId(null, offered)).toBeNull()
    expect(referencedInvoiceId('  ', offered)).toBeNull()
    expect(referencedInvoiceId('999', offered)).toBeNull()
  })

  it('names none when two invoices carry the number: the person picks', () => {
    expect(referencedInvoiceId('123', [...offered, { id: 'inv-4', number: '123' }])).toBeNull()
  })
})

describe('readCreditReferencedNumber', () => {
  it('reads the number from the inbox item the credit was registered from', async () => {
    enqueueMany([{ data: { extracted_data: { invoice: { creditedInvoiceNumber: ' F-100 ', invoiceNumber: 'K-7' } } } }])
    expect(await readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).toBe('F-100')
    expect(supabase.from).toHaveBeenCalledWith('invoice_inbox_items')
  })

  it("reads the document's reading when the inbox item has none of its own, as the inbox shows it", async () => {
    enqueueMany([
      { data: { extracted_data: null, document_id: 'doc-1' } },
      { data: { extracted_data: { invoice: { creditedInvoiceNumber: 'F-200' } } } },
    ])
    expect(await readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).toBe('F-200')
    expect(findCall('document_attachments', 'eq')).toEqual(['id', 'doc-1'])
    expect(findCall('document_attachments', 'select')).toEqual(['extracted_data'])
  })

  it("keeps the inbox item's own reading, a person's correction included, over the document's", async () => {
    enqueueMany([{ data: { extracted_data: { invoice: { creditedInvoiceNumber: 'F-300' } }, document_id: 'doc-1' } }])
    expect(await readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).toBe('F-300')
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it("throws when the document's reading cannot be read", async () => {
    enqueueMany([{ data: { extracted_data: null, document_id: 'doc-1' } }, { data: null, error: { message: 'doc down' } }])
    await expect(readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).rejects.toMatchObject({ message: 'doc down' })
  })

  it('reads none for a credit registered by hand', async () => {
    enqueueMany([{ data: null }])
    expect(await readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).toBeNull()
  })

  it('throws when the read fails, never "refers to nothing"', async () => {
    enqueueMany([{ data: null, error: { message: 'down' } }])
    await expect(readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).rejects.toMatchObject({ message: 'down' })
  })
})
