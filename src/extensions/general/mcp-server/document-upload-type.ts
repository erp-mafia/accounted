import { INBOX_UPLOAD_TYPES, declaredDocumentType } from '@/lib/documents/upload-types'
import { mayBeOneOf } from '@/lib/documents/uploaded-file-type'
import { codedRefusal } from '@/lib/errors/refusal'
import { refuseBrokenPdf } from './broken-pdf'

/**
 * The upload tools archive underlag, a PDF or an image. A CSV, Excel, text or
 * Markdown file was a plain Error, so the agent read UNKNOWN_ERROR, "Något
 * gick fel. Försök igen." (22 calls in 30 days), for a file no retry makes
 * one. The inbox upload route's code, with where such a file goes instead.
 */
function unsupportedDocumentType(type: string): Error {
  return codedRefusal('DOC_UPLOAD_UNSUPPORTED_TYPE', `Unsupported file type: ${type || 'unknown'}. Allowed: PDF, JPEG, PNG, HEIC, WebP`, {
    description:
      'Send the underlag as a PDF or an image (a text or spreadsheet underlag printed to PDF). A bank statement file ' +
      '(CSV, Excel) is no underlag: send its rows with gnubok_create_transactions, or the user imports it in Accounted ' +
      'under Importera bankfil (/import?mode=bank). A SIE file goes to gnubok_create_sie_upload.',
  })
}

/** What the assistant calls the file: by its mime_type, or by its name when that is missing or generic. */
export function calledUploadType(fileName: string, mimeType: unknown): string {
  return declaredDocumentType({ name: fileName, type: typeof mimeType === 'string' ? mimeType : null })
}

/**
 * Before the bytes are here: refuses a file that by what it is called and by
 * its name can be no underlag, so a bank statement is not sent only to be
 * refused.
 */
export function refuseCalledNoUnderlag(fileName: string, called: string): void {
  if (!mayBeOneOf(INBOX_UPLOAD_TYPES, { name: fileName, type: called })) throw unsupportedDocumentType(called)
}

/**
 * With the bytes here, and the type they settled (receivedFileType): refuses
 * what is no underlag. The archive alone keeps more: a web page called one is
 * how it keeps a mail's text.
 */
export async function refuseNoUnderlag(bytes: ArrayBuffer, type: string): Promise<void> {
  if (!INBOX_UPLOAD_TYPES.includes(type)) throw unsupportedDocumentType(type)
  await refuseBrokenPdf(bytes, type)
}
