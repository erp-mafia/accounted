/**
 * The K3 statements: K3's own posts, laid over the K2 risbs mapping.
 *
 * The K2 mapper (lib/bokslut/ixbrl/k2-mapper.ts) folds several balances into
 * the nearest K2 post. K3 requires them as posts of their own:
 *   - uppskjuten skattefordran (BAS 1370), aktuell skattefordran (1640 and an
 *     overpaid 25xx) and uppskjuten skatteskuld (2240) "som egna poster"
 *     (K3 4.3 kommentar, 29.6, 29.20);
 *   - balanserade utgifter för utvecklingsarbeten och liknande arbeten
 *     (1010-1019), fond för utvecklingsutgifter (2089) and fond för verkligt
 *     värde (2096), posts of ÅRL bilaga 1 that K2 does not use;
 *   - övriga avsättningar för skatter (2250), the rest of "Avsättningar för
 *     skatter" (ÅRL bilaga 1, C 2);
 *   - färdiga varor (145x) and handelsvaror (146x), the two halves of ÅRL
 *     bilaga 1's "Färdiga varor och handelsvaror" (C I 3), and ersättningsfonder
 *     (216x) under the obeskattade reserver: K3 element list rev 2026-08-31,
 *     sheet Balansräkning, rows 37-38 and 85;
 *   - förändring av ersättningsfonder (886x) among the bokslutsdispositioner,
 *     the same list's sheet Kostnadsslagsindelad resultaträkning, row 44.
 *
 * Each new post is carved out of the K2 post that held it: its amount (whole
 * kronor, from the trial balance) moves from the K2 concept to its own, so
 * every subtotal and the balance sheet total stay exactly the mapper's. The
 * K2 mapping itself is never changed, so the K2 document and the K2 iXBRL
 * are unaffected: only a K3 report runs through here. The sums the K3 form
 * prints of its own (K3Subtotals) are added to the mapper's totals.
 *
 * Concept keys are the K3 taxonomy names (se-gen-base 2021-10-31: K3 risbs),
 * so the K3 iXBRL (P3) tags them as they stand, including the taxonomy's own
 * spelling AktuellSkattefodran.
 */
import { roundOre, sumOre } from '@/lib/money'
import type { K3Subtotals } from '@/lib/bokslut/ixbrl/document/statements'
import type { ConceptAmount, ConceptAmounts } from '@/lib/bokslut/ixbrl/types'
import { k2BrPostForAccount, type K2LegalForm, type K2MappingResult, type TrialBalanceRowLike } from '@/lib/bokslut/ixbrl/k2-mapper'
import { SIGN_RECLASSIFICATION_RULES, selectReclassifiedAccounts } from '@/lib/reports/sign-reclassification'
import { k2EquityPosts, type EquityPostDefinition } from './equity-specification'

export type K3Presentation = 'k3'

/** A K2 mapping presented with K3's own posts (statement-rows reads `presentation`) and sums. */
export type K3MappingResult = K2MappingResult & {
  presentation: K3Presentation
  totals: K2MappingResult['totals'] & K3Subtotals
}

interface Range {
  start: string
  end: string
}

/** One K3 post carved out of a K2 post. */
export interface K3Split {
  concept: string
  /** The K2 concept the balance sits in today. */
  from: string
  orientation: 'debit' | 'credit'
  ranges: readonly Range[]
}

