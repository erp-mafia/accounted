/**
 * gnubok_set_inbox_extracted_data takes an agent's reading that leaves out
 * the keys the document has no value for, and stores null for each of them:
 * the same reading as one that sent the nulls. A key the item's stored
 * reading has a value for is never wiped that way: it is refused by name.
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

const item = (extractedData: unknown) => ({
  id: 'inbox-1',
  company_id: 'company-1',
  created_supplier_invoice_id: null,
  document_id: null,
  extracted_data: extractedData,
})

function run(storedReading: unknown, reading: unknown) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: item(storedReading), error: null })
  enqueue({ data: null, error: null }) // supplier match by name: none
  enqueue({ data: null, error: null }) // inbox item update
  const result = tool.execute(
    { inbox_item_id: 'inbox-1', extracted_data: reading },
    'company-1',
    'user-1',
    supabase as never,
    { type: 'api_key' },
  )
  return { result, findCall }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_set_inbox_extracted_data: a reading without the keys the document lacks', () => {
  it('is stored with null for each key left out, where nothing was read before', async () => {
    const { result, findCall } = run(null, sparse)
    await result

    const update = findCall('invoice_inbox_items', 'update')?.[0] as { extracted_data: Record<string, Record<string, unknown>> }
    expect(update.extracted_data.supplier).toMatchObject({ name: 'Exempel Kafé AB', orgNumber: null, vatNumber: null, bankgiro: null, plusgiro: null })
    expect(update.extracted_data.invoice).toMatchObject({ invoiceNumber: null, dueDate: null, paymentReference: null, currency: 'SEK' })
    expect((update.extracted_data.lineItems as unknown as Record<string, unknown>[])[0]).toMatchObject({ unitPrice: null, vatRate: null, accountSuggestion: null })
  })

  it('refuses to wipe a value the stored reading has, naming the key, and writes nothing', async () => {
    const stored = {
      supplier: { name: 'Exempel Kafé AB', orgNumber: null, vatNumber: null, address: null, bankgiro: '991-2346', plusgiro: null },
      invoice: { invoiceNumber: null, invoiceDate: '2026-11-30', dueDate: null, paymentReference: null, currency: 'SEK' },
      lineItems: [],
      totals: { subtotal: null, vatAmount: null, total: 125 },
      vatBreakdown: [],
    }
    const { result, findCall } = run(stored, sparse)

    await expect(result).rejects.toThrow(/extracted_data\.supplier\.bankgiro: left out, but the stored reading has a value/)
    expect(findCall('invoice_inbox_items', 'update')).toBeUndefined()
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
