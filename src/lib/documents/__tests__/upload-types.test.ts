import { describe, expect, it } from 'vitest'
import {
  ALLOWED_DOCUMENT_TYPES,
  DOCUMENT_UPLOAD_ACCEPT,
  INBOX_UPLOAD_ACCEPT,
  INBOX_UPLOAD_TYPES,
  INBOX_UPLOAD_WITH_MAIL_ACCEPT,
  declaredDocumentType,
  isAllowedDocumentFile,
  isAllowedInboxFile,
  isAllowedInboxUploadWithMail,
  isSavedMailFile,
} from '../upload-types'

describe('declaredDocumentType', () => {
  it('reads a .csv as text/csv whatever the browser called it (crm#268)', () => {
    expect(declaredDocumentType({ name: 'export.csv', type: 'text/csv' })).toBe('text/csv')
    // Windows with Excel installed
    expect(declaredDocumentType({ name: 'export.csv', type: 'application/vnd.ms-excel' })).toBe('text/csv')
    expect(declaredDocumentType({ name: 'EXPORT.CSV', type: '' })).toBe('text/csv')
    expect(declaredDocumentType({ name: 'export.csv', type: 'application/octet-stream' })).toBe('text/csv')
    expect(declaredDocumentType({ name: 'export.csv', type: 'text/plain' })).toBe('text/csv')
  })

  it('keeps a real Excel file Excel, and never rewrites a declared type for other extensions', () => {
    expect(declaredDocumentType({ name: 'bok.xls', type: 'application/vnd.ms-excel' })).toBe('application/vnd.ms-excel')
    expect(declaredDocumentType({ name: 'kvitto.pdf', type: 'image/jpeg' })).toBe('image/jpeg')
    expect(declaredDocumentType({ name: 'anteckning.txt', type: 'text/plain' })).toBe('text/plain')
  })

  it('reads the other spellings of a JPEG as image/jpeg, whatever the extension says', () => {
    expect(declaredDocumentType({ name: 'IMG_4711.JPG', type: 'image/jpg' })).toBe('image/jpeg')
    expect(declaredDocumentType({ name: 'kvitto.jpeg', type: 'IMAGE/JPG' })).toBe('image/jpeg')
    expect(declaredDocumentType({ name: 'scan', type: 'image/pjpeg' })).toBe('image/jpeg')
    expect(isAllowedInboxFile({ type: declaredDocumentType({ name: 'IMG_4711.JPG', type: 'image/jpg' }) })).toBe(true)
  })

  it('reads a type whatever its case and parameters', () => {
    expect(declaredDocumentType({ name: 'kvitto', type: 'Application/PDF; name="kvitto.pdf"' })).toBe('application/pdf')
    expect(declaredDocumentType({ name: 'export.csv', type: 'text/plain; charset=utf-8' })).toBe('text/csv')
    expect(declaredDocumentType({ name: 'IMG_7484.HEIC', type: 'Application/Octet-Stream' })).toBe('image/heic')
    expect(isAllowedInboxFile({ name: 'kvitto.pdf', type: 'Application/PDF' })).toBe(true)
  })

  it('leaves a type no file has as it is: only the bytes can say which file image/pdf is', () => {
    expect(declaredDocumentType({ name: 'faktura.pdf', type: 'image/pdf' })).toBe('image/pdf')
  })

  it('takes office types from the extension when the browser declared none', () => {
    expect(declaredDocumentType({ name: 'avtal.docx', type: '' })).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
    expect(declaredDocumentType({ name: 'protokoll.odt', type: 'application/octet-stream' })).toBe(
      'application/vnd.oasis.opendocument.text',
    )
    expect(declaredDocumentType({ name: 'IMG_7484.heic', type: '' })).toBe('image/heic')
    expect(declaredDocumentType({ name: 'okänd.xyz', type: '' })).toBe('')
    expect(declaredDocumentType({ name: 'utan-filändelse', type: '' })).toBe('')
    expect(declaredDocumentType({ name: null, type: '' })).toBe('')
  })
})

describe('isAllowedDocumentFile', () => {
  it('accepts CSV, office files and receipts, refuses the rest', () => {
    expect(isAllowedDocumentFile({ name: 'export.csv', type: 'application/vnd.ms-excel' })).toBe(true)
    expect(isAllowedDocumentFile({ name: 'export.csv', type: '' })).toBe(true)
    expect(isAllowedDocumentFile({ name: 'avtal.docx', type: '' })).toBe(true)
    expect(isAllowedDocumentFile({ name: 'kvitto.pdf', type: 'application/pdf' })).toBe(true)
    expect(isAllowedDocumentFile({ name: 'IMG_7484.heic', type: '' })).toBe(true)
    expect(isAllowedDocumentFile({ name: 'run.exe', type: 'application/x-msdownload' })).toBe(false)
    expect(isAllowedDocumentFile({ name: 'arkiv.zip', type: 'application/zip' })).toBe(false)
  })
})