/** The K3 posts that come straight from BAS ranges, in balance sheet order. */
export const K3_SPLITS: readonly K3Split[] = [
  {
    concept: 'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten',
    from: 'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter',
    orientation: 'debit',
    ranges: [{ start: '1010', end: '1019' }],
  },
  {
    concept: 'UppskjutenSkattefordran',
    from: 'AndraLangfristigaFordringar',
    orientation: 'debit',
    ranges: [{ start: '1370', end: '1379' }],
  },
  {
    concept: 'LagerFardigaVaror',
    from: 'LagerFardigaVarorHandelsvaror',
    orientation: 'debit',
    ranges: [{ start: '1450', end: '1459' }],
  },
  {
    concept: 'LagerHandelsvaror',
    from: 'LagerFardigaVarorHandelsvaror',
    orientation: 'debit',
    ranges: [{ start: '1460', end: '1469' }],
  },
  {
    concept: 'FondUtvecklingsutgifter',
    from: 'Reservfond',
    orientation: 'credit',
    ranges: [{ start: '2089', end: '2089' }],
  },
  {
    concept: 'FondVerkligtVarde',
    from: 'BalanseratResultat',
    orientation: 'credit',
    ranges: [{ start: '2096', end: '2096' }],
  },
  {
    concept: 'Ersattningsfonder',
    from: 'OvrigaObeskattadeReserver',
    orientation: 'credit',
    ranges: [{ start: '2160', end: '2169' }],
  },
  {
    concept: 'UppskjutenSkatteskuld',
    from: 'OvrigaAvsattningar',
    orientation: 'credit',
    ranges: [{ start: '2240', end: '2249' }],
  },
  {
    concept: 'AvsattningarOvrigSkatt',
    from: 'OvrigaAvsattningar',
    orientation: 'credit',
    ranges: [{ start: '2250', end: '2259' }],
  },
]

/**
 * The K2 posts K3 divides wholly into posts of its own: färdiga varor and
 * handelsvaror between them hold every account of the K2 post (1450-1469).
 */
const K3_DIVIDED_POSTS: readonly string[] = ['LagerFardigaVarorHandelsvaror']

/** The K3 income statement posts that come straight from BAS ranges (pre-closing trial balance). */
export const K3_RR_SPLITS: readonly K3Split[] = [
  {
    concept: 'ForandringErsattningsfond',
    from: 'OvrigaBokslutsdispositioner',
    orientation: 'credit',
    ranges: [{ start: '8860', end: '8869' }],
  },
]

/**
 * The posts each of K3's own sums adds, as the K3 lists print them under it
 * (ixbrl/document/statements.ts, K3Subtotals): ÅRL bilaga 1 C 1 and D 2.
 */
export const K3_SUBTOTAL_POSTS: Readonly<Record<keyof K3Subtotals, readonly string[]>> = {
  avsattningarPensioner: ['AvsattningarPensionerLiknandeForpliktelserEnligtLag', 'OvrigaAvsattningarPensionerLiknandeForpliktelser'],
  skulderKreditinstitutLangfristiga: ['CheckrakningskreditLangfristig', 'OvrigaLangfristigaSkulderKreditinstitut'],
  skulderKreditinstitutKortfristiga: ['CheckrakningskreditKortfristig', 'OvrigaKortfristigaSkulderKreditinstitut'],
}

/** Aktuell skattefordran: BAS 1640-1649 with a debit balance. */
const CURRENT_TAX_RECEIVABLE_RANGES: readonly Range[] = [{ start: '1640', end: '1649' }]
export const CURRENT_TAX_RECEIVABLE_CONCEPT = 'AktuellSkattefodran'

function inRanges(account: string, ranges: readonly Range[]): boolean {
  return ranges.some((range) => account >= range.start && account <= range.end)
}

/**
 * The K3 balance sheet post of a BAS account: the post K3 carves out for it
 * (K3_SPLITS), else the K2 post that holds it. Null when no post covers it.
 */
export function k3BrPostForAccount(account: string, legalForm: K2LegalForm): string | null {
  return K3_SPLITS.find((split) => inRanges(account, split.ranges))?.concept ?? k2BrPostForAccount(account, legalForm)
}

/** The K3 income statement post K3 carves a BAS account into (K3_RR_SPLITS); null when it stays in its K2 post. */
export function k3RrPostForAccount(account: string): string | null {
  return K3_RR_SPLITS.find((split) => inRanges(account, split.ranges))?.concept ?? null
}

function net(row: TrialBalanceRowLike): number {
  return roundOre((row.closing_debit || 0) - (row.closing_credit || 0))
}

/** Whole kronor, as the mapper presents every post; -0 read as 0. */
function whole(amount: number): number {
  const rounded = Math.round(roundOre(amount))
  return rounded === 0 ? 0 : rounded
}

function splitAmount(rows: readonly TrialBalanceRowLike[], split: K3Split): number {
  const debitNet = sumOre(rows.filter((row) => inRanges(row.account_number, split.ranges)).map(net))
  return whole(split.orientation === 'debit' ? debitNet : -debitNet)
}

