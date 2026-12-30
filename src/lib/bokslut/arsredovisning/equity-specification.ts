/**
 * The specification of changes in equity (ÅRL 6 kap. 2 § andra stycket,
 * K3 punkt 6.3 a-e): ONE builder, from the real 20xx ledger movements.
 *
 * Replaces two derivations that guessed the year's movements from closing
 * balances (buildK3EquityChangesStatement: bundet growth was "nyemission",
 * any other shortfall "utdelning"; the K2 iXBRL input: every fall in
 * balanserat resultat beyond last year's result was "utdelning"). Each
 * verifikat that touches an equity account is classified by the accounts it
 * moves and by its counter-accounts, so an aktieägartillskott, an omföring
 * or a correction booked against balanserat resultat is shown as what it is.
 *
 * The result is keyed by concept (the BR post: 'Aktiekapital',
 * 'BalanseratResultat', ...) and by movement kind (EquityMovementKind), never
 * by label or account, so other documents can map it:
 *   - the K2 and K3 iXBRL equity tables, per post and kind
 *     (lib/bokslut/ixbrl/k3-adapters.ts, document/equity-table.ts map
 *     concept x kind to the taxonomy), and the K2 document's collapsed table
 *     for the inputs that cannot print that one (k2EquityTableInput below);
 *   - ekonomisk förening insatser (P4: insatser_inbetalda/_aterbetalda on the
 *     Medlemsinsatser/Forlagsinsatser posts of the förening post table).
 *
 * Every amount is in öre, credit-positive (an increase of equity is > 0).
 * The closing of every post is the balance sheet's own figure for that post:
 * equitySpecificationIssues fails loudly when the two drift apart.
 *
 * What the ledger cannot tell: there is no tag in the books for an error
 * correction or a retroactive change of accounting principle booked against
 * equity (K3 6.3 b), and no tag for most other direct-to-equity items. Such a
 * verifikat lands in 'ovrigt' with a warning naming it; the user classifies it
 * (overrides, keyed by journal entry id), and nothing is guessed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntriesWithAccountLines, fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { MIN_SHARE_CAPITAL } from '@/lib/bolaget/types'
import { equalOre, isZeroOre, roundOre, sumOre } from '@/lib/money'
import {
  K2_BR_LAYOUT,
  K2_BR_MAPPINGS,
  K2_BR_MAPPINGS_EKONOMISK_FORENING,
  type K2LegalForm,
  type K2MappingResult,
} from '@/lib/bokslut/ixbrl/k2-mapper'
import { hasOre, roundingDifferenceTaker, roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { DEFERRED_TAX_ASSET_ACCOUNT, DEFERRED_TAX_LIABILITY_ACCOUNT } from '@/lib/bokslut/tax-provision/deferred-tax'
import type { TrialBalanceRow } from '@/types'
import type { EgetKapitalForandring } from '@/lib/bokslut/ixbrl/types'
import { formatCurrency } from '@/lib/utils'
import {
  PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE,
  PREVIOUS_YEAR_EQUITY_UNSTATED_CODE,
  PREVIOUS_YEAR_EQUITY_UNTIED_CODE,
  statedEquityRowsSum,
  statedEquityRowsTie,
  type PreviousYearEquityMovements,
  type StatedEquityPost,
  type StatedEquityTarget,
} from './balance-file-equity'

// ─── Kinds ─────────────────────────────────────────────────────────────────

export {
  type EquityMovementKind,
} from './equity-kinds'
import {
  EQUITY_MOVEMENT_KINDS,
  K3_ONLY_KINDS,
  K3_OPENING_ADJUSTMENT_ROWS,
  adjustedOpeningBalance,
  equityBalanceLabel,
  equityMovementLabel,
  equityOpeningAdjustmentKinds,
  k3MatrixRefuses,
  type EquityMovementKind,
  type EquityRowLabels,
} from './equity-kinds'

// ─── Posts ─────────────────────────────────────────────────────────────────

export interface AccountRange {
  start: string
  end: string
}

/**
 * One equity post of the balance sheet. `concept` is the BR concept the post
 * is mapped to (the key the closing ties to); `ranges` are its BAS accounts.
 */
export interface EquityPostDefinition {
  concept: string
  label: string
  bound: boolean
  ranges: readonly AccountRange[]
}

/** Labels of the equity posts, as the balance sheet prints them. */
export const EQUITY_POST_LABELS: Record<string, string> = {
  Aktiekapital: 'Aktiekapital',
  EjRegistreratAktiekapital: 'Ej registrerat aktiekapital',
  Medlemsinsatser: 'Medlemsinsatser',
  Forlagsinsatser: 'Förlagsinsatser',
  OverkursfondBunden: 'Bunden överkursfond',
  Uppskrivningsfond: 'Uppskrivningsfond',
  Reservfond: 'Reservfond',
  FondUtvecklingsutgifter: 'Fond för utvecklingsutgifter',
  Overkursfond: 'Fri överkursfond',
  FondVerkligtVarde: 'Fond för verkligt värde',
  BalanseratResultat: 'Balanserat resultat',
  AretsResultatEgetKapital: 'Årets resultat',
}

const RESULT_CONCEPT = 'AretsResultatEgetKapital'
const RETAINED_CONCEPT = 'BalanseratResultat'

/** The K2 balance sheet's equity sections (bundet and fritt), from the one layout the mapper sums. */
function k2EquitySections(): { bound: readonly string[]; free: readonly string[] } {
  const heading = K2_BR_LAYOUT.equityLiabilities.find(
    (entry): entry is Extract<(typeof K2_BR_LAYOUT.equityLiabilities)[number], { sections: unknown }> =>
      'sections' in entry && entry.key === 'egetKapital',
  )
  const bound = heading?.sections.find((s) => s.key === 'bundetEgetKapital')?.concepts ?? []
  const free = heading?.sections.find((s) => s.key === 'frittEgetKapital')?.concepts ?? []
  return { bound, free }
}

/** The mapper's BR table per equity layout (k2-mapper.ts brMappingsFor). */
const K2_BR_MAPPINGS_BY_FORM: Record<K2LegalForm, typeof K2_BR_MAPPINGS> = {
  aktiebolag: K2_BR_MAPPINGS,
  ekonomisk_forening: K2_BR_MAPPINGS_EKONOMISK_FORENING,
}

/**
 * The equity posts of the K2 balance sheet for a legal form: the same
 * concepts and BAS ranges mapTrialBalancesToK2 reads, so each post's closing
 * is the balance sheet's figure by construction. The K3 presentation layer
 * passes its own list (own posts for 2089 and 2096).
 */
export function k2EquityPosts(legalForm: K2LegalForm): EquityPostDefinition[] {
  const { bound, free } = k2EquitySections()
  const mappings = K2_BR_MAPPINGS_BY_FORM[legalForm]
  const posts: EquityPostDefinition[] = []
  for (const concept of [...bound, ...free]) {
    const mapping = mappings.find((m) => m.concept === concept)
    if (!mapping) continue
    posts.push({
      concept,
      label: EQUITY_POST_LABELS[concept] ?? concept,
      bound: bound.includes(concept),
      ranges: mapping.ranges.map((range) => ({ start: range.start, end: range.end })),
    })
  }
  return posts
}

function inRanges(account: string, ranges: readonly AccountRange[]): boolean {
  return ranges.some((range) => account >= range.start && account <= range.end)
}

/** Every four-digit account the posts cover (the RPC filters by exact numbers). */
export function equityAccountNumbers(posts: readonly EquityPostDefinition[]): string[] {
  const accounts: string[] = []
  for (const post of posts) {
    for (const range of post.ranges) {
      for (let n = Number(range.start); n <= Number(range.end); n++) accounts.push(String(n))
    }
  }
  return [...new Set(accounts)].sort()
}

// ─── Inputs ────────────────────────────────────────────────────────────────

/** A verifikat that touches equity, with every one of its lines. */
export interface EquityEntry {
  id: string
  voucher: string | null
  entry_date: string
  description: string | null
  source_type: string | null
  reverses_id: string | null
  lines: Array<{ account_number: string; debit: number; credit: number }>
  /**
   * The kind the books record for the verifikat (the K3 transition,
   * K3_TRANSITION_KIND): it is read as that kind, and no user choice
   * replaces it.
   */
  recorded_kind?: EquityMovementKind
}

export interface EquityYearInput {
  fiscal_period_id: string
  name: string
  period_start: string
  period_end: string
  /** The year's FULL trial balance (closing entry included): IB and UB per account. */
  tbRows: ReadonlyArray<Pick<TrialBalanceRow, 'account_number' | 'opening_debit' | 'opening_credit' | 'closing_debit' | 'closing_credit'>>
  /** The year's verifikat that touch equity, the ingående balans verifikat excluded. */
  entries: readonly EquityEntry[]
  /** The company's first räkenskapsår: it opens on the share capital it was formed with (formationCapital). */
  firstYear?: boolean
  /**
   * The balance sheet's closing per concept for this year (the mapping). When
   * the mapper presents something the books do not hold (a comparison year
   * never closed here: its result derived from the income statement), the
   * difference is shown as the year's result and an omföring, marked derived.
   */
  balanceSheetClosing?: Readonly<Record<string, number>>
  /**
   * The year came in as an SIE balance file (balance-file-year.ts): no
   * verifikat in these books, the results as the file states them. Read on
   * a K3 year only (rowLabels 'k3').
   */
  balanceFile?: BalanceFileYearInput
}

/** A year read from an SIE balance file: the results its #RES states (balance-file-year.ts). */
export interface BalanceFileYearInput {
  /** The year's result (#RES 0), credit-positive. */
  result: number
  /** The year before's result (#RES -1), credit-positive; null when the file has none. */
  previousResult: number | null
}

/** The user's classification of a verifikat the ledger cannot classify, by journal entry id. */
export type EquityMovementOverrides = Readonly<Record<string, EquityMovementKind>>

// ─── Output ────────────────────────────────────────────────────────────────

export interface EquityPostYear {
  concept: string
  label: string
  bound: boolean
  opening: number
  /** Non-zero movements only, credit-positive. */
  movements: Partial<Record<EquityMovementKind, number>>
  closing: number
}

export interface UnclassifiedEquityEntry {
  journal_entry_id: string
  voucher: string | null
  entry_date: string
  description: string | null
  /** The verifikat's net effect on equity, credit-positive. */
  amount: number
  concepts: string[]
}

export interface EquitySpecificationYear {
  fiscal_period_id: string
  name: string
  period_start: string
  period_end: string
  posts: EquityPostYear[]
  totals: {
    opening: number
    movements: Partial<Record<EquityMovementKind, number>>
    closing: number
  }
  /** The year's result or an omföring was derived (the year was never closed in these books). */
  derived: boolean
  /** Verifikat in 'ovrigt': the user should classify them. */
  unclassified: UnclassifiedEquityEntry[]
  /** Verifikat the user classified (the overrides), so the choice can be seen
   *  and changed. Absent when there are none. */
  user_classified?: Array<UnclassifiedEquityEntry & { kind: EquityMovementKind }>
  /**
   * K3 only: the year's transfers the user may state as täckning av förlust
   * (isLossCoverTransfer), whether they did or not. Absent when there are none.
   */
  loss_cover_transfers?: LossCoverTransfer[]
  /**
   * An uppskrivning was set aside to the uppskrivningsfond by a verifikat
   * no storno of the year undoes, whatever row the user chose for it. The
   * movements show the net of it and of what was taken back beside it, which
   * can be nothing (ÅRL 5 kap. 11 §). Absent when none was, and in a K2
   * report (withoutRevaluationFacts).
   */
  revaluation_set_aside?: true
  /**
   * What verifikat no storno of the year undoes set aside to the
   * uppskrivningsfond and took from it (öre, taken negative), by row: the
   * table shows a row's net, the K2 note each amount (revaluationReserveYear).
   * Absent when none did, in a K3 year and in the report (withoutRevaluationFacts).
   */
  revaluation_reserve_moves?: Partial<Record<EquityMovementKind, { set_aside: number; taken: number }>>
  /**
   * K3, a year read from an SIE balance file: the posts whose change the
   * file does not show in full, or that have stated rows
   * (previous_year_equity_movements). Absent on any other year.
   */
  balance_file?: { posts: BalanceFileEquityPost[] }
}

