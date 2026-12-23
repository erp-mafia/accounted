/** The parsed PDF document is freed after a read, whether it gave a statement, none or an error. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const destroy = vi.fn(async () => {})
const getPage = vi.fn()
vi.mock('unpdf', () => ({
  getDocumentProxy: async () => ({ numPages: 1, getPage, loadingTask: { destroy } }),
}))

import { pdfStatementToText } from '../pdf-statement'

const buffer = () => new TextEncoder().encode('%PDF-1.7').buffer as ArrayBuffer

describe('a PDF statement read', () => {
  beforeEach(() => vi.clearAllMocks())

  it('frees the document when the PDF is no statement', async () => {
    getPage.mockResolvedValue({ streamTextContent: () => new ReadableStream({ start: (c) => c.close() }) })
    await expect(pdfStatementToText(buffer())).resolves.toBeNull()
    expect(destroy).toHaveBeenCalledOnce()
  })

  it('frees the document when a page read fails', async () => {
    getPage.mockRejectedValue(new Error('server fault'))
    await expect(pdfStatementToText(buffer())).rejects.toThrow('server fault')
    expect(destroy).toHaveBeenCalledOnce()
  })
})
