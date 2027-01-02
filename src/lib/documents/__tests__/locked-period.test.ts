import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { fillTypeFromClassification, shownType } from '../locked-period'

const mock = createQueuedMockSupabase()
const { enqueue, reset, findCalls } = mock
const supabase = mock.supabase as unknown as SupabaseClient

beforeEach(() => reset())

describe('shownType', () => {
  it('is the current classification for a booked document, by its verifikat or a line of one', () => {
    expect(shownType({ doc_type: 'supplier_invoice', journal_entry_id: 'je' }, 'customer_invoice')).toBe('customer_invoice')
    expect(shownType({ doc_type: 'supplier_invoice', journal_entry_line_id: 'line' }, 'customer_invoice')).toBe('customer_invoice')
    expect(shownType({ doc_type: null, journal_entry_id: 'je' }, 'receipt')).toBe('receipt')
  })

  it('is the type on the row for a booked document with no classification, and for a loose one', () => {
    expect(shownType({ doc_type: 'receipt', journal_entry_id: 'je' }, undefined)).toBe('receipt')
    expect(shownType({ doc_type: null, journal_entry_id: 'je' }, null)).toBeNull()
    expect(shownType({ doc_type: 'receipt', journal_entry_id: null, journal_entry_line_id: null }, 'other')).toBe('receipt')
  })
})

describe('fillTypeFromClassification', () => {
  const rows = () => [
    { id: 'corrected', doc_type: 'supplier_invoice', journal_entry_id: 'je' },
    { id: 'copy', doc_type: 'receipt', journal_entry_id: 'je' },
    { id: 'loose', doc_type: 'receipt', journal_entry_id: null },
  ]

  it('gives booked rows their classification, and asks about no other row', async () => {
    enqueue({ data: [{ document_id: 'corrected', doc_type: 'customer_invoice' }] })
    const out = await fillTypeFromClassification(supabase, rows())
    expect(out.map((r) => r.doc_type)).toEqual(['customer_invoice', 'receipt', 'receipt'])
    expect(findCalls('document_classifications', 'in')).toEqual([['document_id', ['corrected', 'copy']]])
  })

  it('keeps the rows as they are when the lookup fails, and throws when asked to be strict', async () => {
    enqueue({ data: null, error: { message: 'timeout' } })
    expect((await fillTypeFromClassification(supabase, rows())).map((r) => r.doc_type)).toEqual(['supplier_invoice', 'receipt', 'receipt'])
    enqueue({ data: null, error: { message: 'timeout' } })
    await expect(fillTypeFromClassification(supabase, rows(), { strict: true })).rejects.toThrow()
  })
})
