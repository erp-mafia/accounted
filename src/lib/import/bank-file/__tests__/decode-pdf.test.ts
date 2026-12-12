import { describe, it, expect, vi } from 'vitest'

const { pdfText } = vi.hoisted(() => ({ pdfText: vi.fn() }))
vi.mock('../pdf-statement', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pdf-statement')>()),
  pdfStatementToText: pdfText,
}))

import { decodeBankFile } from '../workbook'

const pdfBytes = () => new TextEncoder().encode('%PDF-1.4\n').buffer as ArrayBuffer

describe('decodeBankFile on a PDF', () => {
  it('marks a read Bokio statement as converted text, so the column mapping gets the text and not the PDF', async () => {
    pdfText.mockResolvedValueOnce('#BOKIO-KONTOUTDRAG\nKontonummer;9660-1234567')
    await expect(decodeBankFile(pdfBytes(), 'kontoutdrag.pdf')).resolves.toEqual({
      content: '#BOKIO-KONTOUTDRAG\nKontonummer;9660-1234567', workbook: false, converted: true,
    })
  })

  it('still refuses any other PDF', async () => {
    pdfText.mockResolvedValueOnce(null)
    await expect(decodeBankFile(pdfBytes(), 'faktura.pdf')).resolves.toEqual({ content: '', workbook: false, converted: false, unsupportedPdf: true })
  })

  it('leaves a text file unconverted', async () => {
    const { converted } = await decodeBankFile(new TextEncoder().encode('a;b\n1;2').buffer as ArrayBuffer, 'x.csv')
    expect(converted).toBe(false)
  })
})
