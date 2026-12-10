/**
 * The movements in equity of a comparison year that came in as an SIE
 * balance file (balance-file-year.ts) and that the file cannot show.
 *
 * A balance file holds each account's balances (#IB, #UB) and the result
 * accounts' saldon (#RES), no verifikat. A K3 årsredovisning whose
 * specification of changes in equity is a statement of its own (K3 (BFNAR
 * 2012:1) 3.10) prints the comparison year's specification beside the
 * year's (k3-document.ts, arsredovisning-k3-pdf.tsx), with each post's
 * changes and the rows of K3 6.3 a-e. The specification derives from the
 * file only what it determines (equity-specification.ts): the year's result
 * and the disposition of last year's. What else moved a post, a dividend against
 * another reduction of fritt eget kapital, a nyemission against a
 * fondemission, an aktieägartillskott against anything else booked on the
 * same account, was a decision the file does not show. The user states it,
 * per post and row of K3's eget kapital matrix, in whole kronor
 * (arsredovisning_narratives.previous_year_equity_movements), and a post's
 * stated rows count only when they tie: their sum must come within less than
 * a krona of what the file does not show of the post's change, to the öre
 * (statedEquityRowsTie), so the post still runs from its opening to its
 * closing and what is left is rounding.
 *
 * Light, so the request schemas and the editor read it without the
 * specification builder.
 */
import { roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { roundOre } from '@/lib/money'
import { EQUITY_MOVEMENT_KINDS, type EquityMovementKind } from './equity-kinds'

/**
 * The equity posts a stated row names: the posts of the K3 specification
 * for every legal form (k3-presentation.ts k3EquityPosts), by concept.
 */
export const STATED_EQUITY_POSTS = [
  'Aktiekapital',
  'EjRegistreratAktiekapital',
  'Medlemsinsatser',
  'Forlagsinsatser',
  'OverkursfondBunden',
  'Uppskrivningsfond',
  'Reservfond',
  'FondUtvecklingsutgifter',
  'Overkursfond',
  'FondVerkligtVarde',
  'BalanseratResultat',
  'AretsResultatEgetKapital',
] as const

export type StatedEquityPost = (typeof STATED_EQUITY_POSTS)[number]

/**
 * K3 rows read from a year's verifikat alone (K3_TRANSFER_ROWS in
 * equity-specification.ts: K3 ÅR rows 16, 18 and 25 of the eget kapital
 * matrix). A comparison year read from a balance file states such a
 * transfer as an omföring, as it did before the rows were read. Leaving
 * them out keeps the narrative save's schema (workflow-schemas.ts), which
 * every company's save and its API and MCP doors take, K2 included, as it
 * was.
 */
const READ_FROM_VERIFIKAT_ONLY: ReadonlySet<EquityMovementKind> = new Set<EquityMovementKind>([
  'minskning_aktiekapital',
  'minskning_bunden_overkursfond',
  'upplosning_uppskrivningsfond',
])

/**
 * The rows a stated movement can be: every kind of the specification but
 * Årets resultat, which the file's #RES gives, Övriga förändringar, which
 * is what is left when nothing is stated, and READ_FROM_VERIFIKAT_ONLY.
 */
export const STATED_EQUITY_KINDS: readonly EquityMovementKind[] = EQUITY_MOVEMENT_KINDS.map((info) => info.kind).filter(
  (kind) => kind !== 'arets_resultat' && kind !== 'ovrigt' && !READ_FROM_VERIFIKAT_ONLY.has(kind),
)

/** One post's stated rows: whole kronor, an increase of the post > 0 (a dividend < 0), as the table prints them. */
export type StatedEquityRows = Partial<Record<EquityMovementKind, number>>

/** The stated rows per post (concept). */
export type PreviousYearEquityMovements = Partial<Record<StatedEquityPost, StatedEquityRows>>

const POSTS: ReadonlySet<string> = new Set(STATED_EQUITY_POSTS)
const KINDS: ReadonlySet<string> = new Set(STATED_EQUITY_KINDS)

/** Why a stated amount cannot stand, or null when it can: the specification prints whole kronor. */
export function statedEquityAmountIssue(amount: number): string | null {
  return Number.isInteger(amount) ? null : 'Ange beloppet i hela kronor.'
}

/** The stored rows, read defensively: known posts and kinds, whole kronor, no zero row and no empty post. */
export function normalizePreviousYearEquityMovements(value: unknown): PreviousYearEquityMovements {
  const result: PreviousYearEquityMovements = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [post, rows] of Object.entries(value as Record<string, unknown>)) {
    if (!POSTS.has(post) || !rows || typeof rows !== 'object' || Array.isArray(rows)) continue
    const kept: StatedEquityRows = {}
    for (const [kind, amount] of Object.entries(rows as Record<string, unknown>)) {
      if (!KINDS.has(kind) || typeof amount !== 'number' || !Number.isFinite(amount)) continue
      const rounded = roundWhole(amount)
      if (rounded !== 0) kept[kind as EquityMovementKind] = rounded
    }
    if (Object.keys(kept).length > 0) result[post as StatedEquityPost] = kept
  }
  return result
}