/**
 * The current tax receivable: 1640-1649 accounts in debit, plus the 25xx
 * skatteskulder when they net to a debit (the mapper moves that net to Övriga
 * fordringar: lib/reports/sign-reclassification.ts, tax_liability_debit_to_receivable).
 */
function currentTaxReceivable(rows: readonly TrialBalanceRowLike[]): number {
  const receivables = sumOre(
    rows.filter((row) => inRanges(row.account_number, CURRENT_TAX_RECEIVABLE_RANGES)).map(net).filter((n) => n > 0),
  )
  const rule = SIGN_RECLASSIFICATION_RULES.find((r) => r.id === 'tax_liability_debit_to_receivable')
  let overpaid = 0
  if (rule) {
    const balances = new Map(rows.map((row) => [row.account_number, net(row)]))
    const moved = new Set(selectReclassifiedAccounts(rule, balances))
    overpaid = sumOre(rows.filter((row) => moved.has(row.account_number)).map(net))
  }
  return whole(receivables + overpaid)
}

function move(amounts: ConceptAmounts, from: string, to: string, field: 'current' | 'previous', amount: number) {
  if (amount === 0) return
  const source: ConceptAmount = amounts[from] ?? { current: 0, previous: null }
  const target: ConceptAmount = amounts[to] ?? { current: 0, previous: null }
  amounts[from] = { ...source, [field]: (source[field] ?? 0) - amount }
  amounts[to] = { ...target, [field]: (target[field] ?? 0) + amount }
}

/**
 * A K2 post divided wholly into K3 posts (K3_DIVIDED_POSTS): each part takes
 * its accounts' whole kronor, and the K2 post's rounding beyond them (a krona
 * per part at most) goes to the largest part, so nothing is left of the K2
 * post. A part with a sign other than the K2 post's cannot be told apart
 * from it: the post then stays whole, as K2 presents it.
 */
function divide(br: ConceptAmounts, from: string, rows: readonly TrialBalanceRowLike[], field: 'current' | 'previous') {
  const total = br[from]?.[field] ?? 0
  const parts = K3_SPLITS.filter((split) => split.from === from)
  const amounts = parts.map((part) => splitAmount(rows, part))
  if (amounts.every((amount) => amount === 0)) return
  if (amounts.some((amount) => amount !== 0 && Math.sign(amount) !== Math.sign(total))) return
  const residual = total - amounts.reduce((sum, amount) => sum + amount, 0)
  if (Math.abs(residual) > parts.length) return
  const largest = amounts.reduce((best, amount, index) => (Math.abs(amount) > Math.abs(amounts[best]) ? index : best), 0)
  amounts[largest] += residual
  parts.forEach((part, index) => move(br, from, part.concept, field, amounts[index]))
}

/** K3's own sums (K3Subtotals) of the presented balance sheet. */
function k3Subtotals(br: ConceptAmounts, hasPrevious: boolean): K3Subtotals {
  const sum = (concepts: readonly string[]): ConceptAmount => ({
    current: concepts.reduce((total, concept) => total + (br[concept]?.current ?? 0), 0),
    previous: hasPrevious ? concepts.reduce((total, concept) => total + (br[concept]?.previous ?? 0), 0) : null,
  })
  return {
    avsattningarPensioner: sum(K3_SUBTOTAL_POSTS.avsattningarPensioner),
    skulderKreditinstitutLangfristiga: sum(K3_SUBTOTAL_POSTS.skulderKreditinstitutLangfristiga),
    skulderKreditinstitutKortfristiga: sum(K3_SUBTOTAL_POSTS.skulderKreditinstitutKortfristiga),
  }
}

/** The trial balances of one year, as the mapper reads them (TrialBalancePair). */
interface YearTrialBalances {
  /** The FULL trial balance the balance sheet was mapped from. */
  full: readonly TrialBalanceRowLike[]
  /** The pre-closing trial balance the income statement was mapped from. */
  preClosing: readonly TrialBalanceRowLike[]
}

/**
 * The K2 mapping with K3's own posts. `current` and `previous` are the trial
 * balances the mapping was built from (previous null without a comparison
 * year). Totals are unchanged by construction; a balance sheet split that
 * cannot come out of its K2 post (the post holds less than the split, which
 * only a sign reclassification could cause) is left in place.
 */
