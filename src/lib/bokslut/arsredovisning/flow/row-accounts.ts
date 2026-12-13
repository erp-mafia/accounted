/**
 * The accounts behind each post of the årsredovisning's resultaträkning and
 * balansräkning, for the flow's "Konton bakom posten" drawer. Read-only: it
 * takes the report as buildArsredovisningReport built it and the trial
 * balances it was mapped from, and changes neither.
 *
 * The document itself carries posts, never accounts (statement-rows.ts), so
 * the accounts are worked out beside it, read the way the mapper reads them:
 *   - a resultaträkning post holds the accounts in its BAS ranges, from the
 *     pre-closing trial balance (K2_RR_MAPPINGS);
 *   - a balansräkning post holds the accounts its BAS range presents there
 *     (k2BrPostForAccount), from the full trial balance;
 *   - a tax or VAT account whose balance has the deviating sign is listed
 *     where the mapper presents it (selectReclassifiedAccounts picks the
 *     accounts; the mapper itself says which post takes them);
 *   - a year never closed in the books shows the income statement's result
 *     as its Årets resultat (the mapper's currentYearDerived), and what the
 *     result account held under Balanserat resultat;
 *   - a comparison year whose books moved its result on at the closing day is
 *     read before that move, as the report reads it
 *     (result-before-disposition.ts), and its two posts say so;
 *   - a K3 year lists an account under one of K3's own posts in a year the
 *     K3 balance sheet shows that post, and under förändring av
 *     ersättningsfonder in the resultaträkning (toK3Presentation).
 * A post's accounts add up to its exact amount, which the report prints in
 * whole kronor: the difference is a rounding line. Nothing is adjusted to
 * fit: a post whose lines do not tie within that rounding says so.
 *
 * Every list is first checked against the report: the trial balances must
 * map to the report's own amounts and the printed rows must be the report's
 * rows, label and amount. A list that is not is left out (null), never shown
 * against the wrong rows. When the comparison year's accounts cannot be read
 * as the report read them, they are left out of every list and this year's
 * are checked and shown on their own.
 */

import { isEntityType, supportsMemberCapital } from '@/lib/company/entity-type'
import { roundOre, sumOre } from '@/lib/money'
import { SIGN_RECLASSIFICATION_RULES, isInRanges, selectReclassifiedAccounts, type SignReclassificationRule } from '@/lib/reports/sign-reclassification'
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
import {
  K2_BR_MAPPINGS,
  K2_BR_MAPPINGS_EKONOMISK_FORENING,
  K2_RR_MAPPINGS,
  k2BrPostForAccount,
  mapTrialBalancesToK2,
  type K2LegalForm,
  type K2MappingResult,
  type TrialBalancePair,
  type TrialBalanceRowLike,
} from '@/lib/bokslut/ixbrl/k2-mapper'
import { K3_CONCEPT_RENAMES, k3ConceptAmounts } from '@/lib/bokslut/ixbrl/k3-adapters'
import type { ConceptAmounts } from '@/lib/bokslut/ixbrl/types'
import {
  CURRENT_TAX_RECEIVABLE_CONCEPT,
  K3_RR_SPLITS,
  K3_SPLITS,
  k3BrPostForAccount,
  k3RrPostForAccount,
  toK3Presentation,
} from '../k3-presentation'
import type { ArsredovisningData, StatementRow } from '../types'

/** One account behind a post. */
export interface RowAccountLine {
  account_number: string
  account_name: string
  /**
   * The account's part of the post, signed as the row prints it and exact to
   * the öre. Null in a year the account is not part of the post.
   */
  current: number | null
  previous: number | null
  /** Listed here for the sign of its balance (sign-reclassification.ts), not for its BAS range. */
  reclassified: boolean
}

/** What one printed post adds up from. */
export interface RowAccounts {
  /** The printed row, to tell that it is the row the person opened. */
  label: string
  current: number
  previous: number | null
  accounts: RowAccountLine[]
  /**
   * Årets resultat in a year never closed in the books: the income
   * statement's result, which no account holds yet. Null when both years are
   * read as booked.
   */
  income_statement_result: { current: number | null; previous: number | null } | null
  /**
   * The printed whole kronor less the lines above: the report rounds each
   * post to whole kronor. Previous is null without a comparison column or
   * when its accounts could not be read.
   */
  rounding: { current: number; previous: number | null }
  /** The lines tie to the printed amount within that rounding (under 2 kr a year). */
  ties: boolean
  /**
   * The comparison year's lines are the accounts before the books moved the
   * year's result on to balanserat resultat, so the ledger closes on other
   * amounts (RowAccountsInput.previousResultMovedBack).
   */
  previous_before_disposition?: true
}

