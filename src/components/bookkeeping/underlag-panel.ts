/**
 * Which underlag the panel beside a verifikat shows (JournalEntryAttachments,
 * variant 'panel'): the one the person picked in the list, while it is still
 * listed, else the first that is the verifikat's underlag. A struck link stays
 * listed but is never shown unasked: it is not this verifikat's underlag.
 */
export function panelDocument<T extends { id: string; link_struck_at?: string | null }>(
  documents: readonly T[],
  pickedId: string | null,
): T | null {
  const picked = pickedId ? documents.find((document) => document.id === pickedId) : undefined
  return picked ?? documents.find((document) => !document.link_struck_at) ?? null
}
