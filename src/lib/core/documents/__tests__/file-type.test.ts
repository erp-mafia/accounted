/**
 * Which type a received file is. What its sender calls it is no evidence: a
 * mail names a photographed receipt application/pdf, or a PDF image/pdf. The
 * bytes are, for a PDF and for a picture, and for nothing else.
 */
import { describe, expect, it } from 'vitest'
import { INBOX_UPLOAD_TYPES } from '@/lib/documents/upload-types'
import { receiptImage } from '@/tests/fixtures/receipt-images'
import { validateDocumentMagicBytes } from '../document-service'
import { leavesTypeOpen, receivedFileType } from '../file-type'

function bytesOf(...parts: Array<string | number[]>): ArrayBuffer {
  const encoded = parts.map((part) => (typeof part === 'string' ? [...new TextEncoder().encode(part)] : part))
  return new Uint8Array(encoded.flat()).buffer as ArrayBuffer
}

const PDF = bytesOf('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n')
const ZIP = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]

/** What senders call a file, the real types and the ones that say nothing or something else. */
const CALLED = ['application/pdf', 'image/pdf', 'image/jpeg', 'image/png', 'image/svg+xml', 'application/octet-stream', 'text/plain', 'text/html', '', null, undefined]

describe('a PDF or a picture is what its bytes show, whatever it was called', () => {
  const SHOWN: Record<string, ArrayBuffer> = {
    'application/pdf': PDF,
    'image/jpeg': receiptImage('jpeg'),
    'image/png': receiptImage('png'),
    'image/webp': receiptImage('webp'),
    'image/heic': receiptImage('heic'),
    'image/heif': bytesOf([0, 0, 0, 16], 'ftypmif1', [0, 0, 0, 0]),
  }

  it.each(Object.entries(SHOWN))('%s', (type, bytes) => {
    for (const called of CALLED) expect(receivedFileType(bytes, called)).toBe(type)
    expect(receivedFileType(new Uint8Array(bytes), 'application/pdf')).toBe(type)
  })

  it('covers every type the Inkorg takes', () => {
    expect(Object.keys(SHOWN).sort()).toEqual([...INBOX_UPLOAD_TYPES].sort())
  })

  it('reads a photo that holds a PDF marker in its own data as the photo', () => {
    expect(receivedFileType(receiptImage('embedded-pdf'), 'application/pdf')).toBe('image/jpeg')
  })

  it('takes a PDF after a blank line or a byte order mark under any name', () => {
    expect(receivedFileType(bytesOf('\r\n\r\n', '%PDF-1.7\n'), 'image/pdf')).toBe('application/pdf')
    expect(receivedFileType(bytesOf([0xef, 0xbb, 0xbf], '%PDF-1.7\n'), 'application/octet-stream')).toBe('application/pdf')
  })
})

describe('leavesTypeOpen: what a file is called that does not say which file it is', () => {
  it.each(['', 'application/octet-stream', 'binary/octet-stream', 'image/pdf'])('"%s" does not', (called) => {
    expect(leavesTypeOpen(called)).toBe(true)
  })

  it.each(['application/pdf', 'image/jpeg', 'image/svg+xml', 'text/html', 'application/zip'])('%s does', (called) => {
    expect(leavesTypeOpen(called)).toBe(false)
  })
})

describe('any other file keeps the type it was called', () => {
  it.each([
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytesOf(ZIP)],
    ['application/msword', bytesOf([0xd0, 0xcf, 0x11, 0xe0, 0xa1])],
    ['application/rtf', bytesOf('{\\rtf1 }')],
    ['text/csv', bytesOf('a;b\n1;2\n')],
    ['message/rfc822', bytesOf('Subject: %PDF-1.4\n\n')],
  ])('%s', (called, bytes) => {
    expect(receivedFileType(bytes, called)).toBe(called)
  })

  it('reads the type a mail wrote without its parameters and in lower case', () => {
    expect(receivedFileType(bytesOf('<html></html>'), 'Text/HTML; charset=utf-8')).toBe('text/html')
    expect(receivedFileType(bytesOf('nothing here'), ' application/PDF ; name="kvitto.pdf"')).toBe('application/pdf')
    expect(receivedFileType(new ArrayBuffer(0), undefined)).toBe('')
  })
})

describe('nothing else gets through as a PDF or a picture', () => {
  const HTML = '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'
  const HOSTILE: Record<string, ArrayBuffer> = {
    'a web page': bytesOf(HTML),
    'a web page that mentions the PDF marker': bytesOf('<!DOCTYPE html><html><body>%PDF-1.4</body></html>'),
    'an SVG with a script': bytesOf('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    'a shell script that mentions the PDF marker': bytesOf('#!/bin/sh\n# %PDF-1.4\nrm -rf /\n'),
    'a Windows program that holds the PDF marker': bytesOf('MZ', [0x90, 0x00, 0x03, 0x00], '%PDF-1.4'),
    'a Linux program': bytesOf([0x7f], 'ELF', [0x02, 0x01, 0x01]),
    'a ZIP archive that holds the PDF marker': bytesOf(ZIP, '%PDF-1.4'),
    'a video': bytesOf([0, 0, 0, 16], 'ftypisom', [0, 0, 0, 0]),
    'an animation': bytesOf('GIF89a', [1, 0, 1, 0]),
    'an empty file': new ArrayBuffer(0),
  }

  /** The Inkorg takes the file: its type is on the list, and the archive finds its content to be that. */
  const taken = (bytes: ArrayBuffer, called: string | null | undefined) => {
    const type = receivedFileType(bytes, called)
    return INBOX_UPLOAD_TYPES.includes(type) && validateDocumentMagicBytes(bytes, type) === null
  }

  it('control: a real PDF and a real photo are taken', () => {
    expect(taken(PDF, 'image/pdf')).toBe(true)
    expect(taken(receiptImage('jpeg'), 'application/pdf')).toBe(true)
  })

  it.each(Object.entries(HOSTILE))('%s', (_what, bytes) => {
    // A file called a PDF may have bytes before its marker, as PDF readers allow (document-service.test.ts).
    const mentionsMarker = new TextDecoder('latin1').decode(bytes).includes('%PDF-')
    const names = CALLED.filter((called) => !(mentionsMarker && called === 'application/pdf'))
    expect([...names, ...INBOX_UPLOAD_TYPES.filter((type) => type !== 'application/pdf')].filter((called) => taken(bytes, called))).toEqual([])
  })
})