/** What a save sends: a row with an amount, a row or a post to clear (null), or null for everything. */
export type PreviousYearEquityMovementsPatch = Record<string, Record<string, number | null> | null> | null

/**
 * The stored rows with a save applied, row by row: a row sent replaces that
 * row, a null row removes it, a null post removes the post's rows, null
 * removes everything, and what is not named stays.
 */
export function mergePreviousYearEquityMovements(
  stored: unknown,
  sent: PreviousYearEquityMovementsPatch,
): PreviousYearEquityMovements {
  if (sent === null) return {}
  const merged: Record<string, Record<string, number>> = {}
  for (const [post, rows] of Object.entries(normalizePreviousYearEquityMovements(stored))) merged[post] = { ...rows }
  for (const [post, rows] of Object.entries(sent)) {
    if (rows === null || rows === undefined) {
      delete merged[post]
      continue
    }
    const next = { ...(merged[post] ?? {}) }
    for (const [kind, amount] of Object.entries(rows)) {
      if (amount === null || amount === undefined) delete next[kind]
      else next[kind] = amount
    }
    merged[post] = next
  }
  return normalizePreviousYearEquityMovements(merged)
}

/** The sum of a post's stated rows, in whole kronor. */
export function statedEquityRowsSum(rows: StatedEquityRows | undefined): number {
  return Object.values(rows ?? {}).reduce<number>((sum, amount) => sum + (amount ?? 0), 0)
}

/**
 * What a post's stated rows tie to: what the file does not show of the
 * post's change, to the öre (equity-specification.ts BalanceFileEquityPost).
 */
export interface StatedEquityTarget {
  unexplained_exact: number
}

/**
 * Whether a post's stated rows tie: their sum, in whole kronor, is less than
 * a krona from what the file does not show of the post's change, to the öre
 * (`target`; a post the file shows all of when absent). What is left is
 * rounding, and the specification ties it as it ties every column
 * (equity-specification.ts presentEquitySpecificationYear); a krona or more
 * is a movement still to state. No rows sum to 0, so a post with less than a
 * krona the file does not show ties with none. The one rule the
 * specification applies the rows by, a save is refused on and the editor
 * holds its save on.
 */
export function statedEquityRowsTie(target: StatedEquityTarget | undefined, rows: StatedEquityRows | undefined): boolean {
  return Math.abs(roundOre(statedEquityRowsSum(rows) - (target?.unexplained_exact ?? 0))) < 1
}

/**
 * The completeness codes of a comparison year read from an SIE balance file
 * (equity-specification.ts balanceFileEquityIssues): a post that states
 * nothing and prints what the file does not show of its change as Övriga
 * förändringar, and a post whose stated rows do not tie. The nine steps
 * show both where the rows are stated (flow/issues.ts).
 */
export const PREVIOUS_YEAR_EQUITY_UNSTATED_CODE = 'AR-K3-EQUITY-PREVIOUS-YEAR-UNSTATED'
export const PREVIOUS_YEAR_EQUITY_UNTIED_CODE = 'AR-K3-EQUITY-PREVIOUS-YEAR-UNTIED'

/**
 * Where those codes tell the one-page view to state the rows: in its K3
 * editor. The nine steps state them in Förvaltningsberättelse and name that
 * place instead (flow/issues.ts, inFlowTerms).
 */
export const PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE = 'under K3-upplysningarna: Jämförelseårets förändringar i eget kapital'