/** A post of a year read from an SIE balance file, as the user states its movements. */
export interface BalanceFileEquityPost extends StatedEquityTarget {
  concept: string
  label: string
  /**
   * What the file does not show of the post's change for the year, in
   * whole kronor, rounded once from its exact figure (`unexplained_exact`,
   * to the öre, which the stated rows tie to: balance-file-equity.ts
   * statedEquityRowsTie): the Övriga förändringar the post prints unless
   * its rows tie, none for less than a krona.
   */
  unexplained: number
  /** The rows the user stated for the post: their sum, and whether they tie. Absent when none. */
  stated?: { sum: number; ties: boolean }
}

/** A transfer from LOSS_COVER_SOURCES to balanserat resultat. */
export interface LossCoverTransfer {
  journal_entry_id: string
  voucher: string | null
  entry_date: string
  description: string | null
  /** What reached balanserat resultat. */
  amount: number
  /** The posts it came from. */
  concepts: string[]
  /** What the ledger reads it as when the user states nothing. */
  default_kinds: EquityMovementKind[]
}

export interface EquitySpecification {
  /** Where the årsredovisning prints it (K3 3.10 allows both; default förvaltningsberättelsen). */
  placement: 'management_report' | 'separate_statement'
  current: EquitySpecificationYear
  /** The jämförelseår, when its trial balance and verifikat could be read. */
  previous: EquitySpecificationYear | null
  /** Kinds with a movement in either year, in presentation order. */
  kinds: EquityMovementKind[]
  /**
   * The regelverk whose taxonomy names the rows (equityMovementLabel,
   * equityBalanceLabel): 'k2' or 'k3'. On a K3 report it also means the
   * movements K3's eget kapital matrix gives a row of their own were read
   * as such (K3_ONLY_KINDS). Absent on a report built before those labels
   * existed: a locked version keeps the row labels it was signed with.
   */
  row_labels?: EquityRowLabels
  /**
   * K3: the user's comment on the changes, printed under the table
   * (EQUITY_REQUIREMENT_ID). Absent when there is none.
   */
  comment?: string
  warnings: string[]
  /** Where the books and the balance sheet disagree (empty when they tie). */
  integrity_issues: string[]
}

// ─── Classification ────────────────────────────────────────────────────────

type ConceptAmountsMap = Map<string, number>

function postOf(account: string, posts: readonly EquityPostDefinition[]): EquityPostDefinition | null {
  return posts.find((post) => inRanges(account, post.ranges)) ?? null
}

function accountClass(account: string): number {
  return Number(account[0])
}

/** BAS 2093 Erhållna aktieägartillskott: the account a tillskott is booked to. */
const SHAREHOLDER_CONTRIBUTION_ACCOUNTS: readonly AccountRange[] = [{ start: '2093', end: '2093' }]
/** BAS 2094 Egna aktier: a purchase of own shares is a value transfer to owners. */
const OWN_SHARES_ACCOUNTS: readonly AccountRange[] = [{ start: '2094', end: '2094' }]
/** BAS 2092 Mottagna/lämnade koncernbidrag (equity-booked, pre-K3 practice). */
const GROUP_CONTRIBUTION_ACCOUNTS: readonly AccountRange[] = [{ start: '2092', end: '2092' }]
/** BAS 2898 Outtagen vinstutdelning: the dividend liability. */
const DIVIDEND_LIABILITY_ACCOUNTS: readonly AccountRange[] = [{ start: '2898', end: '2898' }]
/** Where a paid dividend or a repaid contribution goes: bank, the dividend liability, the shareholder loan. */
const OWNER_SETTLEMENT_ACCOUNTS: readonly AccountRange[] = [
  { start: '1900', end: '1999' },
  { start: '2890', end: '2899' },
]
/** Anläggningstillgångar: the counter side of an uppskrivning. */
const FIXED_ASSET_ACCOUNTS: readonly AccountRange[] = [{ start: '1000', end: '1399' }]

const UNREGISTERED_CONCEPT = 'EjRegistreratAktiekapital'
const SHARE_ISSUE_CONCEPTS = new Set(['Aktiekapital', UNREGISTERED_CONCEPT, 'OverkursfondBunden', 'Overkursfond'])
const MEMBER_CAPITAL_CONCEPTS = new Set(['Medlemsinsatser', 'Forlagsinsatser'])

interface EntryAnalysis {
  /** Net credit per concept on the equity lines. */
  byConcept: ConceptAmountsMap
  /** Credits and debits per concept on the equity lines, before netting. */
  gross: Map<string, { credit: number; debit: number }>
  /** Net credit per equity account. */
  byAccount: Map<string, number>
  /** The non-equity lines. */
  counter: Array<{ account_number: string; net: number }>
  /** Net effect on equity (credit-positive). */
  equityNet: number
}

function analyse(entry: EquityEntry, posts: readonly EquityPostDefinition[]): EntryAnalysis | null {
  const byConcept: ConceptAmountsMap = new Map()
  const gross = new Map<string, { credit: number; debit: number }>()
  const byAccount = new Map<string, number>()
  const counter: Array<{ account_number: string; net: number }> = []
  for (const line of entry.lines) {
    const net = roundOre((Number(line.credit) || 0) - (Number(line.debit) || 0))
    const post = postOf(line.account_number, posts)
    if (post) {
      byConcept.set(post.concept, roundOre((byConcept.get(post.concept) ?? 0) + net))
      byAccount.set(line.account_number, roundOre((byAccount.get(line.account_number) ?? 0) + net))
      const sides = gross.get(post.concept) ?? { credit: 0, debit: 0 }
      gross.set(post.concept, {
        credit: roundOre(sides.credit + (Number(line.credit) || 0)),
        debit: roundOre(sides.debit + (Number(line.debit) || 0)),
      })
    } else {
      counter.push({ account_number: line.account_number, net })
    }
  }
  if (byConcept.size === 0) return null
  const equityNet = sumOre([...byConcept.values()])
  return { byConcept, gross, byAccount, counter, equityNet }
}

/** The kinds of a transfer between equity posts: what leaves one post reaches another. */
const INTERNAL_KINDS: ReadonlySet<EquityMovementKind> = new Set<EquityMovementKind>([
  'resultatdisposition',
  'omforing',
  'fondemission',
  'forandring_reservfond',
  'tackning_forlust',
  'aktivering_utvecklingsutgifter',
  'upplosning_fond_utvecklingsutgifter',
  'minskning_aktiekapital',
  'minskning_bunden_overkursfond',
  'upplosning_uppskrivningsfond',
])

/** The kind of a purely internal transfer between equity posts. */
function internalKind(byConcept: ConceptAmountsMap): EquityMovementKind {
  const moved = [...byConcept.entries()].filter(([, amount]) => !isZeroOre(amount))
  const result = byConcept.get(RESULT_CONCEPT) ?? 0
  // Last year's result leaves Årets resultat for the free posts: the
  // disposition the stämma decided (balanseras i ny räkning).
  if (!isZeroOre(result) && moved.every(([concept]) => concept === RESULT_CONCEPT || concept === RETAINED_CONCEPT || concept === 'Overkursfond')) {
    return 'resultatdisposition'
  }
  // Share capital credited from other equity: a fondemission.
  if ((byConcept.get('Aktiekapital') ?? 0) > 0 && moved.every(([concept, amount]) => concept === 'Aktiekapital' || amount < 0)) {
    return 'fondemission'
  }
  return 'omforing'
}

function accountsMatch(analysis: EntryAnalysis, ranges: readonly AccountRange[], sign: 1 | -1): boolean {
  return [...analysis.byAccount.entries()].some(([account, amount]) => inRanges(account, ranges) && Math.sign(amount) === sign && !isZeroOre(amount))
}

/** The kind of the part of a verifikat that moves equity against other accounts. */
function externalKind(analysis: EntryAnalysis): EquityMovementKind {
  const counterAccounts = analysis.counter.filter((line) => !isZeroOre(line.net)).map((line) => line.account_number)
  const counterOnlyIn = (ranges: readonly AccountRange[]) =>
    counterAccounts.length > 0 && counterAccounts.every((account) => inRanges(account, ranges))
  // The year's result: the result accounts (class 3-8, the 899x omföring
  // included) closed against Årets resultat.
  if (
    counterAccounts.length > 0
    && counterAccounts.every((account) => accountClass(account) >= 3 && accountClass(account) <= 8)
    && [...analysis.byConcept.keys()].every((concept) => concept === RESULT_CONCEPT)
  ) {
    return 'arets_resultat'
  }
  if (accountsMatch(analysis, GROUP_CONTRIBUTION_ACCOUNTS, 1) || accountsMatch(analysis, GROUP_CONTRIBUTION_ACCOUNTS, -1)) {
    return 'ovriga_direkt_mot_eget_kapital'
  }
  if (analysis.byConcept.has('FondVerkligtVarde')) return 'verkligt_varde'
  if (analysis.equityNet > 0) {
    if (accountsMatch(analysis, SHAREHOLDER_CONTRIBUTION_ACCOUNTS, 1)) return 'aktieagartillskott'
    if ([...analysis.byConcept.entries()].some(([concept, amount]) => MEMBER_CAPITAL_CONCEPTS.has(concept) && amount > 0)) {
      return 'insatser_inbetalda'
    }
    if ([...analysis.byConcept.entries()].some(([concept, amount]) => SHARE_ISSUE_CONCEPTS.has(concept) && amount > 0)) {
      return 'nyemission'
    }
    if ((analysis.byConcept.get('Uppskrivningsfond') ?? 0) > 0 && counterOnlyIn(FIXED_ASSET_ACCOUNTS)) return 'uppskrivning'
    return 'ovrigt'
  }
  // Equity decreases.
  if (counterAccounts.some((account) => inRanges(account, DIVIDEND_LIABILITY_ACCOUNTS))) return 'utdelning'
  if (accountsMatch(analysis, SHAREHOLDER_CONTRIBUTION_ACCOUNTS, -1) && counterOnlyIn(OWNER_SETTLEMENT_ACCOUNTS)) {
    return 'aterbetalt_tillskott'
  }
  if ([...analysis.byConcept.entries()].some(([concept, amount]) => MEMBER_CAPITAL_CONCEPTS.has(concept) && amount < 0)) {
    return 'insatser_aterbetalda'
  }
  if (accountsMatch(analysis, OWN_SHARES_ACCOUNTS, -1)) return 'andra_vardeoverforingar'
  if ((analysis.byConcept.get('Uppskrivningsfond') ?? 0) < 0 && counterOnlyIn(FIXED_ASSET_ACCOUNTS)) return 'uppskrivning'
  // Free equity paid out to the owner (bank, the dividend liability or the
  // shareholder loan): a dividend paid without passing 2898.
  const freeOnly = [...analysis.byConcept.entries()].every(
    ([concept, amount]) => isZeroOre(amount) || concept === RETAINED_CONCEPT || concept === RESULT_CONCEPT || concept === 'Overkursfond',
  )
  if (freeOnly && counterOnlyIn(OWNER_SETTLEMENT_ACCOUNTS)) return 'utdelning'
  return 'ovrigt'
}

type EntryPart = { concept: string; kind: EquityMovementKind; amount: number }

/** BAS 1370 and 2240, where deferred tax is booked (tax-provision/deferred-tax.ts). */
const DEFERRED_TAX_ACCOUNTS: readonly AccountRange[] = [
  { start: DEFERRED_TAX_ASSET_ACCOUNT, end: DEFERRED_TAX_ASSET_ACCOUNT },
  { start: DEFERRED_TAX_LIABILITY_ACCOUNT, end: DEFERRED_TAX_LIABILITY_ACCOUNT },
]

