import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { readCreditReferencedNumber, referencedInvoiceId } from '../credit-reference'

const { supabase, enqueueMany, reset } = createQueuedMockSupabase()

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

  it('reads none for a credit registered by hand', async () => {
    enqueueMany([{ data: null }])
    expect(await readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).toBeNull()
  })

  it('throws when the read fails, never "refers to nothing"', async () => {
    enqueueMany([{ data: null, error: { message: 'down' } }])
    await expect(readCreditReferencedNumber(supabase as never, 'co-1', 'cre-1')).rejects.toMatchObject({ message: 'down' })
  })
})
