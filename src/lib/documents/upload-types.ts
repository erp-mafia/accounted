/**
 * The file types a document upload accepts, and how a browser-declared type
 * is read. Pure and dependency-free on purpose: the server validation
 * (lib/core/documents/document-service.ts) and the browser drop zones import
 * the same list, so the picker can never offer a format the check refuses
 * (crm#268: DocumentUploadZone offered .csv and office files in its picker
 * but kept its own four-type list, so every CSV was refused before upload).
 */

/**
 * Office, OpenDocument, RTF and CSV documents (agreements, minutes, statements
 * arriving as files rather than PDFs). Read by the Arkiv reading layer
 * (lib/documents/read). Kept here, not imported from there, so this module
 * stays free of the reader's dependencies.
 */
export const OFFICE_DOCUMENT_TYPES = [
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/rtf',
  'text/rtf',
  'text/csv',
]

export const ALLOWED_DOCUMENT_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  // The iPhone default. Verified by its ISO-BMFF brand like any other image,
  // read by the vision model after a decode, served to the viewer as JPEG.
  // Before 2026-09-24 the app's own drop zone refused it while the MCP and
  // the channels took it.
  'image/heic',
  'image/heif',
  ...OFFICE_DOCUMENT_TYPES,
]

/**
 * The type a file extension implies, for what a browser leaves blank or
 * generic: a HEIC arrives with no type or as application/octet-stream (prod,
 * 2026-09-24), and office files often do too on machines without the app.
 */
const EXTENSION_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  csv: 'text/csv',
}

/**
 * The extension a type is known by (.xlsx for Excel's type), for telling a
 * person which kind of file was refused. Null for a type the map does not
 * name: the caller then speaks of the file without one.
 */
export function extensionForType(type: string): string | null {
  const ext = Object.entries(EXTENSION_TYPES).find(([, t]) => t === type)?.[0]
  return ext ? `.${ext}` : null
}

/**
 * What browsers declare for a .csv besides text/csv: Windows maps the
 * extension to Excel's type when Excel is installed, and some systems call it
 * plain text. The bytes are still CSV text, and the server's content check
 * for application/vnd.ms-excel expects an OLE binary, so the declared type is
 * corrected to text/csv instead of letting the check refuse a real CSV.
 */
const CSV_ALIASES = new Set(['application/vnd.ms-excel', 'text/plain', 'application/csv', 'text/x-csv', 'text/comma-separated-values'])

/**
 * Spellings of a JPEG's type that are not image/jpeg: image/jpg, which mail
 * clients send for a photo (a .JPG receipt mailed to the inbox, prod
 * 2026-11-24), and Internet Explorer's image/pjpeg. The bytes are a JPEG, and
 * the server's content check reads them as one under image/jpeg.
 */
const JPEG_ALIASES = new Set(['image/jpg', 'image/pjpeg'])

/**
 * What the invoice inbox takes, and with it every flow that hands a receipt or
 * an invoice to its extraction (Utlägg, a new supplier invoice's underlag):
 * PDFs and photos, never office files. The inbox upload route checks this
 * list (extensions/general/invoice-inbox/lib/upload-and-extract.ts).
 */
export const INBOX_UPLOAD_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/heif',
  'image/webp',
]

/**
 * Taken by every route, never offered in a file picker: when `accept` leaves
 * HEIC out, iOS Safari transcodes a photo-library pick to JPEG, which every
 * reader handles and which is smaller (DECISIONS.md 2026-08-13). A HEIC that
 * is dropped, mailed or sent over WhatsApp is still taken and decoded.
 */
const PICKER_HIDDEN_TYPES = new Set(['image/heic', 'image/heif'])

/** The `accept` attribute that offers exactly the extensions of `types`, minus the picker-hidden ones. */
function pickerAccept(types: readonly string[]): string {
  return Object.entries(EXTENSION_TYPES)
    .filter(([, type]) => types.includes(type) && !PICKER_HIDDEN_TYPES.has(type))
    .map(([ext]) => `.${ext}`)
    .join(',')
}

/**
 * The input `accept` attribute for every picker whose file is stored as a
 * document (POST /api/documents, a new version, reconciliation and import
 * underlag): it offers only what ALLOWED_DOCUMENT_TYPES takes.
 */
export const DOCUMENT_UPLOAD_ACCEPT = pickerAccept(ALLOWED_DOCUMENT_TYPES)

/** The input `accept` attribute for every picker whose file goes to the inbox upload. */
export const INBOX_UPLOAD_ACCEPT = pickerAccept(INBOX_UPLOAD_TYPES)

/** True when the inbox upload route would take this file, by its declared type or, for one the browser gave none, by its name (a HEIC). */
export function isAllowedInboxFile(file: { name?: string | null; type?: string | null }): boolean {
  return INBOX_UPLOAD_TYPES.includes(declaredDocumentType(file))
}

