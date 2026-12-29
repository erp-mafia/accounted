/**
 * The handed-out-file-name guard catches a door that sends a stored document
 * out under the sender's name as it is, and leaves the doors that ask
 * downloadFileName, and an answer that shows the stored name, alone.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/handed-out-file-name.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('handed-out-file-name', () => {
  it.each([
    "'Content-Disposition': contentDisposition('inline', row.file_name),",
    "'Content-Disposition': contentDisposition(copy ? 'attachment' : 'inline', doc.file_name),",
    "'Content-Disposition': contentDisposition('inline', `${doc.file_name.replace(/x/, '')}.jpg`),",
    'filename: row.file_name,',
    'attachments: docs.map((d) => ({ filename: d.document!.file_name, content })),',
    'const { data } = await signDocumentObject(db, key, companyId, 60, { download: doc.file_name })',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "'Content-Disposition': contentDisposition('inline', downloadFileName(row.file_name, row.mime_type)),",
    'filename: downloadFileName(row.file_name, row.mime_type),',
    '{ download: downloadFileName(doc.file_name, doc.mime_type) }',
    'file_name: doc.file_name,',
    'fileName: doc.file_name,',
    "'Content-Disposition': contentDisposition('attachment', fileName),",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
