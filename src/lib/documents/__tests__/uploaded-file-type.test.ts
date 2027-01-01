import { describe, expect, it } from 'vitest'
import { receivedFileType } from '@/lib/core/documents/file-type'
import { receiptImage } from '@/tests/fixtures/receipt-images'
import { ALLOWED_DOCUMENT_TYPES, INBOX_UPLOAD_TYPES, isAllowedDocumentFile, isAllowedInboxFile, isAllowedInboxUploadWithMail } from '../upload-types'
import { filesOfTypes, withContentType } from '../picked-file'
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

describe('withContentType: a picked file, before the browser asks its lists', () => {
  it('calls a file with neither a type nor an extension what it is, so the lists take it', async () => {
    const picked = new File([bytesOf('%PDF-1.4\n')], 'Faktura nr. 12', { type: '', lastModified: 1 })
    expect(isAllowedInboxFile(picked)).toBe(false)

    const file = await withContentType(picked)
    expect(file).toMatchObject({ name: 'Faktura nr. 12', type: 'application/pdf', size: picked.size, lastModified: 1 })
    expect(await file.text()).toBe('%PDF-1.4\n')
    for (const takes of [isAllowedInboxFile, isAllowedDocumentFile, isAllowedInboxUploadWithMail]) expect(takes(file)).toBe(true)
  })

  it('hands back a file that is called what it is, untouched', async () => {
    const photo = new File([receiptImage('jpeg')], 'kvitto.jpg', { type: 'image/jpeg' })
    expect(await withContentType(photo)).toBe(photo)
  })

  it.each([
    ['a web page', '<!DOCTYPE html><html></html>'],
    ['a drawing with a script', '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'],
    ['a program', 'MZ\x00\x03'],
    ['an archive', 'PK\x03\x04'],
    ['a text', 'Kvitto 100 kr'],
  ])('leaves %s without a type refused', async (_what, content) => {
    const file = await withContentType(new File([bytesOf(content)], 'kvitto', { type: '' }))
    for (const takes of [isAllowedInboxFile, isAllowedDocumentFile, isAllowedInboxUploadWithMail]) expect(takes(file)).toBe(false)
  })

  it('hands back a dropped folder, which cannot be read, for the lists to refuse', async () => {
    const folder = new File([], 'Kvitton', { type: '' })
    folder.slice = () => ({ arrayBuffer: () => Promise.reject(new DOMException('', 'NotReadableError')) }) as unknown as Blob
    expect(await withContentType(folder)).toBe(folder)
    expect(isAllowedInboxUploadWithMail(folder)).toBe(false)
  })

  it('keeps a saved mail a saved mail', async () => {
    const mail = new File([bytesOf('Subject: Kvitto\n\n%PDF-1.4')], 'kvitto.eml', { type: '' })
    expect(isAllowedInboxUploadWithMail(await withContentType(mail))).toBe(true)
    expect(isAllowedInboxFile(await withContentType(mail))).toBe(false)
  })
})

describe('filesOfTypes: the documents of a picked folder', () => {
  it('keeps what is one of the types as called or as shown, called by its content', async () => {
    const kept = await filesOfTypes(
      [
        new File([bytesOf('%PDF-1.4\n')], 'A30'),
        // An iPhone photo with a JPEG's name: the server stores the picture it is.
        new File([receiptImage('heic')], 'A31.jpg', { type: 'image/jpeg' }),
        new File([receiptImage('jpeg')], 'A32.pdf', { type: 'application/pdf' }),
        new File([bytesOf('<html></html>')], 'sida'),
        new File([bytesOf('a;b\n')], 'export.csv', { type: 'text/csv' }),
      ],
      new Set(['application/pdf', 'image/jpeg']),
    )
    expect(kept.map((file) => [file.name, file.type])).toEqual([
      ['A30', 'application/pdf'],
      ['A31.jpg', 'image/heic'],
      ['A32.pdf', 'image/jpeg'],
    ])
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
