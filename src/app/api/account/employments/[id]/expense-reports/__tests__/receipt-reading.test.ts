/**
 * The document reading an employee's receipt gets: the reading every
 * uploaded receipt gets, for the company, and nothing when it was not made
 * or failed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const extractMock = vi.fn()
vi.mock('@/lib/documents/inbox-extraction/extract-invoice-fields', () => ({
  extractInvoiceFields: (...args: unknown[]) => extractMock(...args),
  fetchOwnCompanyIdentity: vi.fn(async () => ({ orgNumber: '5560000000', name: 'Exempelbolaget AB', companyId: 'company-1' })),
}))

import { receiptReaderFor } from '../receipt-reading'

const client = { tag: 'client' } as unknown as SupabaseClient
// A phone photo the browser gave no type: read from its name.
const receipt = { name: 'IMG_0001.jpg', type: '', buffer: new ArrayBuffer(4) }
const read = { invoice: { invoiceDate: '2026-12-06', currency: 'SEK' }, totals: { total: 340 } }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('receiptReaderFor', () => {
  it('reads the receipt as the company, by the type its name says', async () => {
    extractMock.mockResolvedValueOnce({ data: read, rawText: '{}' })
    expect(await receiptReaderFor(client, 'company-1')(receipt)).toBe(read)
    expect(extractMock).toHaveBeenCalledWith({
      buffer: expect.any(Buffer),
      mimeType: 'image/jpeg',
      fileName: 'IMG_0001.jpg',
      ownCompany: { orgNumber: '5560000000', name: 'Exempelbolaget AB', companyId: 'company-1' },
    })
  })

  it('reads a photo its phone called a PDF as the photo it is', async () => {
    extractMock.mockResolvedValueOnce({ data: read, rawText: '{}' })
    await receiptReaderFor(client, 'company-1')({ name: 'kvitto.pdf', type: 'application/pdf', buffer: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer })
    expect(extractMock.mock.calls.map(([input]) => input.mimeType)).toEqual(['image/jpeg'])
  })

  it('answers nothing for a reading that was not made, or failed', async () => {
    extractMock.mockResolvedValueOnce({ data: read, rawText: null, skipped: 'unsupported_media' })
    expect(await receiptReaderFor(client, 'company-1')(receipt)).toBeNull()
    extractMock.mockResolvedValueOnce({ data: read, rawText: null, failure: 'provider_unavailable' })
    expect(await receiptReaderFor(client, 'company-1')(receipt)).toBeNull()
  })
})
