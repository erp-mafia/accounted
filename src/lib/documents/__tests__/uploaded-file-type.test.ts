import { describe, expect, it } from 'vitest'
import { receivedFileType } from '@/lib/core/documents/file-type'
import { receiptImage } from '@/tests/fixtures/receipt-images'
import { ALLOWED_DOCUMENT_TYPES, INBOX_UPLOAD_TYPES } from '../upload-types'
import { mayBeOneOf, uploadedFileType } from '../uploaded-file-type'

const bytesOf = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer

describe('uploadedFileType: a file from a form, called by its type and its name', () => {
  const uploaded = (bytes: ArrayBuffer, name: string, type = '') => uploadedFileType(new File([bytes], name, { type }))

  it('is what its bytes show, else what its type or its extension says', async () => {
    expect(await uploaded(bytesOf('%PDF-1.4\n'), 'faktura')).toBe('application/pdf')
    expect(await uploaded(receiptImage('jpeg'), 'kvitto.pdf', 'application/pdf')).toBe('image/jpeg')
    expect(await uploaded(bytesOf('a;b\n1;2\n'), 'export.csv', 'application/vnd.ms-excel')).toBe('text/csv')
    expect(await uploaded(bytesOf('PK\x03\x04'), 'avtal.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    expect(await uploaded(bytesOf('<html></html>'), 'sida')).toBe('')
    expect(await uploaded(bytesOf('<html></html>'), 'x.constructor')).toBe('')
  })

  it.each([0, 1023, 1024, 1025])('reads as far as the whole file is read for a PDF marker after %i bytes', async (before) => {
    const bytes = bytesOf(`${'\n'.repeat(before)}%PDF-1.7\n${'\n'.repeat(4096)}`)
    expect(await uploaded(bytes, 'faktura', 'image/pdf')).toBe(receivedFileType(bytes, 'image/pdf'))
  })
})

describe('mayBeOneOf: asked before the file is there', () => {
  it.each<[string, string | undefined, boolean]>([
    ['faktura.pdf', undefined, true],
    ['faktura.pdf', 'image/pdf', true],
    ['faktura.pdf', 'text/plain', true],
    ['kvitto.jpg', 'image/jpg', true],
    ['IMG_0042.HEIC', '', true],
    ['kontoutdrag.csv', 'application/pdf', true],
    // Nothing says which file it is: only its bytes can.
    ['faktura', undefined, true],
    ['Faktura nr. 12', '', true],
    ['kvitto 2026.12.29', 'application/octet-stream', true],
    ['faktura', 'image/pdf', true],
    ['kontoutdrag.csv', undefined, false],
    ['kontoutdrag.csv', 'text/plain', false],
    ['avtal.docx', '', false],
    ['anteckningar.md', '', false],
    ['underlag.zip', 'application/octet-stream', false],
    ['faktura', 'text/html', false],
    ['kvitto.svg', 'image/svg+xml', false],
  ])('an underlag for the inbox: %s called %s: %s', (name, type, expected) => {
    expect(mayBeOneOf(INBOX_UPLOAD_TYPES, { name, type })).toBe(expected)
  })

  it('goes by the list it is given', () => {
    expect(mayBeOneOf(ALLOWED_DOCUMENT_TYPES, { name: 'avtal.docx', type: '' })).toBe(true)
  })
})