/**
 * K3 only: the deferred tax on an uppskrivning or a fair value change
 * booked against its fund is the Skatteeffekt row of K3's eget kapital
 * matrix, not part of the movement it is the tax on (K3 6.3 kommentar:
 * "skatteeffekten av en transaktion eller händelse som redovisas mot eget
 * kapital redovisas i eget kapital"; K3 29.22). Read only off a verifikat
 * that moves that one fund, against 1370 or 2240: the tax part, then the
 * rest as its own kind. Null for any other verifikat.
 */
function k3TaxEffectParts(analysis: EntryAnalysis): EntryPart[] | null {
  const moved = [...analysis.byConcept.entries()].filter(([, amount]) => !isZeroOre(amount))
  if (moved.length !== 1) return null
  const [concept] = moved[0]
  if (concept !== 'Uppskrivningsfond' && concept !== 'FondVerkligtVarde') return null
  const taxLines = analysis.counter.filter((line) => inRanges(line.account_number, DEFERRED_TAX_ACCOUNTS) && !isZeroOre(line.net))
  if (taxLines.length === 0) return null
  // A tax liability credited (or an asset debited) lowers equity by as much.
  const effect = roundOre(-sumOre(taxLines.map((line) => line.net)))
  const parts: EntryPart[] = [{ concept, kind: 'skatteeffekt', amount: effect }]
  const rest = roundOre(analysis.equityNet - effect)
  if (!isZeroOre(rest)) {
    const withoutTax: EntryAnalysis = {
      ...analysis,
      byConcept: new Map([[concept, rest]]),
      counter: analysis.counter.filter((line) => !taxLines.includes(line)),
      equityNet: rest,
    }
    parts.push({ concept, kind: externalKind(withoutTax), amount: rest })
  }
  return parts
}

/**
 * The omföringar K3's eget kapital matrix gives a row of their own (K3 6.3 e,
 * whose kommentar names the development fund), each with the free posts the
 * row has a figure for:
 *   - to fond för utvecklingsutgifter from fritt eget kapital: aktivering
 *     (ÅRL 4 kap. 2 § andra stycket);
 *   - from the fund back to balanserat resultat: upplösning (ÅRL 4 kap. 8 §);
 *   - between reservfond and fritt eget kapital, either way: förändring av
 *     reservfond (fri överkursfond only as the source of an increase);
 *   - from aktiekapital, bunden överkursfond or the uppskrivningsfond to
 *     balanserat resultat: the matrix's rows Minskning av aktiekapital
 *     ("Minskning av aktiekapital vid överföring till fritt eget kapital
 *     eller återbetalning till aktieägarna"), Minskning av bunden
 *     överkursfond and Upplösning av uppskrivningsfond ("Minskning av
 *     uppskrivningsfond vid upplösning"), each against "Ökning av
 *     balanserat resultat" and a total "Förändring inom (eller minskning
 *     av) eget kapital" (forandring-eget-kapital-k3-k3k-20211031-ab_rev20260831,
 *     sheet K3 ÅR rows 16, 18 and 25). None of the three rows has a cell for
 *     fri överkursfond or årets resultat, so balanserat resultat is their
 *     one counterpart. Täckning av förlust (row 19) takes the same transfer,
 *     a decision the books do not show, which the user states
 *     (LOSS_COVER_SOURCES); the matrix's rows for utgifter hänförliga till
 *     emission (15) and skatteeffekt (32) can also move bunden överkursfond
 *     against balanserat resultat, but the specification has no kind for
 *     the first and reads the second only against deferred tax
 *     (k3TaxEffectParts). A fondemission credits aktiekapital (internalKind).
 */
const K3_TRANSFER_ROWS: ReadonlyArray<{
  fund: string
  direction: 1 | -1
  kind: EquityMovementKind
  counterparts: readonly string[]
}> = [
  { fund: 'FondUtvecklingsutgifter', direction: 1, kind: 'aktivering_utvecklingsutgifter', counterparts: [RETAINED_CONCEPT, 'Overkursfond'] },
  { fund: 'FondUtvecklingsutgifter', direction: -1, kind: 'upplosning_fond_utvecklingsutgifter', counterparts: [RETAINED_CONCEPT] },
  { fund: 'Reservfond', direction: 1, kind: 'forandring_reservfond', counterparts: [RETAINED_CONCEPT, RESULT_CONCEPT, 'Overkursfond'] },
  { fund: 'Reservfond', direction: -1, kind: 'forandring_reservfond', counterparts: [RETAINED_CONCEPT, RESULT_CONCEPT] },
  { fund: 'Aktiekapital', direction: -1, kind: 'minskning_aktiekapital', counterparts: [RETAINED_CONCEPT] },
  { fund: 'OverkursfondBunden', direction: -1, kind: 'minskning_bunden_overkursfond', counterparts: [RETAINED_CONCEPT] },
  { fund: 'Uppskrivningsfond', direction: -1, kind: 'upplosning_uppskrivningsfond', counterparts: [RETAINED_CONCEPT] },
]

/**
 * K3 only: the posts K3's eget kapital matrix shows taken to cover a loss.
 * Its row Täckning av förlust has a cell "Minskning av aktiekapitalet vid
 * täckning av förlust" and the same for bunden överkursfond,
 * uppskrivningsfond, reservfond, fond för utvecklingsutgifter and fri
 * överkursfond, against "Ökning av balanserat resultat vid täckning av
 * förlust", with the total "Förändring inom eget kapital vid täckning av
 * förlust". Whether a transfer from one of them to balanserat resultat
 * covers a loss is a decision the books do not show: ÅRL 4 kap. 7 § första
 * stycket 2 lets an aktiebolag take the uppskrivningsfond or the fond för
 * utvecklingsutgifter i anspråk for "täckning av förlust enligt fastställd
 * balansräkning när förlusten inte kan täckas av fritt eget kapital", and
 * 4 kap. 8 § lists that apart from moving the part of the fund that
 * answers to a depreciation or a disposal to fritt eget kapital. The ledger
 * reads such a transfer as what it books (förändring av reservfond,
 * upplösning, omföring); the user may state it as täckning av förlust.
 */
const LOSS_COVER_SOURCES: ReadonlySet<string> = new Set([
  'Aktiekapital',
  'OverkursfondBunden',
  'Uppskrivningsfond',
  'Reservfond',
  'FondUtvecklingsutgifter',
  'Overkursfond',
])

/**
 * A verifikat that debits LOSS_COVER_SOURCES and credits balanserat resultat
 * by as much, line by line, and moves no other equity post. A verifikat that
 * also credits a source (the year-end transfer of the development fund,
 * which shows aktivering beside upplösning) is not one, and neither is a
 * storno (the caller leaves those out): it corrects another verifikat.
 */
function isLossCoverTransfer(analysis: EntryAnalysis): boolean {
  if (!isZeroOre(analysis.equityNet)) return false
  let source = false
  let retained = false
  for (const [concept, sides] of analysis.gross) {
    if (isZeroOre(sides.credit) && isZeroOre(sides.debit)) continue
    if (concept === RETAINED_CONCEPT && isZeroOre(sides.debit)) retained = true
    else if (LOSS_COVER_SOURCES.has(concept) && isZeroOre(sides.credit)) source = true
    else return false
  }
  return source && retained
}

/**
 * K3 only: why the matrix cannot show a verifikat as the kind the user chose
 * for it, or null when it can. Täckning av förlust takes only a transfer
 * from LOSS_COVER_SOURCES to balanserat resultat (isLossCoverTransfer), never
 * a storno; a cell that takes increases only refuses a decrease
 * (k3MatrixRefuses).
 */
function k3ChoiceRefusal(
  kind: EquityMovementKind,
  parts: readonly EntryPart[],
  entry: { lossCover: boolean; storno: boolean },
  posts: readonly EquityPostDefinition[],
): string | null {
  const row = equityMovementLabel(kind, 'k3')
  const postLabel = (concept: string) =>
    (posts.find((post) => post.concept === concept)?.label ?? EQUITY_POST_LABELS[concept] ?? concept).toLowerCase()
  if (kind === 'tackning_forlust' && entry.storno) {
    return `kan inte redovisas som ${row.toLowerCase()}: det är en storno, en rättelse av ett annat verifikat.`
  }
  if (kind === 'tackning_forlust' && !entry.lossCover) {
    const sources = [...LOSS_COVER_SOURCES].map(postLabel)
    return `kan inte redovisas som ${row.toLowerCase()}: raden ${row} i K3-taxonomins förändringar i eget kapital visar bara en minskning av ${sources.slice(0, -1).join(', ')} eller ${sources[sources.length - 1]} som förs till balanserat resultat.`
  }
  const refused = parts.find((part) => part.kind === kind && k3MatrixRefuses(kind, part.concept, part.amount))
  if (refused) {
    const post = postLabel(refused.concept)
    return `kan inte redovisas som ${row.toLowerCase()}: det minskar ${post}, och raden ${row} i K3-taxonomins förändringar i eget kapital tar bara en ökning av ${post}.`
  }
  return null
}

/**
 * K3 only: carve the matrix's own transfers out of an internal transfer
 * (`internal` loses what they take). Each fund movement is matched with
 * its counterparts moving the other way, largest first; what finds none
 * stays for internalKind. A verifikat that both credits and debits the
 * development fund against balanserat resultat (the year-end transfer,
 * development-fund.ts) shows both: the credits as aktivering, the debits
 * as upplösning.
 */
function k3TransferParts(internal: ConceptAmountsMap, analysis: EntryAnalysis): EntryPart[] {
  const out: EntryPart[] = []
  const fund = analysis.gross.get('FondUtvecklingsutgifter')
  const retained = analysis.gross.get(RETAINED_CONCEPT)
  const onlyFundAndRetained = [...internal.keys()].every((concept) => concept === 'FondUtvecklingsutgifter' || concept === RETAINED_CONCEPT)
  if (
    fund && retained && onlyFundAndRetained && isZeroOre(analysis.equityNet)
    && fund.credit > 0 && fund.debit > 0
    && equalOre(retained.debit, fund.credit) && equalOre(retained.credit, fund.debit)
  ) {
    out.push(
      { concept: 'FondUtvecklingsutgifter', kind: 'aktivering_utvecklingsutgifter', amount: fund.credit },
      { concept: RETAINED_CONCEPT, kind: 'aktivering_utvecklingsutgifter', amount: roundOre(-fund.credit) },
      { concept: 'FondUtvecklingsutgifter', kind: 'upplosning_fond_utvecklingsutgifter', amount: roundOre(-fund.debit) },
      { concept: RETAINED_CONCEPT, kind: 'upplosning_fond_utvecklingsutgifter', amount: fund.debit },
    )
    internal.clear()
    return out
  }
  for (const row of K3_TRANSFER_ROWS) {
    const moved = internal.get(row.fund) ?? 0
    if (isZeroOre(moved) || Math.sign(moved) !== row.direction) continue
    let left = Math.abs(moved)
    let matched = 0
    const counterparts = row.counterparts
      .map((concept): [string, number] => [concept, internal.get(concept) ?? 0])
      .filter(([, amount]) => !isZeroOre(amount) && Math.sign(amount) === -row.direction)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    for (const [concept, amount] of counterparts) {
      if (left <= 0) break
      const take = roundOre(Math.min(Math.abs(amount), left))
      out.push({ concept, kind: row.kind, amount: roundOre(-row.direction * take) })
      internal.set(concept, roundOre(amount + row.direction * take))
      left = roundOre(left - take)
      matched = roundOre(matched + take)
    }
    if (matched > 0) {
      out.push({ concept: row.fund, kind: row.kind, amount: roundOre(row.direction * matched) })
      internal.set(row.fund, roundOre(moved - row.direction * matched))
    }
  }
  return out
}

/**
 * Split a verifikat into movements per concept and kind. The part that moves
 * equity against other accounts (equityNet) is attributed to the posts that
 * moved in that direction, largest first; the rest is an internal transfer.
 * `k3`: the matrix's own rows are read as well (k3TaxEffectParts,
 * k3TransferParts); a kind forced on the verifikat wins over them.
 */
