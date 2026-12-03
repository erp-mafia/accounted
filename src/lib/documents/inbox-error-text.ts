/**
 * What an Inkorg error row says to the person.
 *
 * The inbound mail handler stores a sentence on the row (error_message) and
 * the item view shows it. Two of them were not written for the reader: a mail
 * with no attachment and no text to keep was stored in English, and a refused
 * attachment named its raw type ("Avvisad: filtypen
 * application/vnd.openxmlformats-officedocument.spreadsheetml.sheet stöds
 * inte") with no next step. Rows keep what was stored; the view reads those
 * two through here and says them plainly, in the viewer's language. Every
 * other stored sentence is shown as written.
 *
 * The handler writes these texts with the helpers below, so the reader and
 * the writer cannot drift apart.
 */

import { INBOX_UPLOAD_TYPES, declaredDocumentType, extensionForType } from './upload-types'

/** Stored on the row when a mail had no attachment and no text to keep. */
export const NO_ATTACHMENTS_ERROR = 'Email had no attachments'

/** Stored on the row for an attachment whose type the inbox does not take. */
export function rejectedTypeError(type: string, { forwarded }: { forwarded: boolean }): string {
  return forwarded
    ? `Avvisad bilaga från vidarebefordrat mejl: filtypen ${type} stöds inte`
    : `Avvisad: filtypen ${type} stöds inte`
}

const REJECTED_TYPE = /^Avvisad(?: bilaga från vidarebefordrat mejl)?: filtypen (.+) stöds inte$/

/** A message key in the inbox_workspace namespace, with its values. */
export type InboxErrorText =
  | { key: 'error_no_attachments' }
  | { key: 'error_file_type'; values: { type: string } }
  | { key: 'error_file_type_unnamed' }

/** The sentence to show for a stored error, or null to show it as written. */
export function inboxErrorText(stored: string | null | undefined): InboxErrorText | null {
  if (!stored) return null
  const text = stored.trim()
  if (text === NO_ATTACHMENTS_ERROR) return { key: 'error_no_attachments' }
  const refused = REJECTED_TYPE.exec(text)
  if (!refused) return null
  // A type can carry parameters (text/calendar; method=REQUEST).
  const type = declaredDocumentType({ type: refused[1].split(';')[0].trim().toLowerCase() })
  // The handler compares the declared type as written, so a PDF declared as
  // "application/PDF" or with parameters, or a JPEG as image/jpg on older
  // rows, was refused too. Telling that person to save it as a PDF or JPG
  // would be wrong: such a row keeps its stored text.
  if (INBOX_UPLOAD_TYPES.includes(type)) return null
  const ext = extensionForType(type)
  return ext ? { key: 'error_file_type', values: { type: ext } } : { key: 'error_file_type_unnamed' }
}
