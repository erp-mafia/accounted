/**
 * The received-file-type guard catches a door that reads a file's type by
 * hand, from its bytes or from what the sender called it, and leaves the doors
 * that ask receivedFileType alone.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/received-file-type.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('received-file-type', () => {
  it.each([
    'const shown = detectFileMagic(new Uint8Array(buffer))',
    "if (head.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf'",
    "if (text.startsWith('%PDF-')) return true",
    'if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true',
    'if (!INBOX_UPLOAD_TYPES.includes(file.type)) {',
    'const filable = files.filter((f) => INBOX_UPLOAD_TYPES.includes(f.contentType))',
    'if (!UPLOAD_ALLOWED_MIME_TYPES.has(file.type)) {',
    'if (!ALLOWED_DOCUMENT_TYPES.includes(file.type)) {',
    'if (!ALLOWED_DOCUMENT_TYPES.includes(input.file.type)) {',
    'const validationError = validateDocumentFile({ size: file.size, type: file.type })',
    'const invalid = validateDocumentFile({ size: file.size, type: declaredDocumentType(file) })',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const type = receivedFileType(buffer, declaredDocumentType(file))',
    'const type = await uploadedFileType(file)',
    'if (!INBOX_UPLOAD_TYPES.includes(type)) {',
    'const validationError = validateDocumentFile({ size: file.size, type })',
    // A signing service: its route settled the type.
    'const invalid = validateDocumentFile({ size: input.file.buffer.byteLength, type: input.file.type })',
    // A signed upload is asked for its type before there are bytes.
    'if (!UPLOAD_ALLOWED_MIME_TYPES.has(mimeType)) {',
    'if (!EMAIL_ALLOWED_MIME_TYPES.has(download.contentType)) {',
    "import { detectFileMagic } from '@/lib/core/documents/file-type'",
    "'%PDF-1.4\\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj'",
    '// A PDF starts with %PDF-, a JPEG with 0xff 0xd8 0xff.',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