function classifyEntry(analysis: EntryAnalysis, forced: EquityMovementKind | null, k3 = false): EntryPart[] {
  if (k3 && !forced) {
    const taxEffect = k3TaxEffectParts(analysis)
    if (taxEffect) return taxEffect
  }
  const out: EntryPart[] = []
  const remaining = new Map(analysis.byConcept)
  if (!isZeroOre(analysis.equityNet)) {
    const kind = forced ?? externalKind(analysis)
    const direction = Math.sign(analysis.equityNet)
    let left = Math.abs(analysis.equityNet)
    const candidates = [...remaining.entries()]
      .filter(([, amount]) => Math.sign(amount) === direction)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    for (const [concept, amount] of candidates) {
      if (left <= 0) break
      const take = roundOre(Math.min(Math.abs(amount), left))
      out.push({ concept, kind, amount: roundOre(direction * take) })
      remaining.set(concept, roundOre(amount - direction * take))
      left = roundOre(left - take)
    }
  }
  const internal = new Map([...remaining.entries()].filter(([, amount]) => !isZeroOre(amount)))
  const internalForced = forced && isZeroOre(analysis.equityNet) ? forced : null
  if (k3 && internal.size > 0 && !internalForced) {
    out.push(...k3TransferParts(internal, analysis))
    for (const [concept, amount] of internal) if (isZeroOre(amount)) internal.delete(concept)
  }
  if (internal.size > 0) {
    const kind = internalForced ?? internalKind(internal)
    for (const [concept, amount] of internal) out.push({ concept, kind, amount })
  }
  return out
}

/**
 * Whether a storno undoes exactly what the verifikat it reverses moved,
 * post by post: its movements are then the original's, negated.
 */
function mirrors(analysis: EntryAnalysis, original: readonly EntryPart[]): boolean {
  const moved = new Map<string, number>()
  for (const part of original) moved.set(part.concept, roundOre((moved.get(part.concept) ?? 0) + part.amount))
  const concepts = new Set([...moved.keys(), ...analysis.byConcept.keys()])
  return original.length > 0 && [...concepts].every((concept) => equalOre(analysis.byConcept.get(concept) ?? 0, -(moved.get(concept) ?? 0)))
}

/** Whether the parts set an uppskrivning aside to the fund. */
function setsAsideRevaluation(parts: readonly EntryPart[]): boolean {
  return parts.some((part) => part.concept === 'Uppskrivningsfond' && part.kind === 'uppskrivning' && part.amount > 0)
}

// ─── Builder ───────────────────────────────────────────────────────────────

function netCredit(row: { debit?: number; credit?: number }): number {
  return roundOre((Number(row.credit) || 0) - (Number(row.debit) || 0))
}

function addMovement(target: Partial<Record<EquityMovementKind, number>>, kind: EquityMovementKind, amount: number) {
  const next = roundOre((target[kind] ?? 0) + amount)
  if (isZeroOre(next)) delete target[kind]
  else target[kind] = next
}

/**
 * The share capital a company was formed with, as a first räkenskapsår's
 * verifikat book it: what each of them put on the share capital's posts,
 * which the year opens on. BFN's answer for K2 and K3 ("Hur redovisas
 * inbetalt aktiekapital vid bolagets bildande i specifikationen av
 * förändringar i eget kapital?", updated 2025-07-02): the capital is paid in
 * before the registration, so it is in the öppningsbalansräkning (BFL 4 kap.
 * 3 §) and "redovisas som Belopp vid årets ingång", never as a nyemission.
 *
 * Which verifikat they are: an aktiebolag is registered with at least the
 * lowest aktiekapital (ABL 1 kap. 5 §), so until the books show that much
 * the formation is not booked in full. The day they do completes it, however
 * late and in however many parts; a booking taken back to nothing starts it
 * over. What comes later is a nyemission. On that day and before:
 *   - a verifikat with a storno in the year never happened;
 *   - one the person has classified is what they say, but still counts as capital booked;
 *   - of one that also holds an aktieägartillskott only the capital is taken;
 *   - ej registrerat aktiekapital still standing on that day is a pågående
 *     nyemission (K2 kapitel 4), no part of a formation.
 */
function formationCapital(
  input: EquityYearInput,
  posts: readonly EquityPostDefinition[],
  opening: ReadonlyMap<string, number>,
  overrides: EquityMovementOverrides,
): Map<string, ConceptAmountsMap> {
  if (!input.firstYear || [...SHARE_ISSUE_CONCEPTS].some((concept) => !isZeroOre(opening.get(concept) ?? 0))) return new Map()
  const undone = new Set(input.entries.flatMap((entry) => (entry.reverses_id ? [entry.id, entry.reverses_id] : [])))
  const booked = input.entries.flatMap((entry) => {
    const amounts = undone.has(entry.id) ? undefined : analyse(entry, posts)?.byConcept
    return amounts ? [{ entry, amounts }] : []
  })

  const addedOn = new Map<string, number>()
  for (const { entry, amounts } of booked) {
    addedOn.set(entry.entry_date, roundOre((addedOn.get(entry.entry_date) ?? 0) + (amounts.get('Aktiekapital') ?? 0)))
  }
  let formedOn = ''
  let aktiekapital = 0
  let complete = false
  for (const [date, added] of [...addedOn].sort(([a], [b]) => a.localeCompare(b))) {
    if (added > 0 && !complete) formedOn = date
    aktiekapital = roundOre(aktiekapital + added)
    // Three founders' 8 333,33 kr are the lowest aktiekapital too: within a krona.
    complete = aktiekapital > MIN_SHARE_CAPITAL - 1 || (complete && aktiekapital > 0)
  }

  const taken = booked.flatMap(({ entry, amounts }): Array<[string, ConceptAmountsMap]> => {
    if (entry.entry_date > formedOn || entry.recorded_kind || overrides[entry.id]) return []
    const moved = [...amounts].filter(([, amount]) => !isZeroOre(amount))
    const capital = moved.filter(([concept]) => SHARE_ISSUE_CONCEPTS.has(concept))
    // Beside another post only when both were paid in, or both taken back: else it is a transfer between them.
    const separate = capital.length === moved.length || new Set(moved.map(([, amount]) => Math.sign(amount))).size === 1
    return capital.length > 0 && separate ? [[entry.id, new Map(capital)]] : []
  })
  const pending = sumOre(taken.map(([, amounts]) => amounts.get(UNREGISTERED_CONCEPT) ?? 0))
  return new Map(isZeroOre(pending) ? taken : taken.filter(([, amounts]) => !amounts.has(UNREGISTERED_CONCEPT)))
}

/**
 * One year of the specification, pure. Opening and closing per post from the
 * trial balance, the opening of a first year with the share capital of the
 * formation; movements from the verifikat; whatever the verifikat do not
 * explain (it should be nothing) lands in 'ovrigt' with a warning.
 * `rowLabels` 'k3' reads the rows K3's eget kapital matrix has of its own
 * (K3_ONLY_KINDS); any other year never shows one, and ignores a user's
 * choice of one.
 */
