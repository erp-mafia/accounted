import { isBrokenPdf } from '@/lib/documents/read/pdf'
import { codedRefusal } from '@/lib/errors/refusal'

/**
 * Refuses a PDF nobody can open, at the doors an assistant uploads through.
 * What it sends can be cut off by a limit on its side, or typed from memory,
 * and still begins as a PDF. It was archived and the assistant was told so;
 * the reader found it broken only later, when nobody was listening, and the
 * verifikat had an underlag that cannot be opened (BFL 7 kap).
 */
export async function refuseBrokenPdf(buffer: ArrayBuffer, mimeType: string): Promise<void> {
  if (mimeType !== 'application/pdf' || !(await isBrokenPdf(buffer))) return
  throw codedRefusal(
    'DOC_UPLOAD_INVALID_CONTENT',
    `The PDF cannot be opened: it is cut off or damaged. ${buffer.byteLength} bytes arrived and nothing was archived. Compare that with the size of the file, and send the whole file again as raw bytes: gnubok_create_document_upload.`,
  )
}