export function toK3Presentation(
  mapping: K2MappingResult,
  current: YearTrialBalances,
  previous: YearTrialBalances | null,
): K3MappingResult {
  const copy = (amounts: ConceptAmounts): ConceptAmounts =>
    Object.fromEntries(Object.entries(amounts).map(([concept, amount]) => [concept, { ...amount }]))
  const br = copy(mapping.br)
  const rr = copy(mapping.rr)
  const hasPrevious = mapping.totals.tillgangar.previous !== null
  const years: Array<['current' | 'previous', YearTrialBalances]> = [['current', current]]
  if (previous && hasPrevious) years.push(['previous', previous])
  for (const split of K3_SPLITS) {
    br[split.concept] = { current: 0, previous: hasPrevious ? 0 : null }
  }
  br[CURRENT_TAX_RECEIVABLE_CONCEPT] = { current: 0, previous: hasPrevious ? 0 : null }
  for (const split of K3_RR_SPLITS) {
    rr[split.concept] = { current: 0, previous: hasPrevious ? 0 : null }
  }
  for (const [field, year] of years) {
    for (const split of K3_SPLITS) {
      if (K3_DIVIDED_POSTS.includes(split.from)) continue
      const amount = splitAmount(year.full, split)
      const available = br[split.from]?.[field] ?? 0
      // Only what the K2 post actually holds moves (same sign, not more).
      if (amount === 0 || Math.sign(amount) !== Math.sign(available) || Math.abs(amount) > Math.abs(available)) continue
      move(br, split.from, split.concept, field, amount)
    }
    for (const from of K3_DIVIDED_POSTS) divide(br, from, year.full, field)
    const tax = currentTaxReceivable(year.full)
    const available = br['OvrigaFordringarKortfristiga']?.[field] ?? 0
    if (tax > 0 && available >= tax) move(br, 'OvrigaFordringarKortfristiga', CURRENT_TAX_RECEIVABLE_CONCEPT, field, tax)
    // The income statement has no sign reclassification (the mapper's are
    // the balance sheet's), so an income statement split always moves whole.
    for (const split of K3_RR_SPLITS) move(rr, split.from, split.concept, field, splitAmount(year.preClosing, split))
  }
  // The K2 nudge to review 2089 under Reservfond does not apply: K3 shows it as its own post.
  const warnings = mapping.warnings.filter((warning) => !warning.startsWith('Fond för utvecklingsutgifter (2089)'))
  return {
    ...mapping,
    rr,
    br,
    totals: { ...mapping.totals, ...k3Subtotals(br, hasPrevious) },
    warnings,
    presentation: 'k3',
  }
}

/**
 * The equity posts of the K3 balance sheet: the K2 posts with fond för
 * utvecklingsutgifter (2089, bound) and fond för verkligt värde (2096, free)
 * as posts of their own, in ÅRL bilaga 1 order. The equity specification
 * (equity-specification.ts) runs on this list for a K3 report, so its
 * closing per post ties to toK3Presentation's balance sheet.
 */
export function k3EquityPosts(legalForm: K2LegalForm): EquityPostDefinition[] {
  const posts: EquityPostDefinition[] = []
  const withoutRange = (post: EquityPostDefinition, account: string): EquityPostDefinition => ({
    ...post,
    ranges: post.ranges.flatMap((range) => {
      if (account < range.start || account > range.end) return [range]
      const out: Range[] = []
      if (range.start < account) out.push({ start: range.start, end: String(Number(account) - 1) })
      if (account < range.end) out.push({ start: String(Number(account) + 1), end: range.end })
      return out
    }),
  })
  for (const post of k2EquityPosts(legalForm)) {
    if (post.concept === 'Reservfond') {
      posts.push(withoutRange(post, '2089'))
      posts.push({ concept: 'FondUtvecklingsutgifter', label: 'Fond för utvecklingsutgifter', bound: true, ranges: [{ start: '2089', end: '2089' }] })
      continue
    }
    if (post.concept === 'BalanseratResultat') {
      posts.push({ concept: 'FondVerkligtVarde', label: 'Fond för verkligt värde', bound: false, ranges: [{ start: '2096', end: '2096' }] })
      posts.push(withoutRange(post, '2096'))
      continue
    }
    posts.push(post)
  }
  return posts
}