/** One entry per printed row, in the report's order: null for a heading or a sum. */
export type RowAccountsList = Array<RowAccounts | null>

export interface AnnualReportRowAccounts {
  /** Null when the accounts could not be tied to the rows the report prints. */
  income_statement: RowAccountsList | null
  assets: RowAccountsList | null
  equity_liabilities: RowAccountsList | null
  /**
   * The comparison year's accounts were read as the report read them. False
   * leaves every line's previous amount empty.
   */
  previous_available: boolean
}

export interface RowAccountsInput {
  /** The report: its printed rows, the company's form and the year's framework. */
  data: Pick<ArsredovisningData, 'company' | 'resultatrakning' | 'balansrakning' | 'accounting_framework'>
  /** The mapping the report was built from (AnnualReportStatements.mapping). */
  mapping: K2MappingResult
  /**
   * The two years' trial balances, read as the report reads them. Previous
   * is null when the comparison year could not be read.
   */
  trialBalances: { current: TrialBalancePair; previous: TrialBalancePair | null }
  /** The comparison year's trial balances are the ones before its result was moved on (result-before-disposition.ts). */
  previousResultMovedBack?: boolean
}

type Field = 'current' | 'previous'
type Orientation = 'debit' | 'credit'
type PrintedRow = ReturnType<typeof printedRows>[number]
type PostRow = Extract<PrintedRow, { kind: 'post' }>

/** An account placed in a post, with its balance in that post's orientation. */
interface Placed {
  row: TrialBalanceRowLike
  amount: number
  reclassified: boolean
}
type Posts = Map<string, Placed[]>

/** The balance sheet result posts the unclosed-year reading moves between (iXBRL concept names). */
const RESULT_POST = 'AretsResultatEgetKapital'
const RETAINED_POST = 'BalanseratResultat'

/** A rounding the report can carry on a post: under a krona each for the post and one K3 carve-out, and a krona of smoothing. */
const TIE_LIMIT = 2

/** Every balance sheet post's orientation, as the mapper's tables give it (both equity layouts). */
const BR_ORIENTATION = new Map<string, Orientation>(
  [...K2_BR_MAPPINGS, ...K2_BR_MAPPINGS_EKONOMISK_FORENING].map((mapping) => [mapping.concept, mapping.balance]),
)

function oriented(row: TrialBalanceRowLike, orientation: Orientation): number {
  const net = roundOre(row.closing_debit - row.closing_credit)
  return (orientation === 'debit' ? net : -net) || 0
}

function place(posts: Posts, concept: string, row: TrialBalanceRowLike, orientation: Orientation, reclassified = false): void {
  const amount = oriented(row, orientation)
  if (amount === 0) return
  const entry: Placed = { row, amount, reclassified }
  const list = posts.get(concept)
  if (list) list.push(entry)
  else posts.set(concept, [entry])
}

// ---- what the mapper keeps to itself, asked of the mapper ------------------

/** A balance too large for whole-krona rounding to hide, for the questions below. */
const PROBE = 1_000_000

/** The trial balance of one account and one balance, as both of a year's variants. */
function probePair(account: string, debit: number, credit: number): TrialBalancePair {
  const row: TrialBalanceRowLike = { account_number: account, account_name: '', closing_debit: debit, closing_credit: credit }
  return { full: [row], preClosing: [row] }
}

function postHolding(amounts: ConceptAmounts, amount: number): string | null {
  return Object.entries(amounts).find(([, value]) => value.current === amount)?.[0] ?? null
}

const reclassificationTargets = new Map<string, string | null>()

/**
 * The post the mapper presents a deviating balance of a sign
 * reclassification rule in (a credit skattekonto as Skatteskulder, a debit
 * tax or VAT liability as Övriga fordringar), asked of the mapper itself:
 * one account at the start of the rule's range, with a deviating balance,
 * mapped on its own. The post holding the balance afterwards is the rule's.
 */
