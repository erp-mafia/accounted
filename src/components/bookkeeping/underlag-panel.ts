import { isEmptyFile } from '@/lib/core/documents/empty-file'

/**
 * A listed document that is the verifikat's underlag. A struck link and an
 * empty file stay listed, but are not.
 */
export function isUnderlag(document: { link_struck_at?: string | null; file_size_bytes?: number | null }): boolean {
  return !document.link_struck_at && !isEmptyFile(document)
}

/**
 * Which underlag the panel beside a verifikat shows (JournalEntryAttachments,
 * variant 'panel'): the one the person picked in the list, while it is still
 * listed, else the first that is the verifikat's underlag. One that is not
 * (isUnderlag) is never shown unasked.
 */
export function panelDocument<T extends { id: string; link_struck_at?: string | null; file_size_bytes?: number | null }>(
  documents: readonly T[],
  pickedId: string | null,
): T | null {
  const picked = pickedId ? documents.find((document) => document.id === pickedId) : undefined
  return picked ?? documents.find(isUnderlag) ?? null
}
