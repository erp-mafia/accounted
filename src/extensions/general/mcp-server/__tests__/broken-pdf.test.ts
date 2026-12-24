import { describe, expect, it } from 'vitest'
import { MINIMAL_PDF } from '@/tests/fixtures/pdf'
import { refuseBrokenPdf } from '../broken-pdf'

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer

describe('refuseBrokenPdf', () => {
  it('lets a PDF that opens through', async () => {
    await expect(refuseBrokenPdf(bytes(MINIMAL_PDF), 'application/pdf')).resolves.toBeUndefined()
  })

  it.each([
    ['cut off on the way', MINIMAL_PDF.slice(0, 90)],
    ['typed from memory', '%PDF-1.4\nKvitto 299 kr\n%%EOF\n'],
  ])('refuses one %s, and says how much arrived', async (_what, text) => {
    await expect(refuseBrokenPdf(bytes(text), 'application/pdf')).rejects.toMatchObject({
      code: 'DOC_UPLOAD_INVALID_CONTENT',
      message: expect.stringContaining(`${text.length} bytes arrived and nothing was archived`),
    })
  })

  it('says nothing about a file that is no PDF', async () => {
    await expect(refuseBrokenPdf(bytes('a;b;c'), 'text/csv')).resolves.toBeUndefined()
  })
})
