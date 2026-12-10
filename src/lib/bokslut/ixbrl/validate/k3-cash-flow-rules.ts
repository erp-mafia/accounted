/**
 * Preflight for what a K3 chapter 7 kassaflödesanalys holds, on top of its
 * arithmetic (k3-rules.ts): rows the K3 taxonomy has no concept for. The
 * taxonomy has no övriga row in any section, so övriga poster (accounts
 * outside every classified range) and övriga finansiella poster (financial
 * items outside every BAS range) print untagged. Chapter 7 fixes no set of
 * lines (Exempel 1 shows how a statement "kan ställas upp"), so such a row
 * warns rather than blocks, as the untagged rows of the equity
 * specification do.
 *
 * Only a chapter 7 statement is read for those: the summary is refused as
 * such (ACC-K3-KFA-SOURCE).
 *
 * Also the one tie the årsredovisning's lock checks with the same function
 * as preflight (k3CashFlowOpeningGap).
 */

import type { K3CashFlowInput } from '../types'
import type { PreflightIssue } from './rules'

const kr = (amount: number) => `${amount.toLocaleString('sv-SE')} kr`

/**
 * Likvida medel at the end of the comparison year against those at the
 * start of the year, as printed: the two are one fact, LikvidaMedel on the
 * same day, so the statement must show one amount. What differs, said, or
 * null; null as well when the comparison year is not printed. Preflight
 * refuses the filing on it (ACC-K3-KFA-TIE, k3-rules.ts) and the
 * årsredovisning the lock (cash-flow-content.ts), both from the rows the
 * document prints (k3CashFlowInput).
 */
export function k3CashFlowOpeningGap(cashFlow: Pick<K3CashFlowInput, 'rows'>): string | null {
  const previousClosing = cashFlow.rows.find((row) => row.key === 'likvida_medel_ub')?.previous ?? null
  const opening = cashFlow.rows.find((row) => row.key === 'likvida_medel_ib')?.current ?? 0
  if (previousClosing === null || previousClosing === opening) return null
  return `Likvida medel vid jämförelseårets slut (${kr(previousClosing)}) skiljer sig från likvida medel vid årets början (${kr(opening)}).`
}

export function k3CashFlowContentIssues(cashFlow: K3CashFlowInput): PreflightIssue[] {
  if (cashFlow.source !== 'chapter7') return []
  const issues: PreflightIssue[] = []
  const moved = (row: K3CashFlowInput['rows'][number]) => row.current !== 0 || (row.previous ?? 0) !== 0

  for (const row of cashFlow.rows) {
    if (row.concept !== null || !moved(row)) continue
    issues.push({
      code: row.key === 'ovriga_poster' ? 'ACC-K3-KFA-UNCLASSIFIED' : 'ACC-K3-KFA-CONCEPT',
      severity: 'warn',
      message: `Kassaflödesanalysens rad "${row.label}" har inget begrepp i K3-taxonomin och lämnas otaggad: granska raden innan inlämning.`,
    })
  }
  return issues
}
