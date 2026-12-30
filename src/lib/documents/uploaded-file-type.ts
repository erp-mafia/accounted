import { leavesTypeOpen, receivedFileType } from '@/lib/core/documents/file-type'
import { declaredDocumentType, typeFromFileName } from './upload-types'

/** As far into a file as receivedFileType reads: a PDF's marker starts within the first kilobyte. */
const TYPE_BYTES = 1024 + 5

/**
 * receivedFileType for an uploaded file, which its form calls by a type and a
 * name (declaredDocumentType). Reads its first kilobyte only.
 */
export async function uploadedFileType(file: File): Promise<string> {
  return receivedFileType(await file.slice(0, TYPE_BYTES).arrayBuffer(), declaredDocumentType(file))
}

/** An extension, and not the end of a name without one ("Faktura nr. 12", "kvitto 2026.12.29"). */
const EXTENSION = /\.[a-z][a-z0-9]*$/i

/**
 * For a door that is asked before the file is there: false when neither what
 * the file is called nor its name leaves room for one of `types`. True is no
 * answer to which file it is: its bytes are, once they are there.
 */
export function mayBeOneOf(types: readonly string[], file: { name?: string | null; type?: string | null }): boolean {
  const called = declaredDocumentType(file)
  if ([called, typeFromFileName(file.name)].some((type) => type !== null && types.includes(type))) return true
  return leavesTypeOpen(called) && !EXTENSION.test(file.name ?? '')
}