describe('DOCUMENT_UPLOAD_ACCEPT', () => {
  it('offers exactly the extensions whose type the allowlist accepts', () => {
    const extensions = DOCUMENT_UPLOAD_ACCEPT.split(',')
    expect(extensions).toContain('.csv')
    expect(extensions).toContain('.docx')
    for (const ext of extensions) {
      expect(ext.startsWith('.')).toBe(true)
      expect(ALLOWED_DOCUMENT_TYPES).toContain(declaredDocumentType({ name: `f${ext}`, type: '' }))
    }
  })

  it('leaves HEIC out so iOS transcodes a library pick to JPEG, while the allowlist still takes a dropped one', () => {
    expect(DOCUMENT_UPLOAD_ACCEPT.split(',')).not.toContain('.heic')
    expect(DOCUMENT_UPLOAD_ACCEPT.split(',')).not.toContain('.heif')
    expect(isAllowedDocumentFile({ name: 'IMG_7484.heic', type: 'image/heic' })).toBe(true)
  })
})

describe('INBOX_UPLOAD_ACCEPT', () => {
  it('offers only what the inbox route takes: no office files', () => {
    const extensions = INBOX_UPLOAD_ACCEPT.split(',')
    expect(extensions).toEqual(['.pdf', '.jpg', '.jpeg', '.png', '.webp'])
    for (const ext of extensions) {
      expect(INBOX_UPLOAD_TYPES).toContain(declaredDocumentType({ name: `f${ext}`, type: '' }))
    }
  })

  it('reads a file the way the inbox route does: by its declared type, or by its name when the browser gave none', () => {
    expect(isAllowedInboxFile({ name: 'IMG_7484.HEIC', type: '' })).toBe(true)
    expect(isAllowedInboxFile({ name: 'avtal.docx', type: '' })).toBe(false)
    expect(isAllowedInboxFile({ type: 'image/heic' })).toBe(true)
    expect(isAllowedInboxFile({ type: 'application/pdf' })).toBe(true)
    expect(isAllowedInboxFile({ type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })).toBe(false)
    expect(isAllowedInboxFile({ type: '' })).toBe(false)
  })
})

describe('a saved mail (.eml)', () => {
  it('is offered by the Inkorg\'s Ladda upp only, on top of what the inbox route takes', () => {
    expect(INBOX_UPLOAD_WITH_MAIL_ACCEPT.split(',')).toEqual([...INBOX_UPLOAD_ACCEPT.split(','), '.eml'])
    expect(INBOX_UPLOAD_ACCEPT.split(',')).not.toContain('.eml')
    expect(DOCUMENT_UPLOAD_ACCEPT.split(',')).not.toContain('.eml')
  })

  it('is read by its type, or by its name when the browser gave none or only the generic one', () => {
    expect(isSavedMailFile({ name: 'kvitto.eml', type: 'message/rfc822' })).toBe(true)
    expect(isSavedMailFile({ name: 'kvitto', type: 'message/rfc822' })).toBe(true)
    expect(isSavedMailFile({ name: 'Kvitto.EML', type: '' })).toBe(true)
    expect(isSavedMailFile({ name: 'kvitto.eml', type: 'application/octet-stream' })).toBe(true)
    expect(isSavedMailFile({ name: 'kvitto.eml', type: 'application/pdf' })).toBe(false)
    expect(isSavedMailFile({ name: 'kvitto.pdf', type: '' })).toBe(false)
  })

  it('is no document of its own: neither the archive nor the inbox route takes it as one', () => {
    const eml = { name: 'kvitto.eml', type: 'message/rfc822' }
    expect(isAllowedDocumentFile(eml)).toBe(false)
    expect(isAllowedInboxFile(eml)).toBe(false)
    expect(isAllowedInboxUploadWithMail(eml)).toBe(true)
    expect(isAllowedInboxUploadWithMail({ name: 'kvitto.pdf', type: 'application/pdf' })).toBe(true)
    expect(isAllowedInboxUploadWithMail({ name: 'avtal.docx', type: '' })).toBe(false)
  })
})
