import type { TICCompanyDocument } from './tic-types'

/** A company's industry code as the app shows and stores it. */
export interface SniCode {
  code: string
  name: string
}

type LensSniEntry = NonNullable<TICCompanyDocument['sniCodes']>[number]

/**
 * The company's SNI codes from the Lens search document, in the register's
 * rank order.
 *
 * Lens lists each code under the classification it was registered in: SNI
 * 2007 entries (`sni_2007Code`) and SNI 2025 entries (`sni_2025Code`) side by
 * side, each list ranked from 1. SNI 2025 replaced SNI 2007 in the business
 * register in December 2025 (SCB), and codes are changed in SNI 2025 since,
 * so a company's SNI 2007 list is what it had before. Reading only the 2007
 * entries showed a company that changed its codes its old ones (three where
 * the register holds five). The SNI 2025 list is the company's codes; the
 * SNI 2007 list stands in only when the document has no SNI 2025 entry.
 *
 * An entry without a code is skipped, a code is listed once, and an entry
 * without a rank follows the ranked ones in the document's order.
 */
export function currentSniCodes(entries: TICCompanyDocument['sniCodes']): SniCode[] {
  const list = entries ?? []
  const sni2025 = list.filter((e) => e.sni_2025Code).map((e) => ranked(e, e.sni_2025Code, e.sni_2025Name))
  const chosen =
    sni2025.length > 0
      ? sni2025
      : list.filter((e) => e.sni_2007Code).map((e) => ranked(e, e.sni_2007Code, e.sni_2007Name))

  const seen = new Set<string>()
  const out: SniCode[] = []
  for (const entry of [...chosen].sort((a, b) => (a.rank === b.rank ? 0 : a.rank - b.rank))) {
    if (seen.has(entry.code)) continue
    seen.add(entry.code)
    out.push({ code: entry.code, name: entry.name })
  }
  return out
}

function ranked(entry: LensSniEntry, code: string | undefined, name: string | undefined): SniCode & { rank: number } {
  return {
    code: code ?? '',
    name: name ?? '',
    rank: typeof entry.rank === 'number' && Number.isFinite(entry.rank) ? entry.rank : Number.POSITIVE_INFINITY,
  }
}
