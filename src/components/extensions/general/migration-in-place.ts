/** How much of each kind an import brought into Accounted. */
export interface InPlaceCounts {
  years?: number
  customers?: number
  suppliers?: number
  invoices?: number
}

type Translate = (key: string, values?: Record<string, string | number>) => string

/** "3 räkenskapsår", "412 kunder", "1 903 fakturor": one part per kind that came in. */
export function inPlaceParts(t: Translate, counts: InPlaceCounts): string[] {
  return (['years', 'customers', 'suppliers', 'invoices'] as const).flatMap((kind) => {
    const count = counts[kind] ?? 0
    return count > 0 ? [t(`ext_arcim_result_count_${kind}`, { count })] : []
  })
}

/**
 * The sentence a finished import opens with: what came in, before anything a
 * person may want to look at. "Allt" is said only when nothing was left out,
 * neither a record that did not come in nor one the import skipped. Null when
 * nothing came in.
 */
export function inPlaceSentence(t: Translate, counts: InPlaceCounts, everything: boolean): string | null {
  const parts = inPlaceParts(t, counts)
  if (parts.length === 0) return null
  return t(everything ? 'ext_arcim_result_all_in_place' : 'ext_arcim_result_in_place', { items: parts.join(', ') })
}