export function computeEquitySpecificationYear(
  posts: readonly EquityPostDefinition[],
  input: EquityYearInput,
  overrides: EquityMovementOverrides = {},
  warnings: string[] = [],
  rowLabels?: EquityRowLabels,
): EquitySpecificationYear {
  const k3 = rowLabels === 'k3'
  const opening = new Map<string, number>()
  const booked = new Map<string, number>()
  for (const row of input.tbRows) {
    const post = postOf(row.account_number, posts)
    if (!post) continue
    opening.set(post.concept, roundOre((opening.get(post.concept) ?? 0) + netCredit({ debit: row.opening_debit, credit: row.opening_credit })))
    booked.set(post.concept, roundOre((booked.get(post.concept) ?? 0) + netCredit({ debit: row.closing_debit, credit: row.closing_credit })))
  }
  const formation = formationCapital(input, posts, opening, overrides)
  for (const amounts of formation.values()) {
    for (const [concept, amount] of amounts) opening.set(concept, roundOre((opening.get(concept) ?? 0) + amount))
  }

  const movements = new Map<string, Partial<Record<EquityMovementKind, number>>>(posts.map((p) => [p.concept, {}]))
  const kindByEntry = new Map<string, EquityMovementKind>()
  const partsByEntry = new Map<string, EntryPart[]>()
  const unclassified: UnclassifiedEquityEntry[] = []
  const userClassified: Array<UnclassifiedEquityEntry & { kind: EquityMovementKind }> = []
  const lossCoverTransfers: LossCoverTransfer[] = []
  // Originals before their storno, so a reversal takes the kind of what it reverses.
  const isCapital = (account: string) => SHARE_ISSUE_CONCEPTS.has(postOf(account, posts)?.concept ?? '')
  const ofTheYear = input.entries.map((entry) =>
    formation.has(entry.id) ? { ...entry, lines: entry.lines.filter((line) => !isCapital(line.account_number)) } : entry,
  )
  const ordered = ofTheYear.sort((a, b) =>
    a.reverses_id && !b.reverses_id ? 1 : !a.reverses_id && b.reverses_id ? -1 : a.entry_date.localeCompare(b.entry_date),
  )
  const recordedEntries = new Set(input.entries.flatMap((entry) => (entry.recorded_kind ? [entry.id] : [])))
  const setsAside = new Set<string>()
  // What each verifikat set aside to the uppskrivningsfond (+) and took from it (-), on its row.
  const reserveByEntry = new Map<string, Array<{ kind: EquityMovementKind; amount: number }>>()
  for (const entry of ordered) {
    const analysis = analyse(entry, posts)
    if (!analysis) continue
    const chosen = overrides[entry.id]
    // K3: a storno that undoes its verifikat exactly takes its movements,
    // negated, kind by kind (a year-end transfer can be two of the matrix's rows).
    const reversed = entry.reverses_id ? partsByEntry.get(entry.reverses_id) : undefined
    // A kind the books record is the verifikat's, whatever the user chose, and
    // so is the exact storno's of such a verifikat: a choice saved on the storno
    // would leave the pair apart, one movement on each of two rows.
    const recorded = entry.recorded_kind
    const undoesRecorded = Boolean(
      entry.reverses_id && recordedEntries.has(entry.reverses_id) && reversed && mirrors(analysis, reversed),
    )
    let userKind = !recorded && !undoesRecorded && chosen && (k3 || !K3_ONLY_KINDS.has(chosen)) ? chosen : undefined
    const partsAs = (kind: EquityMovementKind | undefined): EntryPart[] =>
      k3 && !kind && reversed && mirrors(analysis, reversed)
        ? reversed.map((part) => ({ ...part, amount: roundOre(-part.amount) }))
        : classifyEntry(analysis, kind ?? (entry.reverses_id ? kindByEntry.get(entry.reverses_id) ?? null : null), k3)
    let parts = partsAs(recorded ?? userKind)
    const storno = Boolean(entry.reverses_id)
    const lossCover = k3 && !storno && isLossCoverTransfer(analysis)
    // K3: a choice the matrix cannot show is refused where it is applied,
    // and the verifikat reads as booked.
    const refusal = k3 && userKind ? k3ChoiceRefusal(userKind, parts, { lossCover, storno }, posts) : null
    if (refusal) {
      warnings.push(`Verifikat ${entry.voucher ?? entry.id} (${entry.entry_date}) ${refusal} Verifikatet visas som bokfört.`)
      userKind = undefined
      parts = partsAs(undefined)
    }
    if (lossCover) {
      lossCoverTransfers.push({
        journal_entry_id: entry.id,
        voucher: entry.voucher,
        entry_date: entry.entry_date,
        description: entry.description,
        amount: analysis.byConcept.get(RETAINED_CONCEPT) ?? 0,
        concepts: [...analysis.byConcept.keys()].filter((concept) => concept !== RETAINED_CONCEPT),
        default_kinds: [...new Set((userKind ? partsAs(undefined) : parts).map((part) => part.kind))],
      })
    }
    partsByEntry.set(entry.id, parts)
    // As booked too: the row the person chose for the verifikat does not undo the avsättning.
    if (setsAsideRevaluation(parts) || (userKind && setsAsideRevaluation(partsAs(undefined)))) setsAside.add(entry.id)
    for (const part of parts) addMovement(movements.get(part.concept)!, part.kind, part.amount)
    if (userKind) {
      userClassified.push({
        journal_entry_id: entry.id,
        voucher: entry.voucher,
        entry_date: entry.entry_date,
        description: entry.description,
        amount: analysis.equityNet,
        concepts: [...analysis.byConcept.keys()],
        kind: userKind,
      })
    }
    const externalPart = parts.find((part) => !INTERNAL_KINDS.has(part.kind))
    kindByEntry.set(entry.id, externalPart?.kind ?? parts[0]?.kind ?? 'omforing')
    const reserve = analysis.gross.get('Uppskrivningsfond')
    if (reserve) {
      const net = parts.filter((part) => part.concept === 'Uppskrivningsfond')
      const kind = net[0]?.kind ?? kindByEntry.get(entry.id)!
      // Credited and debited by the same verifikat: its parts hold the net.
      const both = Math.min(reserve.credit, reserve.debit)
      reserveByEntry.set(entry.id, both > 0 ? [...net, { kind, amount: both }, { kind, amount: -both }] : net)
    }
    if (parts.some((part) => part.kind === 'ovrigt')) {
      unclassified.push({
        journal_entry_id: entry.id,
        voucher: entry.voucher,
        entry_date: entry.entry_date,
        description: entry.description,
        amount: analysis.equityNet,
        concepts: [...analysis.byConcept.keys()],
      })
    }
  }

  // What the balance sheet presents beyond the books (a comparison year never
  // closed here): the total is the year's result, shown on Årets resultat;
  // a shift between posts is an omföring against Årets resultat.
  let derived = false
  if (input.balanceSheetClosing) {
    let totalDiff = 0
    for (const post of posts) {
      const presented = input.balanceSheetClosing[post.concept]
      if (presented === undefined) continue
      const diff = roundOre(presented - (booked.get(post.concept) ?? 0))
      // Under a krona is the balance sheet's rounding to whole kronor, which
      // presentEquitySpecificationYear absorbs; only a real gap is derived.
      if (Math.abs(diff) < 1) continue
      derived = true
      totalDiff = roundOre(totalDiff + diff)
      if (post.concept !== RESULT_CONCEPT) {
        addMovement(movements.get(post.concept)!, 'omforing', diff)
        addMovement(movements.get(RESULT_CONCEPT) ?? {}, 'omforing', -diff)
      }
      booked.set(post.concept, presented)
    }
    if (derived && movements.has(RESULT_CONCEPT)) addMovement(movements.get(RESULT_CONCEPT)!, 'arets_resultat', totalDiff)
  }

  // K3, a year read from an SIE balance file (balance-file-year.ts): the
  // books hold no verifikat of the year, so every post's change would be
  // left over. Two movements the file determines are read from it (K3
  // (BFNAR 2012:1) 6.3 a and e); the rest was a decision the file does not
  // show, which the user states (balance-file-equity.ts), Övriga
  // förändringar until then.
  const balanceFile = k3 ? input.balanceFile : undefined
  const resultMovements = movements.get(RESULT_CONCEPT)
  if (balanceFile && resultMovements) {
    // The year's result (6.3 a, the matrix's row Årets resultat): the
    // file's #RES, unless the balance sheet derived it above (a year the
    // source system left open, its result still on the result accounts).
    if (resultMovements.arets_resultat === undefined) addMovement(resultMovements, 'arets_resultat', balanceFile.result)
    // Last year's result balanced in ny räkning (6.3 e, the matrix's row
    // Balanseras i ny räkning: Årets resultat to Balanserat resultat, total
    // "Förändring inom eget kapital vid balansering i ny räkning"): when the
    // post opened on exactly last year's result as the file's #RES -1
    // states it, and the file shows all of it gone from the post by the
    // year's end. The whole result moves, as the K3 examples on
    // taxonomier.se print the row (Exempel 1a alone, Exempel 1c beside a
    // dividend shown from Balanserat resultat); what was then paid out or
    // set aside the file does not show.
    const resultOpening = opening.get(RESULT_CONCEPT) ?? 0
    const resultLeft = roundOre(
      (booked.get(RESULT_CONCEPT) ?? 0) - resultOpening - sumOre(Object.values(resultMovements) as number[]),
    )
    const retainedMovements = movements.get(RETAINED_CONCEPT)
    if (
      retainedMovements
      && balanceFile.previousResult !== null
      && !isZeroOre(resultOpening)
      && equalOre(resultOpening, balanceFile.previousResult)
      && equalOre(resultLeft, -resultOpening)
    ) {
      addMovement(resultMovements, 'resultatdisposition', -resultOpening)
      addMovement(retainedMovements, 'resultatdisposition', resultOpening)
    }
  }

  const postYears: EquityPostYear[] = []
  for (const post of posts) {
    const postOpening = opening.get(post.concept) ?? 0
    const closing = booked.get(post.concept) ?? 0
    const postMovements = movements.get(post.concept) ?? {}
    const explained = sumOre(Object.values(postMovements) as number[])
    const residual = roundOre(closing - postOpening - explained)
    if (!isZeroOre(residual)) {
      addMovement(postMovements, 'ovrigt', residual)
      // A balance-file year has no verifikat to look for: what is left is
      // asked for in whole kronor once presented (presentEquitySpecificationYear).
      if (!balanceFile) {
        warnings.push(
          `${post.label} (${input.name}): ${formatKr(residual)} av årets förändring kunde inte knytas till något verifikat och visas som Övriga förändringar. Kontrollera bokföringen av eget kapital.`,
        )
      }
    }
    if (isZeroOre(postOpening) && isZeroOre(closing) && Object.keys(postMovements).length === 0) continue
    postYears.push({
      concept: post.concept,
      label: post.label,
      bound: post.bound,
      opening: postOpening,
      movements: postMovements,
      closing,
    })
  }

  // A storno of the year and the verifikat it undoes set nothing aside.
  const undone = new Set(
    input.entries.flatMap((entry) => (entry.reverses_id && partsByEntry.has(entry.reverses_id) ? [entry.id, entry.reverses_id] : [])),
  )
  const setAside = [...setsAside].some((id) => !undone.has(id))
  const reserveMoves: Partial<Record<EquityMovementKind, { set_aside: number; taken: number }>> = {}
  for (const [id, amounts] of reserveByEntry) {
    if (undone.has(id)) continue
    for (const { kind, amount } of amounts) {
      const moves = (reserveMoves[kind] ??= { set_aside: 0, taken: 0 })
      const way = amount > 0 ? 'set_aside' : 'taken'
      moves[way] = roundOre(moves[way] + amount)
    }
  }

  const totalMovements: Partial<Record<EquityMovementKind, number>> = {}
  for (const post of postYears) {
    for (const [kind, amount] of Object.entries(post.movements) as Array<[EquityMovementKind, number]>) {
      addMovement(totalMovements, kind, amount)
    }
  }
  for (const entry of unclassified) {
    warnings.push(
      `Verifikat ${entry.voucher ?? entry.journal_entry_id} (${entry.entry_date}) ändrar eget kapital med ${formatKr(entry.amount)} mot konton som inte visar vad det är för förändring. Det visas som Övriga förändringar: ange om det är en rättelse av fel, en ändrad redovisningsprincip, en transaktion med ägarna eller något annat.`,
    )
  }
  return {
    fiscal_period_id: input.fiscal_period_id,
    name: input.name,
    period_start: input.period_start,
    period_end: input.period_end,
    posts: postYears,
    totals: {
      opening: sumOre(postYears.map((p) => p.opening)),
      movements: totalMovements,
      closing: sumOre(postYears.map((p) => p.closing)),
    },
    derived,
    unclassified,
    ...(userClassified.length > 0 ? { user_classified: userClassified } : {}),
    ...(lossCoverTransfers.length > 0 ? { loss_cover_transfers: lossCoverTransfers } : {}),
    ...(setAside ? { revaluation_set_aside: true } : {}),
    ...(!k3 && Object.keys(reserveMoves).length > 0 ? { revaluation_reserve_moves: reserveMoves } : {}),
  }
}

/** Öre-rounded, with -0 read as 0 (JSON and the iXBRL writer keep the sign of a negative zero). */
function ore(n: number): number {
  const rounded = roundOre(n)
  return rounded === 0 ? 0 : rounded
}

function formatKr(amount: number): string {
  return `${Math.round(amount).toLocaleString('sv-SE')} kr`
}

/** The balance sheet the specification ties to, as the årsredovisning presents it (whole kronor). */
export type EquityBalanceSheet = Pick<K2MappingResult, 'br' | 'totals'>

export interface BuildEquitySpecificationInput {
  posts: readonly EquityPostDefinition[]
  current: EquityYearInput
  previous: EquityYearInput | null
  balanceSheet: EquityBalanceSheet
  /**
   * The balance sheet derives the current year's Årets resultat because the
   * year is not closed yet (K2MappingResult.currentYearDerived): the current
   * year is then tied to it as a comparison year is.
   */
  currentYearDerived?: boolean
  overrides?: EquityMovementOverrides
  placement?: EquitySpecification['placement']
  rowLabels?: EquitySpecification['row_labels']
  comment?: string | null
  /**
   * K3: the comparison year's movements the user stated
   * (balance-file-equity.ts), read when that year came in as an SIE balance
   * file (previous.balanceFile) and ignored otherwise.
   */
  previousYearMovements?: PreviousYearEquityMovements
  /**
   * K2: the balance sheet's comparison column is the one the person stated,
   * not the books' (comparison-figures.ts). `previous` is then null, as no
   * books year stands behind the column, and the year still opens on it.
   * `books` is the comparison column as the books give it: what the stated
   * column differs from it by is told apart from what the books themselves
   * move into this year's opening (presentEquitySpecificationYear).
   */
  comparisonStated?: { books: EquityBalanceSheet['br'] }
}

/** How a year read from an SIE balance file is presented (K3 only). */
interface PresentedBalanceFile {
  /** The movements the user stated, per post. */
  stated: PreviousYearEquityMovements
}

/**
 * Whole kronor as the balance sheet rounds them (whole-kronor.ts: a half
 * away from zero, -0 read as 0), so a figure and its negative round alike:
 * what leaves one post in a transfer is what reaches the other, and the
 * year's result is the balance sheet's.
 */
const kr = roundWhole

/** A post of the year being presented, before its rounding is tied (presentEquitySpecificationYear). */
interface PresentingRow {
  post: EquityPostDefinition
  opening: number
  booksOpening: number
  /** The books' opening to the öre: a gap can be rounding only where it has öre. */
  exactOpening: number
  movements: Partial<Record<EquityMovementKind, number>>
}

/**
 * K2, a comparison column stated as last year's adopted report printed it
 * (comparison-figures.ts): the year opens on it, while the books open on what
 * they hold. Prints what that part of each post's opening gap is and takes it
 * out of `gaps`, so what is left is read as for any other year: the books'
 * own disposition written into the opening, rounding, or a gap to warn of.
 *
 * - The correction of an earlier year's error, made in this year's opening
 *   balance and shown as its own row (BFNAR 2016:10 punkt 2.12 with its
 *   comment), post by post. Årets resultat and balanserat resultat are read
 *   together, as the disposition moves between them, and their correction is
 *   on balanserat resultat. Where the books open on their own comparison
 *   column (within rounding, a krona per post), it is exactly what the
 *   stated column differs from that column by, a whole krona included.
 *   Otherwise it is what the books' opening differs from the stated column
 *   by (a comparison year without books, an opening entered by hand), none
 *   where that is only rounding: within a krona per post, with öre to round.
 * - The disposition is of the result the column states, as the stämma
 *   decided on that report: a disposition booked in the year takes what the
 *   stated result differs from the books' opening by, so a part of the
 *   result paid out straight from it (a dividend) stays its own row, and one
 *   written into the opening takes Årets resultat's gap.
 */
