/**
 * What the verifikat says about its underlag beside the panel: nothing until both the documents
 * and the references are known (a count of 0 while the references are still loading or failed
 * is not "no underlag"), "no underlag" only when both are known empty, else the two counts.
 */
export type UnderlagSummary =
  | { kind: 'unknown' }
  | { kind: 'none' }
  | { kind: 'counts'; documents: number; references: number }

export function underlagSummary(
  documentCount: number | null,
  referencesState: 'loading' | 'error' | 'ready',
  referenceCount: number,
): UnderlagSummary {
  if (documentCount === null || referencesState !== 'ready') return { kind: 'unknown' }
  if (documentCount === 0 && referenceCount === 0) return { kind: 'none' }
  return { kind: 'counts', documents: documentCount, references: referenceCount }
}
