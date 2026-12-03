/**
 * gnubok_set_inbox_extracted_data takes an agent's reading that leaves out
 * the keys the document has no value for, and stores null for each of them:
 * the same reading as one that sent the nulls.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/documents/reading-correction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/documents/reading-correction')>()
  return { ...actual, mirrorCorrectedReadingToDocument: vi.fn().mockResolvedValue('mirrored') }
})

import { tools } from '../server'

const tool = tools.find((t) => t.name === 'gnubok_set_inbox_extracted_data')!

const sparse = {
  supplier: { name: 'Exempel Kafé AB' },
  invoice: { invoiceDate: '2026-11-30', currency: 'SEK' },
  lineItems: [{ description: 'Lunch', quantity: 1, lineTotal: 125 }],
  totals: { total: 125 },
  vatBreakdown: [],
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_set_inbox_extracted_data: a reading without the keys the document lacks', () => {
  it('is stored with null for each key left out', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'inbox-1', company_id: 'company-1', created_supplier_invoice_id: null, document_id: null }, error: null })
    enqueue({ data: null, error: null }) // supplier match by name: none
    enqueue({ data: null, error: null }) // inbox item update

    const result = (await tool.execute(
      { inbox_item_id: 'inbox-1', extracted_data: sparse },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { extracted_data: Record<string, Record<string, unknown>> }

    const stored = (findCall('invoice_inbox_items', 'update')?.[0] as { extracted_data: Record<string, unknown> }).extracted_data
    expect(stored).toEqual(result.extracted_data)
    expect(result.extracted_data.supplier).toMatchObject({ name: 'Exempel Kafé AB', orgNumber: null, vatNumber: null, bankgiro: null, plusgiro: null })
    expect(result.extracted_data.invoice).toMatchObject({ invoiceNumber: null, dueDate: null, paymentReference: null })
    expect((result.extracted_data.lineItems as unknown as Record<string, unknown>[])[0]).toMatchObject({ unitPrice: null, vatRate: null, accountSuggestion: null })
  })

  it('still refuses a line without its lineTotal, naming the path', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      tool.execute(
        { inbox_item_id: 'inbox-1', extracted_data: { ...sparse, lineItems: [{ description: 'Lunch', quantity: 1 }] } },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      ),
    ).rejects.toThrow(/extracted_data\.lineItems\.0\.lineTotal/)
  })
})
