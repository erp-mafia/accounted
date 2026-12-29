import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { NO_ATTACHMENTS_ERROR, UNREADABLE_FILE_ERROR, inboxErrorText, rejectedTypeError } from '../inbox-error-text'
import { extensionForType } from '../upload-types'

// What the Inkorg item view shows for a stored error_message: the key and
// values it renders, in the viewer's language.
function shown(stored: string, locale: 'sv' | 'en'): string {
  const messages = (locale === 'sv' ? sv : en).inbox_workspace as Record<string, string>
  const text = inboxErrorText(stored)
  if (!text) return stored
  const template = messages[text.key]
  return 'values' in text ? template.replace('{type}', text.values.type) : template
}

describe('the Inkorg says a stored error plainly', () => {
  it('says a mail with nothing to keep in Swedish, with what to send instead', () => {
    // Stored in English by the inbound handler, shown as written before.
    const sentence = shown('Email had no attachments', 'sv')
    expect(sentence).toBe(sv.inbox_workspace.error_no_attachments)
    expect(sentence).toContain('Skicka kvittot eller fakturan som bilaga')
    expect(sentence).not.toMatch(/Email had/)
    expect(shown('Email had no attachments', 'en')).toBe(en.inbox_workspace.error_no_attachments)
  })

  it('names a refused Excel file by its extension, never its raw type, and says what to do', () => {
    const stored = 'Avvisad: filtypen application/vnd.openxmlformats-officedocument.spreadsheetml.sheet stöds inte'
    expect(inboxErrorText(stored)).toEqual({ key: 'error_file_type', values: { type: '.xlsx' } })
    const sentence = shown(stored, 'sv')
    expect(sentence).toContain('.xlsx')
    // The Inkorg refuses it; Arkiv and verifikat attachments take office files.
    expect(sentence).toContain('Inkorgen tar inte emot')
    expect(sentence).toContain('spara den som PDF, JPG eller PNG')
    expect(sentence).not.toContain('application/')
    expect(shown(stored, 'en')).toContain('.xlsx')
  })

  it('reads a refused attachment of a forwarded mail the same way', () => {
    expect(inboxErrorText('Avvisad bilaga från vidarebefordrat mejl: filtypen text/csv stöds inte'))
      .toEqual({ key: 'error_file_type', values: { type: '.csv' } })
  })

  it('names a refused archive, e-invoice file or calendar invite mail brings, which no upload takes', () => {
    for (const [type, ext] of [
      ['application/zip', '.zip'],
      ['application/x-zip-compressed', '.zip'],
      ['application/xml', '.xml'],
      ['text/xml', '.xml'],
      ['text/calendar; method=REQUEST', '.ics'],
    ]) {
      const stored = `Avvisad: filtypen ${type} stöds inte`
      expect(inboxErrorText(stored)).toEqual({ key: 'error_file_type', values: { type: ext } })
      const sentence = shown(stored, 'sv')
      expect(sentence).toContain(ext)
      expect(sentence).toContain('spara den som PDF, JPG eller PNG')
      expect(sentence).not.toContain(type)
    }
  })

  it('speaks of the file without a type when the type has no known extension', () => {
    for (const type of ['application/octet-stream', 'application/pkcs7-signature']) {
      const stored = `Avvisad: filtypen ${type} stöds inte`
      expect(inboxErrorText(stored)).toEqual({ key: 'error_file_type_unnamed' })
      expect(shown(stored, 'sv')).not.toContain(type)
    }
  })

  it('reads a type that carries parameters', () => {
    expect(inboxErrorText('Avvisad: filtypen application/vnd.ms-excel; name=x stöds inte'))
      .toEqual({ key: 'error_file_type', values: { type: '.xls' } })
  })

  it('keeps the stored text for a type the inbox takes, declared in another spelling', () => {
    // The handler compares the declared type as written, so these were
    // refused; "save it as a PDF" would be wrong for a PDF.
    for (const type of ['application/PDF', 'application/pdf; name=kvitto.pdf', 'image/JPEG', 'image/jpg']) {
      const stored = `Avvisad: filtypen ${type} stöds inte`
      expect(inboxErrorText(stored)).toBeNull()
      expect(shown(stored, 'sv')).toBe(stored)
    }
  })

  it('says what to do with a file whose content could not be read, never to send it again as it is', () => {
    for (const stored of [
      UNREADABLE_FILE_ERROR,
      // Stored before the sentence was the row's own: raw types, and only "send it again".
      'Bilagan kunde inte tas emot: Filinnehållet matchar inte den angivna filtypen (förväntade application/pdf, hittade image/jpeg). Skicka den igen.',
      'Bilagan kunde inte tas emot: Filinnehållet kunde inte verifieras som application/pdf. Filen verkar vara skadad. Skicka den igen.',
      'Bilagan kunde inte läsas, så den sparades inte',
    ]) {
      expect(inboxErrorText(stored)).toEqual({ key: 'error_file_unreadable' })
      expect(shown(stored, 'sv')).toContain('spara den som PDF, JPG eller PNG och ladda upp den')
      expect(shown(stored, 'sv')).toContain('be avsändaren om en ny')
      expect(shown(stored, 'sv')).not.toMatch(/application\/|igen/)
      expect(shown(stored, 'en')).toContain('save it as a PDF, JPG or PNG and upload it')
    }
  })

  it('shows every other stored sentence as written', () => {
    for (const stored of [
      // A failure of ours: the same file may well go through the next time.
      'Bilagan kunde inte tas emot: Failed to upload document: socket closed. Skicka den igen.',
      'Bilagan är för stor',
      'Mejlet innehöll bara signaturbilder och ingen mejltext att spara som underlag',
      'Det vidarebefordrade meddelandet innehöll inga bilagor',
    ]) {
      expect(inboxErrorText(stored)).toBeNull()
      expect(shown(stored, 'sv')).toBe(stored)
    }
    expect(inboxErrorText(null)).toBeNull()
    expect(inboxErrorText('')).toBeNull()
  })

  it('reads exactly what the inbound handler writes', () => {
    expect(inboxErrorText(NO_ATTACHMENTS_ERROR)).toEqual({ key: 'error_no_attachments' })
    expect(inboxErrorText(rejectedTypeError('image/gif', { forwarded: false })))
      .toEqual({ key: 'error_file_type', values: { type: '.gif' } })
    expect(inboxErrorText(rejectedTypeError('application/msword', { forwarded: true })))
      .toEqual({ key: 'error_file_type', values: { type: '.doc' } })
  })

  it('has every sentence in both languages, the typed one with its {type}', () => {
    for (const key of ['error_heading', 'error_no_attachments', 'error_file_type', 'error_file_type_unnamed', 'error_file_unreadable'] as const) {
      expect(sv.inbox_workspace[key]).toBeTruthy()
      expect(en.inbox_workspace[key]).toBeTruthy()
    }
    expect(sv.inbox_workspace.error_file_type).toContain('{type}')
    expect(en.inbox_workspace.error_file_type).toContain('{type}')
  })
})

describe('extensionForType', () => {
  it('names the extension a type is known by, or null', () => {
    expect(extensionForType('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('.docx')
    expect(extensionForType('application/pdf')).toBe('.pdf')
    expect(extensionForType('application/zip')).toBeNull()
  })
})
