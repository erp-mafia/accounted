/**
 * The comparison year's figures as the person states them, post by post, for
 * a K2 årsredovisning.
 *
 * The comparison column (jämförelsetal) holds, for every post, the amount of
 * the same post for the year before (ÅRL 3 kap. 5 § första stycket), in a
 * column of its own (BFNAR 2016:10 punkt 3.10). K2 does not restate it: an
 * error in an earlier year is corrected in this year's opening balance, and
 * "jämförelsetalen för föregående räkenskapsår [ska] inte räknas om" (punkt
 * 2.12 with its comment). So the column is what last year's årsredovisning
 * printed. Accounted reads it from the books of the year before
 * (build-data.ts), and that is the same thing while those books are the ones
 * the report was made from. When they are not (a year migrated from another
 * system whose ledger was changed after its report was adopted), the person
 * states the figures of the adopted report here, prefilled from the books.
 *
 * Amounts are whole kronor as the årsredovisning prints them: a cost post
 * negative. The mapper works in each post's own orientation (cost positive);
 * statedPreviousAmounts converts, and is the only place that does.
 *
 * A stated column is checked by completeness on what it prints: its balance
 * sheet must balance and its Årets resultat must be the same in both
 * statements (completeness.ts), and a warning asks for it to be reconciled
 * with the adopted report.
 */

import {
  K2_BALANSRAKNING_EGET_KAPITAL_SKULDER,
  K2_BALANSRAKNING_TILLGANGAR,
  K2_RESULTATRAKNING,
  foreningEquityAndLiabilities,
  type StatementNode,
} from '@/lib/bokslut/ixbrl/document/statements'
import {
  K2_RR_MAPPINGS,
  k2BrMappingsFor,
  type K2LegalForm,
  type K2MappingResult,
} from '@/lib/bokslut/ixbrl/k2-mapper'
import { comparisonFigureAmountIssue } from './comparison-figure-amount'

/** The stated figures by K2 concept, whole kronor as printed. */
export type ComparisonFigures = Record<string, number>

/** A save's change: a post sent replaces that post, null removes it; null for the whole field removes them all. */
export type ComparisonFiguresPatch = Record<string, number | null> | null

export type ComparisonStatement = 'income_statement' | 'balance_sheet'

/** One post of the comparison column that can be stated. */
export interface ComparisonFigurePost {
  /** The K2 concept, the key a save uses. */
  concept: string
  /** The post as the statement prints it. */
  label: string
  /** The heading the post is printed under (two posts share a label: Övriga skulder). */
  section: string | null
  statement: ComparisonStatement
  /** What the books give, whole kronor as printed. */
  books: number
  /** What is stated, whole kronor as printed; null when the books' figure prints. */
  stated: number | null
}

/**
 * The comparison column as the editor shows it. Null on a report that has no
 * comparison column to state (K3, the first year, a year whose books could
 * not be read).
 */
export interface ComparisonFiguresState {
  /** The comparison year's name. */
  year: string
  /**
   * Why no figure can be stated now: the comparison year is still open, so
   * its books are corrected instead. What is stated can still be removed.
   */
  refused: 'comparison_year_open' | null
  posts: ComparisonFigurePost[]
}

interface PostNode {
  concept: string
  label: string
  section: string | null
  statement: ComparisonStatement
  displayMinus: boolean
}

function postNodes(nodes: readonly StatementNode[], statement: ComparisonStatement): PostNode[] {
  const out: PostNode[] = []
  let heading: string | null = null
  const walk = (list: readonly StatementNode[]) => {
    for (const node of list) {
      if (node.kind === 'group') walk(node.children)
      else if (node.kind === 'heading') heading = node.label
      else if (node.kind === 'post') {
        out.push({ concept: node.concept, label: node.label, section: heading, statement, displayMinus: node.displayMinus === true })
      }
    }
  }
  walk(nodes)
  return out
}

const postsByForm = new Map<K2LegalForm, PostNode[]>()

/**
 * Every post of the K2 resultaträkning and balansräkning in the form's
 * equity layout, in print order: the posts the mapper fills, never a sum.
 */
