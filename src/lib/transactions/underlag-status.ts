// From types, never from lib/worklist/categories: Transaktioner ships this file, and that one is server code.
import { NEEDS_DOC_SOURCE_TYPES, underlagInEarlierSystem } from '@/lib/worklist/types'

/**
 * Row-level underlag status for a booked transaction's journal entry.
 *
 * - 'has'     : the verifikation has at least one current-version document,
 *                or is referenced by a supplier invoice whose source document
 *                is retained, or a customer invoice points at it, or booked
 *                körjournal trips back it (BFL 5 kap 7 §: hänvisning till
 *                underlag); callers merge all four kinds of ids into
 *                jeIdsWithDocs
 * - 'missing' : the verifikation's source type requires underlag (BFL 5 kap
 *                7§), has none, and is not exempted via journal_entry_no_doc_required
 * - 'imported': an imported verifikat without an underlag here: its underlag
 *                is kept where the earlier books were kept
 *                (underlagInEarlierSystem), so it is not missing
 * - 'none'    : no statement either way (system-generated source types,
 *                exempted entries): render no badge
 *
 * Mirrors countVerifikatMissingDocument in lib/worklist/categories.ts at row
 * granularity so the per-row "Underlag saknas" badge and the worklist count
 * never disagree on what counts as missing. Contract: callers must pass only
 * POSTED entries (filter journal_entries on status = 'posted', like the
 * worklist does): reversed/corrected entries must render no badge at all,
 * never 'missing'.
 */
export type JeUnderlagStatus = 'has' | 'missing' | 'imported' | 'none'

const NEEDS_DOC = new Set<string>(NEEDS_DOC_SOURCE_TYPES)

export function computeJeUnderlagStatus(
  entries: Array<{ id: string; source_type: string | null }>,
  jeIdsWithDocs: ReadonlySet<string>,
  exemptJeIds: ReadonlySet<string>,
): Record<string, JeUnderlagStatus> {
  const result: Record<string, JeUnderlagStatus> = {}
  for (const entry of entries) {
    if (jeIdsWithDocs.has(entry.id)) {
      result[entry.id] = 'has'
    } else if (
      entry.source_type != null &&
      NEEDS_DOC.has(entry.source_type) &&
      !exemptJeIds.has(entry.id)
    ) {
      result[entry.id] = underlagInEarlierSystem(entry.source_type) ? 'imported' : 'missing'
    } else {
      result[entry.id] = 'none'
    }
  }
  return result
}