function reclassificationTarget(rule: SignReclassificationRule, legalForm: K2LegalForm): string | null {
  const key = `${rule.id}:${legalForm}`
  const known = reclassificationTargets.get(key)
  if (known !== undefined) return known
  const account = rule.ranges[0]?.start
  let target: string | null = null
  if (account) {
    const deviating = rule.balance === 'debit' ? probePair(account, 0, PROBE) : probePair(account, PROBE, 0)
    target = postHolding(mapTrialBalancesToK2(deviating, null, { legalForm }).br, PROBE)
  }
  reclassificationTargets.set(key, target)
  return target
}

const currentTaxSources = new Map<string, string | null>()

/**
 * Whether toK3Presentation counts an account's debit balance as aktuell
 * skattefordran, and the K2 post it takes the balance from; null when it
 * does not. Asked of toK3Presentation the same way, for the same reason.
 */
function currentTaxSource(account: string, legalForm: K2LegalForm): string | null {
  const key = `${account}:${legalForm}`
  const known = currentTaxSources.get(key)
  if (known !== undefined) return known
  const pair = probePair(account, PROBE, 0)
  const k2 = mapTrialBalancesToK2(pair, null, { legalForm })
  const k3 = toK3Presentation(k2, pair, null)
  const source = k3.br[CURRENT_TAX_RECEIVABLE_CONCEPT]?.current === PROBE ? postHolding(k2.br, PROBE) : null
  currentTaxSources.set(key, source)
  return source
}

// ---- one year's accounts, post by post ---------------------------------------

/**
 * Where each account of one year is presented. `derivedResult` is the
 * year's result when the mapper read it from the income statement (the
 * year was never closed in the books), null when it read it as booked.
 */
function yearPosts(pair: TrialBalancePair, legalForm: K2LegalForm, derivedResult: number | null): Posts {
  const posts: Posts = new Map()
  for (const row of pair.preClosing) {
    for (const mapping of K2_RR_MAPPINGS) {
      if (isInRanges(row.account_number, mapping.ranges)) place(posts, mapping.concept, row, mapping.balance)
    }
  }
  const balances = new Map(pair.full.map((row) => [row.account_number, roundOre(row.closing_debit - row.closing_credit)]))
  const presentedIn = new Map<string, string>()
  for (const rule of SIGN_RECLASSIFICATION_RULES) {
    const target = reclassificationTarget(rule, legalForm)
    if (!target) continue
    for (const account of selectReclassifiedAccounts(rule, balances)) presentedIn.set(account, target)
  }
  for (const row of pair.full) {
    const target = presentedIn.get(row.account_number)
    const post = target ?? k2BrPostForAccount(row.account_number, legalForm)
    const orientation = post ? BR_ORIENTATION.get(post) : undefined
    if (post && orientation) place(posts, post, row, orientation, Boolean(target))
  }
  if (derivedResult === null) return posts
  // The mapper's unclosed-year reading: Årets resultat is the income
  // statement's result, and a balance the result account carried in is
  // presented with Balanserat resultat.
  const carried = posts.get(RESULT_POST) ?? []
  posts.delete(RESULT_POST)
  const retained = BR_ORIENTATION.get(RETAINED_POST)
  if (retained) for (const entry of carried) place(posts, RETAINED_POST, entry.row, retained)
  return posts
}

/** The year's balance sheet posts with every account K3 carves out moved to K3's own post. */
function k3YearPosts(posts: Posts, presented: K2MappingResult, field: Field, legalForm: K2LegalForm): Posts {
  const next: Posts = new Map([...posts].map(([concept, list]) => [concept, [...list]]))
  const move = (from: string, to: string, orientation: Orientation, belongs: (entry: Placed) => boolean) => {
    const list = next.get(from) ?? []
    const moving = list.filter(belongs)
    if (moving.length === 0) return
    next.set(from, list.filter((entry) => !belongs(entry)))
    for (const entry of moving) place(next, to, entry.row, orientation, entry.reclassified)
  }
  for (const split of K3_SPLITS) {
    // A split moved this year's balance only when the K3 post shows one.
    if (!presented.br[split.concept]?.[field]) continue
    move(split.from, split.concept, split.orientation, (entry) => k3BrPostForAccount(entry.row.account_number, legalForm) === split.concept)
  }
  if (presented.br[CURRENT_TAX_RECEIVABLE_CONCEPT]?.[field]) {
    const sources = new Set<string>()
    for (const list of next.values()) {
      for (const entry of list) {
        const source = currentTaxSource(entry.row.account_number, legalForm)
        if (source) sources.add(source)
      }
    }
    for (const source of sources) {
      move(source, CURRENT_TAX_RECEIVABLE_CONCEPT, 'debit', (entry) => currentTaxSource(entry.row.account_number, legalForm) === source)
    }
  }
  return next
}

