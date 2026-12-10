/**
 * ÅRL uppställningsform presentation rows for the årsredovisning PDF.
 *
 * Walks the row lists the digital filing prints (ixbrl/document/statements.ts)
 * with the same K2 risbs mapping (lib/bokslut/ixbrl/k2-mapper.ts): one list of
 * posts, labels and order per framework, one reading of what is hidden, so
 * the human-readable PDF and the iXBRL cannot diverge.
 *
 * Account numbers must never appear in these labels: Bolagsverket rejects
 * balans- och resultaträkningar that contain kontonummer; the statutory
 * uppställningsform (ÅRL bilaga 1-2) knows only posts, never BAS accounts.
 *
 * Sign conventions match the iXBRL document layer: every ConceptAmount is
 * oriented to the concept's natural balance, and cost/deduction posts get a
 * presentational minus (`displayMinus`) so the RR reads top-to-bottom as
 * intäkter − kostnader = resultat.
 */

import {
  K2_BALANSRAKNING_EGET_KAPITAL_SKULDER,
  K2_BALANSRAKNING_TILLGANGAR,
  K2_RESULTATRAKNING,
  K3_BALANSRAKNING_EGET_KAPITAL_SKULDER,
  K3_BALANSRAKNING_TILLGANGAR,
  K3_RESULTATRAKNING,
  foreningEquityAndLiabilities,
  printedRows,
  type StatementNode,
} from '@/lib/bokslut/ixbrl/document/statements'
import type { K2MappingResult } from '@/lib/bokslut/ixbrl/k2-mapper'
import { k3ConceptAmounts } from '@/lib/bokslut/ixbrl/k3-adapters'
import type { ConceptAmounts } from '@/lib/bokslut/ixbrl/types'
import type { NoteReferences } from './note-references'
import type { StatementRow } from './types'

export type StatementMapping = Pick<K2MappingResult, 'rr' | 'br' | 'totals'> &
  Partial<Pick<K2MappingResult, 'legalForm'>> & {
    /** 'k3': the mapping carries K3's own posts (k3-presentation.ts). Absent for K2. */
    presentation?: 'k3'
  }

/** One statement list and the concept-keyed amounts it prints. */
export interface StatementList {
  nodes: readonly StatementNode[]
  amounts: ConceptAmounts
}

/**
 * The three lists the PDF prints for a mapping, in the framework's own
 * posts and concept names: the resultaträkning, the assets, and the equity
 * and liabilities in the company's equity layout.
 */
export function statementLists(mapping: StatementMapping): {
  resultatrakning: StatementList
  assets: StatementList
  equityLiabilities: StatementList
} {
  const k3 = mapping.presentation === 'k3'
  const { rr, br } = conceptAmounts(mapping)
  const equity = k3 ? K3_BALANSRAKNING_EGET_KAPITAL_SKULDER : K2_BALANSRAKNING_EGET_KAPITAL_SKULDER
  return {
    resultatrakning: { nodes: k3 ? K3_RESULTATRAKNING : K2_RESULTATRAKNING, amounts: rr },
    assets: { nodes: k3 ? K3_BALANSRAKNING_TILLGANGAR : K2_BALANSRAKNING_TILLGANGAR, amounts: br },
    equityLiabilities: {
      nodes: mapping.legalForm === 'ekonomisk_forening' ? foreningEquityAndLiabilities(equity) : equity,
      amounts: br,
    },
  }
}

/** Rows whose legal meaning other checks read, keyed by concept, never by label. */
const SEMANTIC_KEYS: Readonly<Record<string, StatementRow['semantic_key']>> = {
  AretsResultat: 'income_statement_result',
  AretsResultatEgetKapital: 'balance_sheet_current_year_result',
  Aktiekapital: 'balance_sheet_share_capital',
  Forlagsinsatser: 'balance_sheet_forlagsinsatser',
  EgetKapital: 'balance_sheet_equity_total',
}

/**
 * The PDF's rows of one list. A section sets its posts one step in; a
 * subsection two steps, its sum one, and that sum closes it. A line a note
 * is about carries the note's number (`references`, note-references.ts).
 */
function statementRows(
  mapping: StatementMapping,
  { nodes, amounts }: StatementList,
  references: NoteReferences = {},
): StatementRow[] {
  // The mapper leaves `previous` null on every concept when the company has no
  // previous fiscal year; any concept with a number means a jämförelseår exists.
  const hasPrevious = mapping.totals.tillgangar.previous !== null
  let inSubsection = false
  return printedRows(nodes, amounts, mapping.totals).map((row) => {
    if (row.kind === 'heading') {
      inSubsection = row.level === 'subsection'
      return { label: row.label, current: null, previous: null, is_heading: true, indent: inSubsection ? 1 : 0 }
    }
    const isTotal = row.kind === 'sum'
    const indent = isTotal ? (inSubsection ? 1 : 0) : row.indent === false ? 0 : inSubsection ? 2 : 1
    if (isTotal) inSubsection = false
    const sign = row.displayMinus ? -1 : 1
    const semanticKey = SEMANTIC_KEYS[row.concept]
    const notes = references[row.concept]
    return {
      label: row.label,
      current: sign * row.amount.current,
      previous: hasPrevious ? sign * (row.amount.previous ?? 0) : null,
      ...(semanticKey ? { semantic_key: semanticKey } : {}),
      ...(isTotal ? { is_total: true } : {}),
      ...(indent ? { indent } : {}),
      ...(notes && notes.length > 0 ? { notes: [...notes] } : {}),
    }
  })
}

/** The amounts under the framework's own concept names: K3 renames three K2 posts. */
function conceptAmounts(mapping: StatementMapping): Pick<StatementMapping, 'rr' | 'br'> {
  return mapping.presentation === 'k3' ? k3ConceptAmounts(mapping.rr, mapping.br) : mapping
}

/** Resultaträkning: kostnadsslagsindelad per ÅRL bilaga 2, in uppställningsform order. */
export function buildRrRows(mapping: StatementMapping, references?: NoteReferences): StatementRow[] {
  return statementRows(mapping, statementLists(mapping).resultatrakning, references)
}

/** Balansräkning per ÅRL bilaga 1, in the company's equity layout. */
export function buildBrRows(
  mapping: StatementMapping,
  references?: NoteReferences,
): {
  assets: StatementRow[]
  equityLiabilities: StatementRow[]
} {
  const lists = statementLists(mapping)
  return {
    assets: statementRows(mapping, lists.assets, references),
    equityLiabilities: statementRows(mapping, lists.equityLiabilities, references),
  }
}
