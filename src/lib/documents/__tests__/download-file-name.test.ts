import { describe, expect, it } from 'vitest'
import { contentDisposition, contentDispositionFilename } from '@/lib/api/content-disposition'
import { ALLOWED_DOCUMENT_TYPES, downloadFileName, extensionForType, typeFromFileName } from '../upload-types'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

describe('downloadFileName', () => {
  it.each([
    // The extension of another type is replaced.
    ['kvitto.pdf', 'image/jpeg', 'kvitto.jpg'],
    ['Kvitto.PDF', 'image/png', 'Kvitto.png'],
    ['faktura.jpg', 'application/pdf', 'faktura.pdf'],
    ['avtal.pdf', DOCX, 'avtal.docx'],
    ['kvitto.pdf', 'image/heic', 'kvitto.heic'],
    // The sender's own extension may stand just before the wrong one.
    ['kvitto.JPG.pdf', 'image/jpeg', 'kvitto.JPG'],
    // What follows a dot is no extension the app knows, or there is none.
    ['Kvitto 2026.12', 'image/jpeg', 'Kvitto 2026.12.jpg'],
    ['Tidrapport v.12', 'application/pdf', 'Tidrapport v.12.pdf'],
    ['kvitto', 'image/webp', 'kvitto.webp'],
    ['faktura.exe', 'application/pdf', 'faktura.exe.pdf'],
    ['kvitto.', 'image/jpeg', 'kvitto..jpg'],
    ['.pdf', 'image/jpeg', 'dokument.jpg'],
    ['', 'image/jpeg', 'dokument.jpg'],
    ['  ', 'image/jpeg', 'dokument.jpg'],
    ['kvitto.pdf ', 'image/jpeg', 'kvitto.jpg'],
    // The stored type is read as every other door reads one.
    ['kvitto.pdf', 'Image/JPEG; name="kvitto.pdf"', 'kvitto.jpg'],
    ['kvitto.pdf', 'image/jpg', 'kvitto.jpg'],
  ])('names %j stored as %s %j', (name, type, expected) => {
    expect(downloadFileName(name, type)).toBe(expected)
  })

  it.each([
    ['kvitto.pdf', 'application/pdf'],
    ['Faktura.PDF', 'application/pdf'],
    ['kvitto.pdf ', 'application/pdf'],
    ['kvitto.jpg', 'image/jpeg'],
    ['kvitto.jpeg', 'image/jpeg'],
    ['IMG_4711.JPG', 'image/jpeg'],
    ['kvitto.jfif', 'image/jpeg'],
    ['IMG_1.heic', 'image/heif'],
    ['IMG_1.heif', 'image/heic'],
    ['avtal.rtf', 'text/rtf'],
    // Windows calls a .csv Excel's type.
    ['export.csv', 'application/vnd.ms-excel'],
    // A stored type that says nothing, or that the app has no extension for.
    ['kvitto.pdf', null],
    ['kvitto.pdf', undefined],
    ['kvitto.pdf', ''],
    ['kvitto.pdf', 'application/octet-stream'],
    ['underlag', 'application/octet-stream'],
    ['avtal.docx', 'application/zip'],
    ['mejl.html', 'text/html'],
    ['faktura.xml', 'application/xml'],
    ['kvitto.pdf', 'image/gif'],
    ['', null],
    ['x.constructor', 'constructor'],
    ['x.__proto__', null],
  ])('leaves %j stored as %s alone', (name, type) => {
    expect(downloadFileName(name, type)).toBe(name)
  })

  it('gives every type the archive takes an extension of its own, once', () => {
    for (const type of ALLOWED_DOCUMENT_TYPES) {
      for (const called of ['underlag', 'underlag.pdf', 'underlag.png', 'underlag.v2']) {
        const name = downloadFileName(called, type)
        const said = typeFromFileName(name)
        expect(said).not.toBeNull()
        expect(name.endsWith(extensionForType(said!)!)).toBe(true)
        expect(downloadFileName(name, type)).toBe(name)
      }
    }
  })

  it('leaves what a sender put in the name to the header, which still holds it', () => {
    const name = downloadFileName(`a"; filename="x.exe\r\nSet-Cookie: a${String.fromCharCode(0x308)}.pdf`, 'image/jpeg')
    const header = contentDisposition('attachment', name)
    expect(header).toMatch(/^attachment; filename="[^"\\\r\n]*\.jpg"; filename\*=UTF-8''[^\s;"']*\.jpg$/)
    expect(contentDispositionFilename(header)).toBe(name.normalize('NFC'))
  })
})