/** The year's income statement posts with the accounts K3 carves out (K3_RR_SPLITS, always) moved to K3's own post. */
function k3IncomePosts(posts: Posts): Posts {
  const next: Posts = new Map([...posts].map(([concept, list]) => [concept, [...list]]))
  for (const split of K3_RR_SPLITS) {
    const list = next.get(split.from) ?? []
    const belongs = (entry: Placed) => k3RrPostForAccount(entry.row.account_number) === split.concept
    const moving = list.filter(belongs)
    if (moving.length === 0) continue
    next.set(split.from, list.filter((entry) => !belongs(entry)))
    for (const entry of moving) place(next, split.concept, entry.row, split.orientation, entry.reclassified)
  }
  return next
}

/** The posts under the concept names a list prints (K3 renames a few K2 posts). */
function renamed(posts: Posts, renames: Readonly<Record<string, string>>): Posts {
  const next: Posts = new Map()
  for (const [concept, list] of posts) {
    const target = renames[concept] ?? concept
    next.set(target, [...(next.get(target) ?? []), ...list])
  }
  return next
}

// ---- checks against the report -----------------------------------------------

/** The two mappings give every concept the same amount in the year. */
function sameAmounts(a: ConceptAmounts, b: ConceptAmounts, field: Field): boolean {
  const concepts = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const concept of concepts) {
    if ((a[concept]?.[field] ?? 0) !== (b[concept]?.[field] ?? 0)) return false
  }
  return true
}

function sameMapping(a: K2MappingResult, b: K2MappingResult, field: Field): boolean {
  return sameAmounts(a.rr, b.rr, field) && sameAmounts(a.br, b.br, field)
}

/** The rows a list prints are the report's rows: same labels, same amounts, same order. */
function matchesReport(printed: readonly PrintedRow[], rows: readonly StatementRow[], hasPrevious: boolean): boolean {
  if (printed.length !== rows.length) return false
  return printed.every((row, index) => {
    const shown = rows[index]
    if (row.label !== shown.label) return false
    if (row.kind === 'heading') return shown.is_heading === true
    const sign = row.displayMinus ? -1 : 1
    const previous = hasPrevious ? sign * (row.amount.previous ?? 0) : null
    return shown.current === sign * row.amount.current && shown.previous === previous
  })
}

function kindOf(row: StatementRow): PrintedRow['kind'] {
  return row.is_heading ? 'heading' : row.is_total ? 'sum' : 'post'
}

/** A printed post or sum with an amount this year. */
function carriesThisYear(row: PrintedRow): boolean {
  return row.kind !== 'heading' && row.amount.current !== 0
}

/**
 * Each of the report's rows with the printed post it is (null for a heading,
 * a sum, or a post printed for the comparison year alone), checked on this
 * year's amounts only; null when the list is not the report's. Without the
 * comparison year's trial balance a K3 balance sheet cannot present that
 * year as the report did, so a row the report prints for that year's amount
 * alone may be missing on either side. Every row with an amount this year
 * must still be the report's, label, kind and amount, in the same order.
 */
function alignThisYear(printed: readonly PrintedRow[], rows: readonly StatementRow[]): Array<PostRow | null> | null {
  const aligned: Array<PostRow | null> = []
  let next = 0
  for (const shown of rows) {
    const kind = kindOf(shown)
    let at = next
    while (at < printed.length && !carriesThisYear(printed[at]) && (printed[at].label !== shown.label || printed[at].kind !== kind)) at++
    const row = printed[at]
    if (row && row.label === shown.label && row.kind === kind) {
      if (row.kind !== 'heading' && shown.current !== (row.displayMinus ? -1 : 1) * row.amount.current) return null
      aligned.push(row.kind === 'post' ? row : null)
      next = at + 1
      continue
    }
    if (kind !== 'heading' && (shown.current ?? 0) !== 0) return null
    aligned.push(null)
  }
  return printed.slice(next).some(carriesThisYear) ? null : aligned
}

/** A post the report prints for the comparison year alone: nothing this year. */
function noAccountsThisYear(shown: StatementRow): RowAccounts {
  return {
    label: shown.label,
    current: shown.current ?? 0,
    previous: shown.previous,
    accounts: [],
    income_statement_result: null,
    rounding: { current: 0, previous: null },
    ties: true,
  }
}