function extensionOf(name: string | null | undefined): string {
  const lower = (name ?? '').toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 ? lower.slice(dot + 1) : ''
}

/**
 * A saved mail (.eml). Only the Inkorg's Ladda upp takes one, and files it as
 * the mail it is (its attachments, and its body when that is the receipt),
 * never as a document of its own: it is in no list above, so no other upload,
 * picker or the document archive takes it.
 */
export const SAVED_MAIL_TYPE = 'message/rfc822'

/** True for a saved mail: declared message/rfc822, or named .eml with no type or only the generic one. */
export function isSavedMailFile(file: { name?: string | null; type?: string | null }): boolean {
  const type = (file.type ?? '').toLowerCase()
  if (type === SAVED_MAIL_TYPE) return true
  return extensionOf(file.name) === 'eml' && (type === '' || type === 'application/octet-stream')
}

/** The `accept` attribute of the Inkorg's Ladda upp: what the inbox upload takes, and a saved mail. */
export const INBOX_UPLOAD_WITH_MAIL_ACCEPT = `${INBOX_UPLOAD_ACCEPT},.eml`

/** True when the Inkorg's Ladda upp sends this file: a type the inbox upload takes, or a saved mail. */
export function isAllowedInboxUploadWithMail(file: { name?: string | null; type?: string | null }): boolean {
  return isAllowedInboxFile(file) || isSavedMailFile(file)
}

/** The type a file name's extension implies, or null for a name that says none of these. */
export function typeFromFileName(name: string | null | undefined): string | null {
  const extension = extensionOf(name)
  // Own keys only: a file may be called "x.constructor".
  return Object.hasOwn(EXTENSION_TYPES, extension) ? EXTENSION_TYPES[extension] : null
}

/**
 * The declared type, in lower case and without parameters ("application/PDF;
 * name=x" is application/pdf), or the one the file extension implies when the
 * browser declared none, only the generic one, or a known alias of CSV; a
 * known alias of JPEG reads as image/jpeg.
 */
export function declaredDocumentType(file: { name?: string | null; type?: string | null }): string {
  const type = (file.type ?? '').split(';')[0].trim().toLowerCase()
  const unnamed = type === '' || type === 'application/octet-stream'
  if (extensionOf(file.name) === 'csv' && (unnamed || CSV_ALIASES.has(type))) return 'text/csv'
  if (JPEG_ALIASES.has(type)) return 'image/jpeg'
  return unnamed ? (typeFromFileName(file.name) ?? type) : type
}

/** True when an upload of this file would pass the type allowlist. */
export function isAllowedDocumentFile(file: { name?: string | null; type?: string | null }): boolean {
  return ALLOWED_DOCUMENT_TYPES.includes(declaredDocumentType(file))
}

/** Two names for one kind of file: a HEIC photo and an RTF text open under either extension. */
const SAME_KIND: Record<string, string> = { 'image/heif': 'image/heic', 'text/rtf': 'application/rtf' }

/** A JPEG's rarer extensions (Chrome on Windows saves one as .jfif). No picker offers them. */
const RARE_JPEG_EXTENSIONS = new Set(['jfif', 'jpe'])

const kindOf = (type: string) => SAME_KIND[type] ?? type

function extensionFits(name: string, kind: string): boolean {
  if (kind === 'image/jpeg' && RARE_JPEG_EXTENSIONS.has(extensionOf(name))) return true
  const said = typeFromFileName(name)
  return said !== null && kindOf(said) === kind
}

/**
 * The name a stored document leaves Accounted under: the sender's own, with
 * the extension of the type it is stored as. The archive stores a photo
 * mailed as kvitto.pdf as the JPEG it is and keeps the name, so a computer
 * that saved it as kvitto.pdf opened it as a damaged PDF. Every door that
 * hands a stored document out names it here (a download, a signed link, a
 * mail, an e-invoice, the archive); the stored name, and the one the app
 * shows, stay what the sender called it.
 *
 * Only the end of the name changes, to an extension of EXTENSION_TYPES: the
 * caller's own encoding (header, XML, ZIP path) still has to hold for the
 * rest. A name that already fits and a type the app has no extension for are
 * left alone. An extension of another type is replaced; anything else after a
 * dot ("Kvitto 2026.12") belongs to the name, and the extension is added.
 */
export function downloadFileName(name: string, storedType: string | null | undefined): string {
  const trimmed = name.trimEnd()
  const kind = kindOf(declaredDocumentType({ name: trimmed, type: storedType }))
  const extension = extensionForType(kind)
  if (!extension || extensionFits(trimmed, kind)) return name
  const stem = typeFromFileName(trimmed) ? trimmed.slice(0, trimmed.lastIndexOf('.')) : trimmed
  // kvitto.jpg.pdf, a JPEG, is kvitto.jpg.
  return extensionFits(stem, kind) ? stem : `${stem || 'dokument'}${extension}`
}