function comparisonPostNodes(legalForm: K2LegalForm): PostNode[] {
  const cached = postsByForm.get(legalForm)
  if (cached) return cached
  const rrConcepts = new Set(K2_RR_MAPPINGS.map((mapping) => mapping.concept))
  const brConcepts = new Set(k2BrMappingsFor(legalForm).map((mapping) => mapping.concept))
  const equity =
    legalForm === 'ekonomisk_forening'
      ? foreningEquityAndLiabilities(K2_BALANSRAKNING_EGET_KAPITAL_SKULDER)
      : K2_BALANSRAKNING_EGET_KAPITAL_SKULDER
  const posts = [
    ...postNodes(K2_RESULTATRAKNING, 'income_statement').filter((post) => rrConcepts.has(post.concept)),
    ...postNodes(K2_BALANSRAKNING_TILLGANGAR, 'balance_sheet').filter((post) => brConcepts.has(post.concept)),
    ...postNodes(equity, 'balance_sheet').filter((post) => brConcepts.has(post.concept)),
  ]
  postsByForm.set(legalForm, posts)
  return posts
}

/** The concepts a K2 report of this form takes a stated figure for. */
export function comparisonFigureConcepts(legalForm: K2LegalForm): string[] {
  return comparisonPostNodes(legalForm).map((post) => post.concept)
}

/** The name of a post in either form's statements, under its heading where it has one (two posts share a label); null for no post. */
export function comparisonPostLabel(concept: string): string | null {
  const post = (['aktiebolag', 'ekonomisk_forening'] as const)
    .flatMap(comparisonPostNodes)
    .find((node) => node.concept === concept)
  if (!post) return null
  return post.section ? `${post.section}: ${post.label}` : post.label
}

/** The stored figures, only the posts of this form with an amount a figure can be. */
export function normalizeComparisonFigures(raw: unknown, legalForm: K2LegalForm): ComparisonFigures {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ComparisonFigures = {}
  const stored = raw as Record<string, unknown>
  for (const concept of comparisonFigureConcepts(legalForm)) {
    const amount = stored[concept]
    if (typeof amount === 'number' && comparisonFigureAmountIssue(amount) === null) out[concept] = amount
  }
  return out
}

/** The stored figures with a save's change applied (ComparisonFiguresPatch). */
export function mergeComparisonFigures(stored: unknown, patch: ComparisonFiguresPatch): Record<string, number> {
  if (patch === null) return {}
  const merged: Record<string, number> = {}
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [concept, amount] of Object.entries(stored as Record<string, unknown>)) {
      if (typeof amount === 'number') merged[concept] = amount
    }
  }
  for (const [concept, amount] of Object.entries(patch)) {
    if (amount === null) delete merged[concept]
    else merged[concept] = amount
  }
  return merged
}

/**
 * The stated figures in each post's own orientation, as the mapper takes them
 * (K2MappingOptions.statedPrevious): a cost post printed negative is a
 * positive cost.
 */
export function statedPreviousAmounts(figures: ComparisonFigures, legalForm: K2LegalForm): Record<string, number> {
  const out: Record<string, number> = {}
  for (const post of comparisonPostNodes(legalForm)) {
    const amount = figures[post.concept]
    if (amount === undefined) continue
    out[post.concept] = post.displayMinus && amount !== 0 ? -amount : amount
  }
  return out
}

/**
 * The editor's view of the comparison column: every post, what the books give
 * and what is stated. `books` is the report's mapping without the stated
 * figures.
 */
export function comparisonFiguresState(input: {
  year: string
  closed: boolean
  legalForm: K2LegalForm
  books: Pick<K2MappingResult, 'rr' | 'br'>
  stated: ComparisonFigures
}): ComparisonFiguresState {
  const posts = comparisonPostNodes(input.legalForm).map((post): ComparisonFigurePost => {
    const amounts = post.statement === 'income_statement' ? input.books.rr : input.books.br
    const booked = amounts[post.concept]?.previous ?? 0
    const books = post.displayMinus && booked !== 0 ? -booked : booked
    const stated = input.stated[post.concept]
    return {
      concept: post.concept,
      label: post.label,
      section: post.section,
      statement: post.statement,
      books,
      stated: stated === undefined ? null : stated,
    }
  })
  return { year: input.year, refused: input.closed ? null : 'comparison_year_open', posts }
}