// ---- the lists ---------------------------------------------------------------------

interface YearAccounts {
  posts: Posts
  /** The year's result as the income statement gives it, when its Årets resultat is read from there. */
  result: number | null
  /** Read before the books moved the result on (RowAccountsInput.previousResultMovedBack). */
  resultMovedBack?: boolean
}

function rowAccounts(
  printed: PostRow,
  shown: StatementRow,
  current: YearAccounts,
  previous: YearAccounts | null,
): RowAccounts {
  const sign = printed.displayMinus ? -1 : 1
  const signed = (amount: number) => roundOre(sign * amount) || 0
  const lines = new Map<string, RowAccountLine>()
  const add = (field: Field, entries: readonly Placed[]) => {
    for (const entry of entries) {
      const account = entry.row.account_number
      const line = lines.get(account) ?? {
        account_number: account,
        account_name: entry.row.account_name,
        current: null,
        previous: null,
        reclassified: false,
      }
      line[field] = roundOre((line[field] ?? 0) + signed(entry.amount)) || 0
      line.reclassified = line.reclassified || entry.reclassified
      lines.set(account, line)
    }
  }
  add('current', current.posts.get(printed.concept) ?? [])
  if (previous) add('previous', previous.posts.get(printed.concept) ?? [])
  const accounts = [...lines.values()].sort((a, b) => a.account_number.localeCompare(b.account_number))

  const isResult = printed.concept === RESULT_POST
  const resultCurrent = isResult && current.result !== null ? signed(current.result) : null
  const resultPrevious = isResult && previous?.result != null ? signed(previous.result) : null
  const sumOf = (field: Field, result: number | null) =>
    sumOre([...accounts.map((line) => line[field] ?? 0), result ?? 0])

  const currentAmount = shown.current ?? 0
  const roundingCurrent = roundOre(currentAmount - sumOf('current', resultCurrent)) || 0
  const roundingPrevious =
    previous && shown.previous !== null ? roundOre(shown.previous - sumOf('previous', resultPrevious)) || 0 : null
  return {
    label: shown.label,
    current: currentAmount,
    previous: shown.previous,
    accounts,
    income_statement_result:
      resultCurrent !== null || resultPrevious !== null ? { current: resultCurrent, previous: resultPrevious } : null,
    rounding: { current: roundingCurrent, previous: roundingPrevious },
    ties: Math.abs(roundingCurrent) < TIE_LIMIT && (roundingPrevious === null || Math.abs(roundingPrevious) < TIE_LIMIT),
    ...(previous?.resultMovedBack && (isResult || printed.concept === RETAINED_POST) ? { previous_before_disposition: true as const } : {}),
  }
}

function listAccounts(
  printed: readonly PrintedRow[],
  rows: readonly StatementRow[],
  hasPrevious: boolean,
  current: YearAccounts,
  previous: YearAccounts | null,
): RowAccountsList | null {
  if (previous) {
    if (!matchesReport(printed, rows, hasPrevious)) return null
    return printed.map((row, index) => (row.kind === 'post' ? rowAccounts(row, rows[index], current, previous) : null))
  }
  const aligned = alignThisYear(printed, rows)
  if (!aligned) return null
  return rows.map((shown, index) => {
    if (shown.is_heading || shown.is_total) return null
    const post = aligned[index]
    return post ? rowAccounts(post, shown, current, null) : noAccountsThisYear(shown)
  })
}

function isK3Presentation(mapping: K2MappingResult): boolean {
  return (mapping as { presentation?: unknown }).presentation === 'k3'
}

/**
 * The accounts behind every post the report prints, aligned with its rows
 * (see the module comment).
 */
