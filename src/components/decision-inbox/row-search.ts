/**
 * The Inkorg's search, over the rows of the shown group: a row is found by
 * what Att bokföra and Bankrader find one by (lib/lists/row-search.ts), its
 * text, its date as written or its amount as stored. A row's text is what
 * the list shows it as (rowFace: its title and its counterpart) beside its
 * own name, so a purchase is found by the bank's words and by the name on
 * screen. A question or a proposal is found by the bank rows it took in too:
 * they are listed nowhere else. A proposal is found by its number: "#18" is
 * that one alone.
 *
 * Pure: no client, no I/O, no React.
 */
import { bankRowMatchesSearch, rowSearchQuery } from '@/lib/lists/row-search'
import type { NextStepList, NextStepPlace, NextStepRow } from '@/lib/worklist/next-step-list'
import { operationNumberOf } from '@/lib/pending-operations/operation-number'
import { rowFace, type RowFaceSources } from './row-face'

function rowMatches(row: NextStepRow, query: string, sources: RowFaceSources): boolean {
  if (/^#\d+$/.test(query)) {
    const op = row.subject.kind === 'proposal' ? sources.proposals.get(row.subject.operationId) : null
    return `#${operationNumberOf(op)}` === query
  }
  const face = rowFace(row, sources)
  // On lines of their own, so a search never matches across two names.
  const text = [row.name, face.title, face.counterpart?.name].filter(Boolean).join('\n')
  return (
    bankRowMatchesSearch({ description: text, date: row.date, amount: face.figure.amount }, query) ||
    row.takenIn.some((taken) => bankRowMatchesSearch({ description: taken.name, date: taken.date, amount: taken.amount }, query))
  )
}

/**
 * A row as the search leaves it, or null when it is not found. A fold (a
 * portal's purchases, a feed's rows) found by its own name is whole; else it
 * holds the rows the search found in it, and counts those.
 */
function foundRow(row: NextStepRow, query: string, sources: RowFaceSources, held: string | null): NextStepRow | null {
  const matches = (one: NextStepRow) => one.key === held || rowMatches(one, query, sources)
  if (row.subject.kind !== 'fold') return matches(row) ? row : null
  if (bankRowMatchesSearch({ description: row.name, date: null, amount: null }, query)) return row
  const { fold } = row.subject
  const members = fold.members.filter(matches)
  if (members.length === 0) return null
  return { ...row, date: members[0].date, subject: { kind: 'fold', fold: { ...fold, members } } }
}

/**
 * The list with the shown place cut to the rows the search finds, every
 * other place as it was. The place stays when nothing is found (its list is
 * empty, never another group's). An empty search is the list itself. The
 * `held` row stays whatever it says: the open one, found when it opened.
 */
export function searchPlace(
  list: NextStepList,
  place: NextStepPlace | null,
  search: string,
  sources: RowFaceSources,
  held: string | null = null,
): NextStepList {
  const query = rowSearchQuery(search)
  if (!query || place === null) return list
  const found = (rows: readonly NextStepRow[]) => rows.flatMap((row) => foundRow(row, query, sources, held) ?? [])
  if (place === 'pa_vag') return { ...list, onTheWay: found(list.onTheWay) }
  return { ...list, groups: list.groups.map((entry) => (entry.group === place ? { ...entry, rows: found(entry.rows) } : entry)) }
}