function presentStatedOpening(
  rows: PresentingRow[],
  gaps: Map<string, number>,
  statedOf: (concept: string) => number | null,
  booksOf: (concept: string) => number | null,
): void {
  const sum = (amounts: number[]) => amounts.reduce((a, b) => a + b, 0)
  const print = (concept: string, kind: EquityMovementKind, amount: number) => {
    const row = rows.find((r) => r.post.concept === concept)
    if (!row || amount === 0) return
    row.movements[kind] = kr((row.movements[kind] ?? 0) + amount)
    if (row.movements[kind] === 0) delete row.movements[kind]
    gaps.set(concept, (gaps.get(concept) ?? 0) - amount)
  }
  const statedDifference = (concept: string) => (booksOf(concept) ?? 0) - (statedOf(concept) ?? 0)
  const concepts = rows.map((row) => row.post.concept)
  const pairs = (concept: string) => concept === RESULT_CONCEPT || concept === RETAINED_CONCEPT
  const groups: string[][] = [concepts.filter(pairs), ...concepts.filter((concept) => !pairs(concept)).map((concept) => [concept])]
  for (const group of groups) {
    const gap = sum(group.map((concept) => gaps.get(concept) ?? 0))
    const stated = sum(group.map(statedDifference))
    const rounding = rows.some((row) => group.includes(row.post.concept) && hasOre(row.exactOpening))
    const correction =
      Math.abs(gap - stated) <= group.length && Math.abs(gap - stated) <= Math.abs(gap)
        ? stated
        : rounding && Math.abs(gap) <= group.length
          ? 0
          : gap
    print(group.includes(RETAINED_CONCEPT) ? RETAINED_CONCEPT : group[0], 'rattelse_av_fel', correction)
  }

  const result = rows.find((row) => row.post.concept === RESULT_CONCEPT)
  if (!result) return
  const booked = result.movements.resultatdisposition
  const disposition =
    booked !== undefined
      ? statedDifference(RESULT_CONCEPT) !== 0
        ? gaps.get(RESULT_CONCEPT) ?? 0
        : 0
      : // Moved on in the opening, or no result to move: the gap is the disposition.
        Math.abs(result.booksOpening) <= 1 || Math.abs(gaps.get(RESULT_CONCEPT) ?? 0) > rows.length
        ? gaps.get(RESULT_CONCEPT) ?? 0
        : 0
  print(RESULT_CONCEPT, 'resultatdisposition', disposition)
  print(RETAINED_CONCEPT, 'resultatdisposition', -disposition)
}

/**
 * The exact (öre) year as the årsredovisning prints it, in whole kronor: each
 * post closes on the balance sheet's own figure and opens on last year's
 * (the comparison column), the movements rounded so the column ties. A
 * rounding difference goes to the largest movement when it had öre to
 * round. When that one was booked in whole kronor (a dividend or
 * disposition the stämma decided), it prints its booked amount and the
 * krona goes to the largest other movement with öre that is not a transfer
 * between posts and still prints within a krona of its booked amount, else
 * to an 'ovrigt' row. A real gap (the books do not open
 * on last year's close) is an 'ovrigt' row and a warning.
 *
 * A year read from an SIE balance file (`balanceFile`) lists what the file
 * does not show of each post's change, to the öre and rounded once, and
 * takes the user's stated rows in its place where they tie to it: less than
 * a krona away, the öre left being rounding (balance-file-equity.ts
 * statedEquityRowsTie). Its rounding difference goes to the largest
 * movement with öre that is not a transfer between posts, else to the
 * opening, as no balance sheet of this document shows the year's opening:
 * never to Övriga förändringar, which holds what the file does not show,
 * and never to one side of a transfer, whose total K3's "Förändring inom
 * eget kapital" concepts take at 0 only (equity-table.ts describes).
 */
function presentEquitySpecificationYear(
  exact: EquitySpecificationYear,
  posts: readonly EquityPostDefinition[],
  closingOf: (concept: string) => number | null,
  openingOf: ((concept: string) => number | null) | null,
  warnings: string[],
  balanceFile?: PresentedBalanceFile,
  comparisonBooksOf: ((concept: string) => number | null) | null = null,
): EquitySpecificationYear {
  const rows = posts.map((post) => {
    const exactPost = exact.posts.find((p) => p.concept === post.concept)
    const closing = closingOf(post.concept) ?? kr(exactPost?.closing ?? 0)
    const booksOpening = kr(exactPost?.opening ?? 0)
    const opening = openingOf ? openingOf(post.concept) ?? booksOpening : booksOpening
    const movements: Partial<Record<EquityMovementKind, number>> = {}
    for (const [kind, amount] of Object.entries(exactPost?.movements ?? {}) as Array<[EquityMovementKind, number]>) {
      const rounded = kr(amount)
      if (rounded !== 0) movements[kind] = rounded
    }
    return {
      post,
      closing,
      opening,
      booksOpening,
      exactOpening: exactPost?.opening ?? 0,
      movements,
      exactMovements: exactPost?.movements ?? {},
    }
  })

  // The year's ingående balans may already carry last year's result moved
  // to balanserat resultat (an IB written that way, or imported so): the
  // books then open on other posts than last year's balance sheet closed
  // on, with the same total. That reallocation is the disposition the
  // stämma decided, shown as one; a gap that changes the total is not, and
  // is left to the warning below.
  if (openingOf) {
    const gaps = new Map(rows.map((row) => [row.post.concept, row.booksOpening - row.opening]))
    const retained = rows.find((row) => row.post.concept === RETAINED_CONCEPT)
    if (comparisonBooksOf && retained) presentStatedOpening(rows, gaps, openingOf, comparisonBooksOf)
    const gapTotal = [...gaps.values()].reduce((a, b) => a + b, 0)
    const material = [...gaps.values()].some((gap) => Math.abs(gap) > posts.length)
    if (material && Math.abs(gapTotal) <= posts.length) {
      const kind = internalKind(new Map([...gaps.entries()].filter(([, gap]) => gap !== 0)))
      for (const row of rows) {
        const gap = gaps.get(row.post.concept) ?? 0
        if (gap === 0) continue
        row.movements[kind] = kr((row.movements[kind] ?? 0) + gap)
        if (row.movements[kind] === 0) delete row.movements[kind]
      }
    }
  }

  const presented: EquityPostYear[] = []
  const filePosts: BalanceFileEquityPost[] = []
  for (const row of rows) {
    const { post, closing, movements, exactMovements } = row
    let { opening } = row
    if (balanceFile) {
      // K3 6.3: what the file does not show of the post's change, to the öre.
      // Stated rows that tie to it (less than a krona away) take its place
      // before the column is tied below, so they print as stated and the öre
      // left are rounding; with less than a krona to state, no rows tie.
      // Otherwise it stays Övriga förändringar, rounded once, which the
      // document prints untagged (balanceFileEquityIssues says so).
      const exactUnexplained = ore(exactMovements.ovrigt ?? 0)
      const target: StatedEquityTarget = { unexplained_exact: exactUnexplained }
      const stated = balanceFile.stated[post.concept as StatedEquityPost]
      const ties = statedEquityRowsTie(target, stated)
      if (exactUnexplained !== 0 || stated) {
        filePosts.push({
          concept: post.concept,
          label: post.label,
          unexplained: kr(exactUnexplained),
          ...target,
          ...(stated ? { stated: { sum: statedEquityRowsSum(stated), ties } } : {}),
        })
      }
      if (ties) {
        delete movements.ovrigt
        for (const [kind, amount] of Object.entries(stated ?? {}) as Array<[EquityMovementKind, number]>) {
          const next = kr((movements[kind] ?? 0) + amount)
          if (next === 0) delete movements[kind]
          else movements[kind] = next
        }
      }
    }
    const residual = kr(closing - opening - (Object.values(movements) as number[]).reduce((a, b) => a + b, 0))
    if (residual !== 0) {
      // Only a movement with öre in its booked amount was rounded, and the
      // largest movement takes the krona when it is one of them. One booked in
      // whole kronor (a dividend the stämma decided) keeps its amount, as the
      // balance sheet never changes an exact whole-krona post (k2-mapper.ts,
      // smoothBrResidual): the krona then goes to the largest other movement
      // with öre that is not a transfer, whose two posts would otherwise
      // differ and that still prints within a krona of its booked amount
      // after taking it (so one krona at most, in the direction it was
      // rounded away from), else to its own 'ovrigt' row
      // (roundingDifferenceTaker).
      const largestOf = (kinds: EquityMovementKind[]) =>
        kinds.reduce((a, b) => (Math.abs(movements[b] ?? 0) > Math.abs(movements[a] ?? 0) ? b : a))
      const shown = Object.keys(movements) as EquityMovementKind[]
      // Within this the residual is rounding, not a gap: a krona per movement
      // shown and one for the balance sheet's own, or one when nothing moves.
      const allowance = shown.length > 0 ? shown.length + 1 : 1
      let taker: EquityMovementKind | undefined
      if (Math.abs(residual) <= allowance) {
        const largest = shown.length > 0 ? largestOf(shown) : undefined
        // A year read from an SIE balance file goes straight to the
        // candidates: its largest movement may be one side of a transfer.
        if (!balanceFile && largest !== undefined && hasOre(exactMovements[largest] ?? 0)) {
          taker = largest
        } else {
          const candidates = (Object.keys(exactMovements) as EquityMovementKind[]).filter(
            (kind) =>
              !INTERNAL_KINDS.has(kind) &&
              // Övriga förändringar of a year read from an SIE balance file is
              // what the file does not show, as the person is asked to state it.
              !(balanceFile && kind === 'ovrigt'),
          )
          taker = roundingDifferenceTaker(
            candidates.map((kind) => ({ key: kind, exact: exactMovements[kind] ?? 0, shown: movements[kind] ?? 0 })),
            residual,
          )
        }
      }
      if (taker !== undefined) {
        // Rounding to whole kronor.
        movements[taker] = kr((movements[taker] ?? 0) + residual)
        if (movements[taker] === 0) delete movements[taker]
      } else if (
        !openingOf
        && (balanceFile ? Math.abs(residual) <= allowance : shown.length === 0 && Math.abs(residual) <= 1)
      ) {
        // Rounding with no comparison column to tie the opening to: the
        // opening takes it when nothing moves, and in a year read from an SIE
        // balance file when no movement can (stated rows print as stated).
        opening = kr(opening + residual)
      } else {
        movements.ovrigt = kr((movements.ovrigt ?? 0) + residual)
        if (movements.ovrigt === 0) delete movements.ovrigt
        if (Math.abs(residual) > allowance) {
          warnings.push(
            `${post.label} (${exact.name}): ingående balans ${formatKr(opening)} och årets bokförda förändringar summerar inte till balansräkningens ${formatKr(closing)}. Skillnaden ${formatKr(residual)} visas som Övriga förändringar: kontrollera att året öppnar på föregående års utgående balans.`,
          )
        }
      }
    }
    if (opening === 0 && closing === 0 && Object.keys(movements).length === 0) continue
    presented.push({ concept: post.concept, label: post.label, bound: post.bound, opening, movements, closing })
  }
  const totalMovements: Partial<Record<EquityMovementKind, number>> = {}
  for (const post of presented) {
    for (const [kind, amount] of Object.entries(post.movements) as Array<[EquityMovementKind, number]>) {
      const next = kr((totalMovements[kind] ?? 0) + amount)
      if (next === 0) delete totalMovements[kind]
      else totalMovements[kind] = next
    }
  }
  return {
    ...exact,
    posts: presented,
    totals: {
      opening: presented.reduce((sum, p) => sum + p.opening, 0),
      movements: totalMovements,
      closing: presented.reduce((sum, p) => sum + p.closing, 0),
    },
    unclassified: exact.unclassified.map((entry) => ({ ...entry, amount: kr(entry.amount) })),
    ...(exact.user_classified
      ? { user_classified: exact.user_classified.map((entry) => ({ ...entry, amount: kr(entry.amount) })) }
      : {}),
    ...(exact.loss_cover_transfers
      ? { loss_cover_transfers: exact.loss_cover_transfers.map((entry) => ({ ...entry, amount: kr(entry.amount) })) }
      : {}),
    ...(balanceFile ? { balance_file: { posts: filePosts } } : {}),
  }
}

