/**
 * What settles a document that asks for an invoice again
 * (lib/operations/inbox-question-context.ts settledBy): the registered
 * invoice of the same supplier and amount, paid or credited after the mail
 * came, and nothing less.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { readQuestionContext, settledBy, type RegisteredInvoice, type SettledDocument } from '../inbox-question-context'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'

const invoice = (overrides: Partial<RegisteredInvoice> = {}): RegisteredInvoice => ({
  id: 'si-1',
  supplier_id: 'sup-1',
  supplier: 'Example Hosting AB',
  number: '4711',
  invoice_date: '2026-03-31',
  total: 140,
  currency: 'SEK',
  status: 'paid',
  has_file: true,
  settled_at: '2026-05-10T00:00:00Z',
  ...overrides,
})

const document = (overrides: Partial<SettledDocument> = {}): SettledDocument => ({
  kind: 'supplier_invoice',
  supplierId: 'sup-1',
  supplierName: 'Example Hosting',
  total: 140,
  currency: 'SEK',
  received: '2026-04-27T10:00:00Z',
  ...overrides,
})

describe('settledBy', () => {
  it('is the invoice paid or credited after the mail came', () => {
    expect(settledBy(document(), [invoice()])?.id).toBe('si-1')
    expect(settledBy(document(), [invoice({ status: 'credited' })])?.id).toBe('si-1')
    // By name only when the item was matched to no supplier card.
    expect(settledBy(document({ supplierId: null, supplierName: 'EXAMPLE HOSTING, AB' }), [invoice()])?.id).toBe('si-1')
  })

  it('is no invoice still to pay, nor one whose registration was reversed', () => {
    for (const status of ['registered', 'approved', 'partially_paid', 'overdue', 'reversed']) expect(settledBy(document(), [invoice({ status })])).toBeNull()
  })

  it('is not another supplier\'s, another amount\'s or another currency\'s', () => {
    expect(settledBy(document({ supplierId: 'sup-2', supplierName: 'Another AB' }), [invoice()])).toBeNull()
    // A namesake with a card of its own is another supplier.
    expect(settledBy(document({ supplierId: 'sup-2', supplierName: 'Example Hosting AB' }), [invoice()])).toBeNull()
    // A reminder with a fee asks for something new.
    expect(settledBy(document({ total: 200 }), [invoice()])).toBeNull()
    expect(settledBy(document({ total: null }), [invoice()])).toBeNull()
    expect(settledBy(document({ currency: 'EUR' }), [invoice()])).toBeNull()
    // A currency nobody read is not kronor.
    expect(settledBy(document({ currency: null }), [invoice()])).toBeNull()
  })

  it('never settles what the books may need: a receipt, or the file a registered invoice lacks', () => {
    for (const kind of ['receipt', 'credit_note', 'other', null]) expect(settledBy(document({ kind }), [invoice()])).toBeNull()
    expect(settledBy(document(), [invoice({ has_file: false })])).toBeNull()
  })

  it('is not one settled before the mail came, or at a time nobody knows: the money may not have arrived', () => {
    expect(settledBy(document({ received: '2026-05-20T08:00:00Z' }), [invoice()])).toBeNull()
    expect(settledBy(document(), [invoice({ settled_at: null })])).toBeNull()
    expect(settledBy(document({ received: null }), [invoice()])).toBeNull()
  })
})

describe('readQuestionContext', () => {
  const log = { warn: () => {} }

  it('keeps the newest saved facts that fit, and looks no invoice up without a number', async () => {
    const mock = createTableMockSupabase()
    mock.setTable('agent_memory', { data: [{ id: 'a', content: 'x'.repeat(8000) }, { id: 'b', content: 'y'.repeat(8000) }], error: null })
    const known = await readQuestionContext(mock.supabase as unknown as SupabaseClient, COMPANY, { number: null, booked: [] }, log)
    expect(known.facts).toEqual(['x'.repeat(8000)])
    expect(mock.findCall('supplier_invoices', 'select')).toBeUndefined()
  })

  it('reads every table within the company', async () => {
    const mock = createTableMockSupabase()
    mock.setTable('supplier_invoices', [{ data: [{ ...invoice({ status: 'credited' }), supplier_invoice_number: '4711', paid_at: null, document_id: null, supplier: { name: 'Example Hosting AB' } }], error: null }, { data: [], error: null }])
    const known = await readQuestionContext(mock.supabase as unknown as SupabaseClient, COMPANY, { number: '4711', booked: [] }, log)
    // Credited, but by no credit note we can date: settled at no known time.
    expect(known.registered).toEqual([expect.objectContaining({ id: 'si-1', status: 'credited', has_file: false, settled_at: null })])
    for (const table of ['agent_memory', 'suggestion_log', 'invoice_inbox_items', 'supplier_invoices']) {
      const reads = mock.findCalls(table, 'select').length
      expect(mock.findCalls(table, 'eq').filter(([column, value]) => column === 'company_id' && value === COMPANY)).toHaveLength(reads)
    }
  })
})
