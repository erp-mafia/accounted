import { K2_BALANSRAKNING_TILLGANGAR, K2_RESULTATRAKNING, type StatementNode } from '@/lib/bokslut/ixbrl/document/statements'
import type { StatementRow } from '../types'

/** The label a statement post or sum prints under, by its iXBRL concept. */
function labelOfConcept(nodes: readonly StatementNode[], concept: string): string | null {
  for (const node of nodes) {
    if (node.kind === 'group') {
      const found = labelOfConcept(node.children, concept)
      if (found) return found
    } else if (node.kind !== 'heading' && node.concept === concept) {
      return node.label
    }
  }
  return null
}

// K2 and K3 print these two posts under the same names (statements.ts builds
// both resultaträkningar from one list).
const REVENUE_LABEL = labelOfConcept(K2_RESULTATRAKNING, 'Nettoomsattning')
const OPERATING_RESULT_LABEL = labelOfConcept(K2_RESULTATRAKNING, 'Rorelseresultat')
// K2 and K3 close the kassa och bank subsection with the same sum.
const CASH_TOTAL_LABEL = labelOfConcept(K2_BALANSRAKNING_TILLGANGAR, 'KassaBank')

function postNamed(rows: readonly StatementRow[], label: string | null): StatementRow | undefined {
  return label ? rows.find((row) => !row.is_heading && row.label === label) : undefined
}

export interface IncomeStatementKeyRows {
  revenue?: StatementRow
  operatingResult?: StatementRow
  result?: StatementRow
}

/**
 * The three figures the Resultaträkning step leads with, read from the rows
 * the årsredovisning prints: nettoomsättning, rörelseresultat and årets
 * resultat. A post the report does not print is left out.
 */
export function incomeStatementKeyRows(rows: readonly StatementRow[]): IncomeStatementKeyRows {
  return {
    revenue: postNamed(rows, REVENUE_LABEL),
    operatingResult: postNamed(rows, OPERATING_RESULT_LABEL),
    result: rows.find((row) => row.semantic_key === 'income_statement_result'),
  }
}

/**
 * Kassa och bank at the year end as the balansräkning prints it (the
 * subsection's sum), for the Resultatdisposition step to show beside the
 * dividend. Null when the report prints no such row.
 */
export function cashAtYearEnd(assets: readonly StatementRow[]): number | null {
  return postNamed(assets, CASH_TOTAL_LABEL)?.current ?? null
}