/**
 * Where the books (exact, öre) and the balance sheet disagree by more than
 * its rounding: a post by more than a krona, eget kapital by more than a
 * krona per post. Any entry blocks the version (AR-EQUITY-SPECIFICATION-MISMATCH).
 */
function exactIssues(
  exact: EquitySpecificationYear,
  posts: readonly EquityPostDefinition[],
  balanceSheet: EquityBalanceSheet,
  field: 'current' | 'previous',
): string[] {
  const issues: string[] = []
  for (const post of posts) {
    const presented = balanceSheet.br[post.concept]?.[field]
    if (presented === null || presented === undefined) continue
    const books = exact.posts.find((p) => p.concept === post.concept)?.closing ?? 0
    if (Math.abs(books - presented) > 1) {
      issues.push(`${post.label} ${exact.name}: bokföringen ${formatKr(books)}, balansräkningen ${formatKr(presented)}.`)
    }
  }
  const equity = balanceSheet.totals.egetKapital[field]
  if (equity !== null && equity !== undefined && Math.abs(exact.totals.closing - equity) > posts.length) {
    issues.push(`Eget kapital ${exact.name}: bokföringen ${formatKr(exact.totals.closing)}, balansräkningen ${formatKr(equity)}.`)
  }
  return issues
}

/**
 * Both years, pure: the books' movements, presented in whole kronor against
 * the balance sheet. `integrity_issues` lists every disagreement between the
 * books and the balance sheet (equitySpecificationIssues adds the presented
 * ones); completeness blocks the version on any.
 */
export function buildEquitySpecification(input: BuildEquitySpecificationInput): EquitySpecification {
  const warnings: string[] = []
  const overrides = input.overrides ?? {}
  const { balanceSheet } = input
  const hasPreviousColumn = input.previous !== null && balanceSheet.totals.egetKapital.previous !== null
  // The year opens on the comparison column, stated or the books'.
  const opensOnComparison =
    balanceSheet.totals.egetKapital.previous !== null && (input.previous !== null || input.comparisonStated !== undefined)
  const presentedClosing = (field: 'current' | 'previous'): Record<string, number> =>
    Object.fromEntries(
      input.posts.flatMap((post) => {
        const value = balanceSheet.br[post.concept]?.[field]
        return value === null || value === undefined ? [] : [[post.concept, value]]
      }),
    )
  const exactCurrent = computeEquitySpecificationYear(
    input.posts,
    input.currentYearDerived ? { ...input.current, balanceSheetClosing: presentedClosing('current') } : input.current,
    overrides,
    warnings,
    input.rowLabels,
  )
  const exactPrevious = input.previous
    ? computeEquitySpecificationYear(
        input.posts,
        { ...input.previous, balanceSheetClosing: presentedClosing('previous') },
        overrides,
        warnings,
        input.rowLabels,
      )
    : null
  const integrityIssues = [
    ...exactIssues(exactCurrent, input.posts, balanceSheet, 'current'),
    ...(exactPrevious && hasPreviousColumn ? exactIssues(exactPrevious, input.posts, balanceSheet, 'previous') : []),
  ]
  const brValue = (field: 'current' | 'previous') => (concept: string): number | null => {
    const value = balanceSheet.br[concept]?.[field]
    return value === null || value === undefined ? null : kr(value)
  }
  // K3: a comparison year read from an SIE balance file takes the movements
  // the user stated for it (balance-file-equity.ts).
  const previousBalanceFile: PresentedBalanceFile | undefined =
    input.rowLabels === 'k3' && input.previous?.balanceFile
      ? { stated: input.previousYearMovements ?? {} }
      : undefined
  const previous = exactPrevious
    ? presentEquitySpecificationYear(
        exactPrevious,
        input.posts,
        hasPreviousColumn ? brValue('previous') : () => null,
        null,
        warnings,
        previousBalanceFile,
      )
    : null
  const current = presentEquitySpecificationYear(
    exactCurrent,
    input.posts,
    brValue('current'),
    opensOnComparison ? brValue('previous') : null,
    warnings,
    undefined,
    input.comparisonStated
      ? (concept) => {
          const value = input.comparisonStated?.books[concept]?.previous
          return value === null || value === undefined ? null : kr(value)
        }
      : null,
  )
  const present = new Set<EquityMovementKind>()
  for (const year of [current, previous]) {
    if (!year) continue
    for (const post of year.posts) for (const kind of Object.keys(post.movements) as EquityMovementKind[]) present.add(kind)
  }
  return {
    placement: input.placement ?? 'management_report',
    current,
    previous,
    kinds: EQUITY_MOVEMENT_KINDS.map((info) => info.kind).filter((kind) => present.has(kind)),
    ...(input.rowLabels ? { row_labels: input.rowLabels } : {}),
    ...(input.comment?.trim() ? { comment: input.comment.trim() } : {}),
    warnings,
    integrity_issues: integrityIssues,
  }
}

// ─── Integrity ─────────────────────────────────────────────────────────────

/**
 * Where the specification and the balance sheet disagree: the books against
 * the balance sheet (integrity_issues, computed when it was built), then the
 * presented figures: every post's closing against the post, the total
 * against eget kapital, and each column from opening to closing. An empty
 * list is the only acceptable answer; completeness turns any entry into the
 * blocking AR-EQUITY-SPECIFICATION-MISMATCH.
 */
export function equitySpecificationIssues(
  spec: EquitySpecification,
  balanceSheet: EquityBalanceSheet,
): string[] {
  const issues: string[] = [...(spec.integrity_issues ?? [])]
  const check = (year: EquitySpecificationYear, field: 'current' | 'previous') => {
    for (const post of year.posts) {
      const presented = balanceSheet.br[post.concept]?.[field]
      if (presented === null || presented === undefined) continue
      if (kr(presented) !== post.closing) {
        issues.push(`${post.label} ${year.name}: specifikationen ${formatKr(post.closing)}, balansräkningen ${formatKr(presented)}.`)
      }
    }
    const equity = balanceSheet.totals.egetKapital[field]
    if (equity !== null && equity !== undefined && kr(equity) !== year.totals.closing) {
      issues.push(`Eget kapital ${year.name}: specifikationen ${formatKr(year.totals.closing)}, balansräkningen ${formatKr(equity)}.`)
    }
    for (const post of year.posts) {
      const explained = post.opening + (Object.values(post.movements) as number[]).reduce((a, b) => a + b, 0)
      if (explained !== post.closing) {
        issues.push(`${post.label} ${year.name}: ingående balans och årets förändringar summerar inte till utgående balans.`)
      }
    }
  }
  check(spec.current, 'current')
  if (spec.previous && balanceSheet.totals.egetKapital.previous !== null) check(spec.previous, 'previous')
  return issues
}

/** What is left to state of a comparison year read from an SIE balance file (balanceFileEquityIssues). */
export interface BalanceFileEquityIssue {
  code: typeof PREVIOUS_YEAR_EQUITY_UNSTATED_CODE | typeof PREVIOUS_YEAR_EQUITY_UNTIED_CODE
  message: string
  remediation: string
}

/**
 * K3, a comparison year read from an SIE balance file that the document
 * prints (a statement of its own, k3-document.ts renderEquity): each post
 * whose stated rows do not tie to what the file does not show of its
 * change, and each post that states nothing and prints that change as
 * Övriga förändringar. Coded, so the nine steps show them where the rows are
 * stated (flow/issues.ts); completeness.ts raises them as warnings.
 */
export function balanceFileEquityIssues(spec: EquitySpecification | null | undefined): BalanceFileEquityIssue[] {
  const year = spec?.previous
  if (spec?.placement !== 'separate_statement' || !year?.balance_file) return []
  const where = PREVIOUS_YEAR_EQUITY_STATED_ON_ONE_PAGE
  return year.balance_file.posts.flatMap((post): BalanceFileEquityIssue[] => {
    if (post.stated && !post.stated.ties) {
      return [
        {
          code: PREVIOUS_YEAR_EQUITY_UNTIED_CODE,
          message: `${post.label} (${year.name}): de angivna förändringarna summerar till ${formatCurrency(post.stated.sum)}, men det som SIE-filen inte visar av postens förändring är ${formatCurrency(post.unexplained_exact)}. De används inte förrän de summerar till det på mindre än en krona när.`,
          remediation: `Ändra raderna ${where}.`,
        },
      ]
    }
    if (!post.stated && !statedEquityRowsTie(post, undefined)) {
      return [
        {
          code: PREVIOUS_YEAR_EQUITY_UNSTATED_CODE,
          message: `${post.label} (${year.name}): ${formatKr(post.unexplained)} av årets förändring framgår inte av SIE-filen, som bara har årets saldon, och visas som Övriga förändringar.`,
          remediation: `Ange vad förändringen bestod av, till exempel utdelning, aktieägartillskott eller nyemission, ${where}.`,
        },
      ]
    }
    return []
  })
}

// ─── Presentation ──────────────────────────────────────────────────────────

export interface EquityTableRow {
  key: 'opening' | 'opening_adjustments' | 'adjusted_opening' | 'closing' | EquityMovementKind
  label: string
  /** One cell per column, then the total. None on a heading. */
  cells: number[]
  total: number
  is_total: boolean
  /** A heading without figures: K3's Justering av ingående balans. */
  is_heading?: true
}

export interface EquityTable {
  year: string
  columns: Array<{ concept: string; label: string }>
  rows: EquityTableRow[]
}

/**
 * The year as a table: one column per post that holds anything, rows from
 * the opening balance through each kind to the closing balance. Shared by
 * the K2 and K3 PDFs and the in-app preview so they cannot differ; the row
 * labels are the regelverk's (equityMovementLabel, equityBalanceLabel), the
 * general ones when the specification names none (row_labels). A K3 year
 * with an opening adjustment prints it under Justering av ingående balans,
 * then Justerad ingående balans, before the year's changes
 * (K3_OPENING_ADJUSTMENT_KINDS).
 */
export function equitySpecificationTable(year: EquitySpecificationYear, rowLabels?: EquityRowLabels): EquityTable {
  const columns = year.posts.map((post) => ({ concept: post.concept, label: post.label }))
  const rows: EquityTableRow[] = [
    {
      key: 'opening',
      label: equityBalanceLabel('opening', rowLabels),
      cells: year.posts.map((post) => post.opening),
      total: year.totals.opening,
      is_total: true,
    },
  ]
  const movementRow = (kind: EquityMovementKind): EquityTableRow[] => {
    const total = year.totals.movements[kind]
    const cells = year.posts.map((post) => post.movements[kind] ?? 0)
    if (total === undefined && cells.every((cell) => isZeroOre(cell))) return []
    return [{ key: kind, label: equityMovementLabel(kind, rowLabels), cells, total: total ?? 0, is_total: false }]
  }
  const adjustmentKinds = equityOpeningAdjustmentKinds(rowLabels)
  const adjustments = adjustmentKinds.flatMap(movementRow)
  if (adjustments.length > 0) {
    rows.push(
      { key: 'opening_adjustments', label: K3_OPENING_ADJUSTMENT_ROWS.heading, cells: [], total: 0, is_total: false, is_heading: true },
      ...adjustments,
      {
        key: 'adjusted_opening',
        label: K3_OPENING_ADJUSTMENT_ROWS.adjusted,
        cells: year.posts.map((post) => adjustedOpeningBalance(post.opening, post.movements)),
        total: adjustedOpeningBalance(year.totals.opening, year.totals.movements),
        is_total: true,
      },
    )
  }
  for (const info of EQUITY_MOVEMENT_KINDS) {
    if (!adjustmentKinds.includes(info.kind)) rows.push(...movementRow(info.kind))
  }
  rows.push({
    key: 'closing',
    label: equityBalanceLabel('closing', rowLabels),
    cells: year.posts.map((post) => post.closing),
    total: year.totals.closing,
    is_total: true,
  })
  return { year: year.name, columns, rows }
}

/**
 * The uppskrivningsfond's year as its K2 note prints it (ÅRL 5 kap. 11 §
 * 1-3): what it opens on, what was set aside to it and what was taken from it
 * on each row of the table, and what it closes on. What a row holds beside
 * its verifikat (the difference to an opening the person stated) is an amount
 * of its own, but for the krona the table rounds by.
 */