export function annualReportRowAccounts(input: RowAccountsInput): AnnualReportRowAccounts {
  const { data, mapping, trialBalances } = input
  const legalForm = mapping.legalForm
  const hasPrevious = mapping.totals.tillgangar.previous !== null
  const none: AnnualReportRowAccounts = { income_statement: null, assets: null, equity_liabilities: null, previous_available: false }

  // The trial balances must be the report's: mapped again, they give its amounts.
  const remapped = mapTrialBalancesToK2(trialBalances.current, trialBalances.previous, {
    legalForm,
    currentYearOpen: Boolean(mapping.currentYearDerived),
  })
  if (!sameMapping(remapped, mapping, 'current')) return none
  const previousPair = hasPrevious && trialBalances.previous && sameMapping(remapped, mapping, 'previous') ? trialBalances.previous : null

  const current: YearAccounts = {
    posts: yearPosts(trialBalances.current, legalForm, mapping.currentYearDerived?.result ?? null),
    result: mapping.currentYearDerived?.result ?? null,
  }
  // A comparison year is read from its income statement whenever it was never
  // closed; the mapper says so when the year is mapped as one still open.
  const previousResult = previousPair
    ? (mapTrialBalancesToK2(previousPair, null, { legalForm, currentYearOpen: true }).currentYearDerived?.result ?? null)
    : null
  const previous: YearAccounts | null = previousPair
    ? { posts: yearPosts(previousPair, legalForm, previousResult), result: previousResult, resultMovedBack: input.previousResultMovedBack }
    : null

  // The statements as the report prints them: K3's own posts and sums for a
  // K3 year (toK3Presentation), as buildArsredovisningReport presents them.
  const k3 = data.accounting_framework === 'k3'
  const balanceSheet: K2MappingResult = k3 ? toK3Presentation(mapping, trialBalances.current, trialBalances.previous) : mapping

  // Resultaträkning: the list buildRrRows prints for the report's statements.
  const rrK3 = k3 || isK3Presentation(mapping)
  const rrPrinted = printedRows(
    rrK3 ? K3_RESULTATRAKNING : K2_RESULTATRAKNING,
    rrK3 ? k3ConceptAmounts(balanceSheet.rr, balanceSheet.br).rr : balanceSheet.rr,
    balanceSheet.totals,
  )
  const rrYears = (year: YearAccounts): YearAccounts =>
    rrK3 ? { ...year, posts: renamed(k3IncomePosts(year.posts), K3_CONCEPT_RENAMES.rr) } : year

  // Balansräkning: the lists buildBrRows prints, K3's own posts for a K3 year.
  const brAmounts = k3 ? k3ConceptAmounts(balanceSheet.rr, balanceSheet.br).br : balanceSheet.br
  const equityNodes: readonly StatementNode[] = k3 ? K3_BALANSRAKNING_EGET_KAPITAL_SKULDER : K2_BALANSRAKNING_EGET_KAPITAL_SKULDER
  // Member capital in place of share capital, for the form the mapper was given it for (k2LegalFormOf).
  const entityType = data.company.entity_type
  const memberCapital = isEntityType(entityType) && supportsMemberCapital(entityType)
  const assetsPrinted = printedRows(k3 ? K3_BALANSRAKNING_TILLGANGAR : K2_BALANSRAKNING_TILLGANGAR, brAmounts, balanceSheet.totals)
  const equityPrinted = printedRows(
    memberCapital ? foreningEquityAndLiabilities(equityNodes) : equityNodes,
    brAmounts,
    balanceSheet.totals,
  )
  const brYears = (year: YearAccounts, field: Field): YearAccounts =>
    k3 ? { ...year, posts: renamed(k3YearPosts(year.posts, balanceSheet, field, legalForm), K3_CONCEPT_RENAMES.br) } : year

  const brCurrent = brYears(current, 'current')
  const lists = (withPrevious: YearAccounts | null): Omit<AnnualReportRowAccounts, 'previous_available'> => ({
    income_statement: listAccounts(rrPrinted, data.resultatrakning, hasPrevious, rrYears(current), withPrevious ? rrYears(withPrevious) : null),
    assets: listAccounts(assetsPrinted, data.balansrakning.assets, hasPrevious, brCurrent, withPrevious ? brYears(withPrevious, 'previous') : null),
    equity_liabilities: listAccounts(
      equityPrinted,
      data.balansrakning.equity_liabilities,
      hasPrevious,
      brCurrent,
      withPrevious ? brYears(withPrevious, 'previous') : null,
    ),
  })
  // This year's accounts stand on their own. The comparison year's are shown
  // only where every list still prints the report's amounts with them (a K3
  // balance sheet presents that year from its own trial balance); otherwise
  // they are left out of every list, never shown against the wrong rows.
  const currentOnly = lists(null)
  if (previous) {
    const both = lists(previous)
    const holds = (['income_statement', 'assets', 'equity_liabilities'] as const).every(
      (key) => both[key] !== null || currentOnly[key] === null,
    )
    if (holds) return { ...both, previous_available: true }
  }
  return { ...currentOnly, previous_available: false }
}
