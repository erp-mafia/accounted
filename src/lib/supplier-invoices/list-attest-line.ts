/**
 * How the supplier invoice list shows a row's attest (list-attest.ts decides
 * what the attest is): the line after the status and the Registrerade
 * segment's mark. No imports, so the list page loads none of the attest
 * rules to draw them.
 */

/**
 * One row's attest. People are user ids where listAttestOf answers, and first
 * names once the list route has named them (nameListAttest): null, or left
 * out of `on`, when nobody's name is known.
 */
export type ListAttest =
  | { kind: 'attested'; by: string | null; at: string }
  | { kind: 'waiting'; on: string[] }
  | { kind: 'rejected'; by: string | null }
  | { kind: 'blocked' }
  | { kind: 'below_threshold' }
  /** The policy says never attest for the invoice's supplier, whatever the amount. */
  | { kind: 'supplier_never' }

/** What the row's status cell adds after its status, and whether it carries the attest mark. */
export interface ListAttestLine {
  attest: ListAttest
  /** The invoice waits on its attest (or on whoever must act after a rejection): the mark the Registrerade segment carries. */
  waits: boolean
}

/**
 * Whether and how the status cell shows the attest. The list has no column to
 * spare, so the attest is muted text after the status. Who attested is said
 * only beside "Attesterad", the label it qualifies: beside Förfallen or
 * Delbetald a name and a date would read as that status's.
 */
export function listAttestLine(attest: ListAttest | null | undefined, status: string): ListAttestLine | null {
  if (!attest) return null
  if (attest.kind === 'attested' && status !== 'approved') return null
  return { attest, waits: attest.kind === 'waiting' || attest.kind === 'rejected' || attest.kind === 'blocked' }
}

/** How many of the rows carry the attest mark (listAttestLine: they wait on their attest). */
export function attestWaitCount(rows: ReadonlyArray<{ attest?: ListAttest | null; status: string }>): number {
  return rows.filter((row) => listAttestLine(row.attest, row.status)?.waits === true).length
}

/**
 * The list view whose segment carries the attest mark: Registrerade, where
 * every invoice that can still be attested is, for a company that attests and
 * while one of them waits on its attest (`waiting`, attestWaitCount). The
 * same mark leads a waiting row's attest text, so the eye matches them; a
 * segment of invoices under the threshold only carries none.
 */
export function listTabCarriesAttestMark(tab: string, attests: boolean, waiting: number): boolean {
  return attests && tab === 'registered' && waiting > 0
}