export function revaluationReserveYear({ current, row_labels }: EquitySpecification): Array<{ label: string; amount: number }> {
  const fund = current.posts.find((post) => post.concept === 'Uppskrivningsfond')
  return [
    { label: equityBalanceLabel('opening', row_labels), amount: fund?.opening ?? 0 },
    ...EQUITY_MOVEMENT_KINDS.flatMap(({ kind }) => {
      const booked = current.revaluation_reserve_moves?.[kind]
      const amounts = [Math.round(booked?.set_aside ?? 0), Math.round(booked?.taken ?? 0)].filter((amount) => amount !== 0)
      const rest = (fund?.movements[kind] ?? 0) - amounts.reduce((sum, amount) => sum + amount, 0)
      if (amounts.length > 0 && Math.abs(rest) <= 1) amounts[0] += rest
      else if (rest !== 0) amounts.push(rest)
      return amounts.map((amount) => ({ label: equityMovementLabel(kind, row_labels), amount }))
    }),
    { label: equityBalanceLabel('closing', row_labels), amount: fund?.closing ?? 0 },
  ]
}

/**
 * The specification as a K2 report stores it. What it says for the note on
 * the uppskrivningsfond alone is in the note when the year owes one
 * (disclosures/k2.ts); a report that owes none is stored as it always was.
 */
export function withoutRevaluationFacts(specification: EquitySpecification): EquitySpecification {
  const stored = (year: EquitySpecificationYear): EquitySpecificationYear => {
    const kept = { ...year }
    delete kept.revaluation_set_aside
    delete kept.revaluation_reserve_moves
    return kept
  }
  return { ...specification, current: stored(specification.current), previous: specification.previous && stored(specification.previous) }
}

/**
 * The input of the K2 iXBRL document's collapsed equity table (types
 * EgetKapitalForandring), from the specification instead of balance
 * residuals. The document prints the specification per post where it can
 * (ixbrl/document/equity-table.ts); this table stays for an input that
 * cannot (k2-document.ts says which). It has columns
 * for Aktiekapital, Balanserat resultat and Årets resultat (the rest in one
 * untagged "Övriga poster" column) and rows for balansering, utdelning,
 * nyemission (the change in aktiekapital), an untagged "Övrig förändring" of
 * balanserat resultat and årets resultat:
 *   - balanserasINyRakning: everything that left Årets resultat other than
 *     the year's own result (last year's result disposed);
 *   - utdelning: the dividends of the year, as a positive amount;
 *   - ovrigForandringBalanserat: what else moved balanserat resultat
 *     (tillskott, omföringar, corrections), never called a dividend;
 *   - aretsResultatRorelse: the year's result.
 * IB is last year's closing as the balance sheet's comparison column shows
 * it (the iXBRL tags both with the same balans1 facts, which must be equal,
 * TA §2.7.3); without a comparison year it is this year's opening from the
 * trial balance, so a first year in Accounted with an imported IB no longer
 * reads its whole share capital as a nyemission. Balansering is what closes
 * the Årets resultat column, so that column ties even when the books break
 * balanskontinuitet (the specification warns about that separately).
 */
export function k2EquityTableInput(spec: EquitySpecification): EgetKapitalForandring {
  const year = spec.current
  const previous = spec.previous
  const post = (concept: string) => year.posts.find((p) => p.concept === concept)
  const ib = (concept: string) =>
    previous
      ? previous.posts.find((p) => p.concept === concept)?.closing ?? 0
      : post(concept)?.opening ?? 0
  const ibUb = (concept: string) => ({ ib: ib(concept), ub: post(concept)?.closing ?? 0 })
  const aktiekapital = ibUb('Aktiekapital')
  const balanserat = ibUb(RETAINED_CONCEPT)
  const aretsRes = ibUb(RESULT_CONCEPT)
  const totalt = { ib: previous ? previous.totals.closing : year.totals.opening, ub: year.totals.closing }
  const ovrigaPoster = {
    ib: ore(totalt.ib - aktiekapital.ib - balanserat.ib - aretsRes.ib),
    ub: ore(totalt.ub - aktiekapital.ub - balanserat.ub - aretsRes.ub),
  }
  const aretsResultatRorelse = ore(post(RESULT_CONCEPT)?.movements.arets_resultat ?? 0)
  const balanserasINyRakning = ore(aretsRes.ib - aretsRes.ub + aretsResultatRorelse)
  const utdelning = ore(-(year.totals.movements.utdelning ?? 0))
  const ovrigForandringBalanserat = ore(balanserat.ub - balanserat.ib - balanserasINyRakning + utdelning)
  return {
    aktiekapital,
    balanseratResultat: balanserat,
    aretsResultat: aretsRes,
    totalt,
    ovrigaPoster,
    balanserasINyRakning,
    utdelning,
    forandringAktiekapital: ore(aktiekapital.ub - aktiekapital.ib),
    ovrigForandringBalanserat,
    aretsResultatRorelse,
  }
}

// ─── Loading ───────────────────────────────────────────────────────────────

export interface EquityPeriodRef {
  id: string
  name: string
  period_start: string
  period_end: string
  opening_balance_entry_id: string | null
}

function voucherLabel(series: string | null | undefined, number: number | null | undefined): string | null {
  if (number === null || number === undefined) return null
  return `${series ?? ''}${number}`
}

/**
 * The year's posted (and reversed, with their storno) verifikat that touch
 * an equity account, each with every line, the ingående balans verifikat
 * left out as the trial balance leaves it out.
 */
export async function loadEquityEntries(
  supabase: SupabaseClient,
  companyId: string,
  period: EquityPeriodRef,
  accounts: readonly string[],
): Promise<EquityEntry[]> {
  const viaRpc = await fetchEntriesWithAccountLines(supabase, companyId, {
    start: period.period_start,
    end: period.period_end,
    accounts,
    statuses: ['posted', 'reversed'],
    allLines: true,
  })
  if (viaRpc) {
    return viaRpc
      .filter((entry) => entry.id !== period.opening_balance_entry_id)
      .map((entry) => ({
        id: entry.id,
        voucher: voucherLabel(entry.voucher_series, entry.voucher_number),
        entry_date: entry.entry_date,
        description: entry.description ?? null,
        source_type: entry.source_type,
        reverses_id: entry.reverses_id,
        lines: entry.lines.map((line) => ({
          account_number: line.account_number,
          debit: Number(line.debit_amount) || 0,
          credit: Number(line.credit_amount) || 0,
        })),
      }))
  }
  // The deploy window before get_entries_with_account_lines exists: the paged read.
  type Line = {
    journal_entry_id: string
    account_number: string
    debit_amount: number | null
    credit_amount: number | null
    journal_entries: {
      id: string
      voucher_series: string | null
      voucher_number: number | null
      entry_date: string
      description: string | null
      source_type: string | null
      reverses_id: string | null
    }
  }
  const lines = await fetchEntryLines<Line>({
    supabase,
    entryColumns: 'id, voucher_series, voucher_number, entry_date, description, source_type, reverses_id',
    lineColumns: 'journal_entry_id, account_number, debit_amount, credit_amount',
    filterEntries: (query) =>
      query
        .eq('company_id', companyId)
        .gte('entry_date', period.period_start)
        .lte('entry_date', period.period_end)
        .in('status', ['posted', 'reversed']),
  })
  const accountSet = new Set(accounts)
  const byEntry = new Map<string, EquityEntry>()
  for (const line of lines) {
    const parent = line.journal_entries
    if (!parent || parent.id === period.opening_balance_entry_id) continue
    let entry = byEntry.get(parent.id)
    if (!entry) {
      entry = {
        id: parent.id,
        voucher: voucherLabel(parent.voucher_series, parent.voucher_number),
        entry_date: parent.entry_date,
        description: parent.description,
        source_type: parent.source_type,
        reverses_id: parent.reverses_id,
        lines: [],
      }
      byEntry.set(parent.id, entry)
    }
    entry.lines.push({
      account_number: line.account_number,
      debit: Number(line.debit_amount) || 0,
      credit: Number(line.credit_amount) || 0,
    })
  }
  return [...byEntry.values()].filter((entry) => entry.lines.some((line) => accountSet.has(line.account_number)))
}

export interface ReportEquityYear {
  period: { id: string; name: string; period_start: string; period_end: string }
  /** The year's FULL trial balance (generateTrialBalance rows, opening balances included). */
  tbRows: EquityYearInput['tbRows']
  /** The year came in as an SIE balance file (balance-file-year.ts). */
  balanceFile?: BalanceFileYearInput
  /** The company's first räkenskapsår (EquityYearInput.firstYear). */
  firstYear?: boolean
  /** The year's verifikat as the report reads them beside tbRows (result-before-disposition.ts). As booked when absent. */
  readEntries?: (entries: EquityEntry[]) => EquityEntry[]
}

/**
 * The specification for an årsredovisning: reads the verifikat of the year
 * (and of the comparison year) that touch equity and builds both years
 * against the balance sheet the report presents. The ingående balans
 * verifikat of each year is left out, as the trial balance leaves it out.
 */
export async function loadEquitySpecification(
  supabase: SupabaseClient,
  companyId: string,
  input: {
    posts: readonly EquityPostDefinition[]
    current: ReportEquityYear
    previous: ReportEquityYear | null
    balanceSheet: EquityBalanceSheet
    currentYearDerived?: boolean
    overrides?: EquityMovementOverrides
    /** The kind the books record for a verifikat, if any (EquityEntry.recorded_kind). */
    recordedKind?: (entry: EquityEntry) => EquityMovementKind | undefined
    placement?: EquitySpecification['placement']
    rowLabels?: EquitySpecification['row_labels']
    comment?: string | null
    previousYearMovements?: PreviousYearEquityMovements
    comparisonStated?: BuildEquitySpecificationInput['comparisonStated']
  },
): Promise<EquitySpecification> {
  const accounts = equityAccountNumbers(input.posts)
  const years = [input.current, ...(input.previous ? [input.previous] : [])]
  const { data: obRows, error: obError } = await supabase
    .from('fiscal_periods')
    .select('id, opening_balance_entry_id')
    .eq('company_id', companyId)
    .in('id', years.map((year) => year.period.id))
  if (obError) throw new Error(`Failed to load the fiscal years' opening balance entries: ${obError.message}`)
  const obByPeriod = new Map(
    ((obRows ?? []) as Array<{ id: string; opening_balance_entry_id: string | null }>).map((row) => [
      row.id,
      row.opening_balance_entry_id,
    ]),
  )
  const [currentEntries, previousEntries] = await Promise.all(
    years.map((year) =>
      loadEquityEntries(
        supabase,
        companyId,
        { ...year.period, opening_balance_entry_id: obByPeriod.get(year.period.id) ?? null },
        accounts,
      ),
    ),
  )
  const toInput = (year: ReportEquityYear, entries: EquityEntry[]): EquityYearInput => ({
    fiscal_period_id: year.period.id,
    name: year.period.name,
    period_start: year.period.period_start,
    period_end: year.period.period_end,
    tbRows: year.tbRows,
    entries: (year.readEntries?.(entries) ?? entries).map((entry) => {
      const recorded = entry.recorded_kind ?? input.recordedKind?.(entry)
      return recorded ? { ...entry, recorded_kind: recorded } : entry
    }),
    ...(year.balanceFile ? { balanceFile: year.balanceFile } : {}),
    ...(year.firstYear ? { firstYear: true } : {}),
  })
  return buildEquitySpecification({
    posts: input.posts,
    current: toInput(input.current, currentEntries),
    previous: input.previous ? toInput(input.previous, previousEntries ?? []) : null,
    balanceSheet: input.balanceSheet,
    currentYearDerived: input.currentYearDerived,
    overrides: input.overrides,
    placement: input.placement,
    rowLabels: input.rowLabels,
    comment: input.comment,
    previousYearMovements: input.previousYearMovements,
    ...(input.comparisonStated ? { comparisonStated: input.comparisonStated } : {}),
  })
}
