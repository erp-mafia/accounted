/**
 * The K2 note on immateriella and materiella anläggningstillgångar (ÅRL 5
 * kap. 8 §, BFNAR 2016:10 punkt 18.10) as data: one table per balance sheet
 * post, each a set of blocks (anskaffningsvärden, avskrivningar,
 * nedskrivningar) that roll the year forward from the opening to the closing
 * balance. Both documents print these rows: the PDF as text (the note body),
 * the iXBRL as a table with every figure tagged
 * (ixbrl/document/fixed-asset-note.ts).
 *
 * The rows, their labels and their order are the K2 taxonomy's (se-gen-base,
 * the note of each post in the element list of version 2024-09-12), which
 * Bokföringsnämnden's example 18 c and Bolagsverket's test criteria follow.
 * A row's amount is positive in the direction the taxonomy's standard label
 * names ("Ökning ...", "Minskning ...", "Periodens avskrivningar"); `effect`
 * says what that does to the block's balance.
 *
 * Every figure has one source:
 *   - the anläggningsregister (anlaggningstillgangar-note.ts), per post:
 *     the opening balances, the year's new assets on the row of how they
 *     came in (Asset.acquisition_type: Inköp, Rörelseförvärv, Fusion,
 *     Omklassificeringar), försäljningar/utrangeringar, the year's
 *     avskrivningar and nedskrivningar. The avskrivningar an asset carried
 *     when it came in by fusion or omklassificering (its opening amount) are
 *     the Fusion and Omklassificeringar rows of the avskrivningar block, so
 *     next year's opening balance holds them without anyone restating them;
 *   - the ledger's write-down accounts, for what they hold beyond the
 *     register (a nedskrivning booked by hand, taken over, or from before
 *     Accounted): the table of a post shows every nedskrivning of the post,
 *     so its opening balance is last year's closing whatever the source;
 *   - the rows neither can tell apart (FIXED_ASSET_STATED_ROWS), which the
 *     user states for the year (arsredovisning_narratives.fixed_asset_note_rows):
 *     omräkningsdifferenser, and which part of what the write-down accounts
 *     moved beyond the register came by fusion, försäljning or utrangering,
 *     omklassificering or omräkning instead of being the year's nedskrivning
 *     or återföring. An omräkningsdifferens stays in the post's balances
 *     until a later row takes it out, so a year opens with what the years
 *     before it stated (carriedFromEarlierYears).
 *
 * The note must tie to the books post by post, at the end of the year and at
 * its start (fixedAssetPostTieOut): build-data checks it, and a stated row
 * that breaks a tie blocks the document.
 *
 * A K3 report builds the same tables over K3's posts
 * (K3_FIXED_ASSET_NOTE_POSTS): ÅRL 5 kap. 8 § asks the same roll-forward of
 * every post, and the K3 element list (2021-10-31 rev 2026-08-31, Noter)
 * defines each post's note with these rows, the same se-gen-base concepts,
 * beside uppskrivningar and offentliga bidrag, which the register does not
 * hold. The uppskrivningar are a block of a K3 note that the user states row
 * by row (FIXED_ASSET_REVALUATION_ROWS).
 *
 * Not here: offentliga bidrag, uppskrivningar in a K2 note (K2 allows them
 * on byggnader och mark only), and the posts whose note has other rows
 * (pågående nyanläggningar and förskott). A register asset booked on an
 * account of such a post still gets a table, under the post's name and
 * untagged: its rows are not that post's rows in the taxonomy.
 */
import { roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { roundOre, sumOre } from '@/lib/money'
import {
  buildRollforward,
  CATEGORY_LABELS,
  emptyRollforward,
  type AnlaggningAsset,
  type CategoryRollforward,
} from './anlaggningstillgangar-note'
import type { NoteDepreciation } from './ledger-fixed-asset-notes'
import { formatNoteKronor, formatPdfKronor } from './pdf-format'

export type FixedAssetBlockKey = 'cost' | 'depreciation' | 'revaluation' | 'impairment'

/**
 * The balance sheet posts whose note the K2 taxonomy defines with these
 * rows, in balance sheet order. A stated row names one of them.
 */
export const K2_FIXED_ASSET_NOTE_POSTS = [
  'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter',
  'HyresratterLiknandeRattigheter',
  'Goodwill',
  'ByggnaderMark',
  'MaskinerAndraTekniskaAnlaggningar',
  'InventarierVerktygInstallationer',
  'ForbattringsutgifterAnnansFastighet',
  'OvrigaMateriellaAnlaggningstillgangar',
] as const

export type K2FixedAssetNotePost = (typeof K2_FIXED_ASSET_NOTE_POSTS)[number]

/**
 * The posts whose note the K3 taxonomy defines with these rows, in K3's
 * balance sheet order: the K2 posts and balanserade utgifter för
 * utvecklingsarbeten och liknande arbeten (BAS 1010-1019), a post of ÅRL
 * bilaga 1 that K2 does not use (K3 element list 2021-10-31 rev 2026-08-31,
 * Noter: NotBalanseradeUtgifterUtvecklingsarbetenLiknadeArbeten). A stated
 * row of a K3 year names one of them.
 */
export const K3_FIXED_ASSET_NOTE_POSTS = [
  'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten',
  ...K2_FIXED_ASSET_NOTE_POSTS,
] as const

export type FixedAssetNotePost = (typeof K3_FIXED_ASSET_NOTE_POSTS)[number]

/**
 * Goodwill arises in a rörelseförvärv, never by a purchase of its own: the
 * taxonomy has no Inköp row for it, so what the register holds as bought
 * prints as Rörelseförvärv.
 */
const NO_PURCHASE_ROW_POST: K2FixedAssetNotePost = 'Goodwill'

/** The post whose note has no uppskrivningar in the K3 taxonomy (element list 2021-10-31 rev 2026-08-31, Noter). */
const NO_REVALUATION_POST: K2FixedAssetNotePost = 'Goodwill'

/**
 * The rows the user states, as `block.row`. Amounts are whole kronor and
 * follow the row's standard label: an omräkningsdifferens of
 * anskaffningsvärden is positive when it raises them ("Ökning (minskning)");
 * one of avskrivningar or nedskrivningar and an omklassificering of
 * nedskrivningar are positive when they lower the accumulated amount
 * ("Minskning (ökning)"). The nedskrivning rows say where a movement on the
 * post's write-down accounts beyond the register came from.
 */
export const FIXED_ASSET_STATED_ROWS = [
  'cost.omrakningsdifferenser',
  'depreciation.omrakningsdifferenser',
  'impairment.fusion',
  'impairment.forsaljningar',
  'impairment.omklassificeringar',
  'impairment.omrakningsdifferenser',
] as const

/**
 * K3 only: the uppskrivningar of a post (ÅRL 4 kap. 6 §, 5 kap. 8 § första
 * stycket 6), which the register does not hold. Positive as the row's
 * standard label names it: fusion, omklassificeringar, the year's
 * uppskrivningar and omräkningsdifferenser raise the accumulated
 * uppskrivningar; what left with an asset sold or scrapped, and the year's
 * nedskrivningar and avskrivningar of the uppskrivet belopp, lower them.
 * `revaluation.ingaende` is no movement: it is what the post's
 * uppskrivningar were at the start of the year beyond what earlier years
 * state here, for an asset written up before the company came to Accounted
 * or while its note did not hold the row.
 *
 * The rows are booked on the post's own accounts, the anskaffningskonto or
 * an account beside it, and never on its write-down accounts, which the note
 * reads on their own. Like an omräkningsdifferens they stay in the post's
 * balances: a year opens with what the years before it stated
 * (carriedFromEarlierYears).
 */
export const FIXED_ASSET_REVALUATION_ROWS = [
  'revaluation.ingaende',
  'revaluation.fusion',
  'revaluation.forsaljningar',
  'revaluation.omklassificeringar',
  'revaluation.arets',
  'revaluation.nedskrivningar',
  'revaluation.avskrivningar',
  'revaluation.omrakningsdifferenser',
] as const

export type FixedAssetRevaluationRow = (typeof FIXED_ASSET_REVALUATION_ROWS)[number]

export type FixedAssetStatedRow = (typeof FIXED_ASSET_STATED_ROWS)[number] | FixedAssetRevaluationRow

export function isFixedAssetRevaluationRow(value: string): value is FixedAssetRevaluationRow {
  return (FIXED_ASSET_REVALUATION_ROWS as readonly string[]).includes(value)
}

/**
 * K2's koncessioner holds BAS 1010-1019 (k2BrPostForAccount): K2 has no post
 * of balanserade utgifter för utvecklingsarbeten (BFNAR 2016:10 punkt 4.7;
 * punkt 10.4 refuses an egenupparbetad immateriell anläggningstillgång),
 * which K3 reports as ÅRL bilaga 1's post B.I.1 on those accounts. Every
 * other K2 post is the same post under K3.
 */
export const K2_KONCESSIONER: K2FixedAssetNotePost = 'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter'

/** The post a split row is stated on: balanserade utgifter för utvecklingsarbeten (K3 only). */
export const K2_KONCESSIONER_SPLIT_POST: FixedAssetNotePost = 'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten'

/**
 * K3 only, on K2_KONCESSIONER_SPLIT_POST: the part of the
 * omräkningsdifferenser stated on koncessioner in all K2 years together
 * that is on 1010-1019, with the sign of those rows. The register places
 * such a row when its assets on koncessioner's accounts were all on one of
 * the two K3 posts that year. Each row stands on its own: stated, it
 * replaces that placement of its amounts for every K2 year
 * (carriedIntoK3Year), so it includes what the register placed, and it
 * holds for the year that states it and the years after, until a later
 * year states it again; 0 is a statement too (k2KoncessionerSplit). A
 * nonzero row with no K2 year's omräkningsdifferens to split is refused
 * (k2KoncessionerSplitWithoutK2Amounts); one that places the amounts wrong
 * shows in each post's tie to its books, or in its parts when its value
 * still ties (fixedAssetGrossOpeningDifferences).
 */
export const K2_KONCESSIONER_SPLIT_ROWS = ['k2.cost.omrakningsdifferenser', 'k2.depreciation.omrakningsdifferenser'] as const

export type K2KoncessionerSplitRow = (typeof K2_KONCESSIONER_SPLIT_ROWS)[number]

export function isK2KoncessionerSplitRow(value: string): value is K2KoncessionerSplitRow {
  return (K2_KONCESSIONER_SPLIT_ROWS as readonly string[]).includes(value)
}

/**
 * The stated rows that take no negative amount, each with what to tell the
 * user. Their standard labels name one direction: nedskrivningar taken over
 * in a fusion can only add (the taxonomy's documentation of the row: "I K2
 * endast ökning av ackumulerade nedskrivningar"), and "Återförda
 * nedskrivningar i samband med försäljningar eller utrangeringar" has no
 * reverse.
 */
const NEVER_NEGATIVE_ROWS: Partial<Record<FixedAssetStatedRow, string>> = {
  'impairment.fusion':
    'Nedskrivningar som övertagits genom fusion kan bara öka de ackumulerade nedskrivningarna: ange ett positivt belopp.',
  'impairment.forsaljningar':
    'Nedskrivningar som lämnat posten genom försäljning eller utrangering anges som ett positivt belopp.',
  'revaluation.ingaende': 'Ingående uppskrivningar kan inte vara negativa: ange ett positivt belopp.',
  'revaluation.forsaljningar':
    'Uppskrivningar som lämnat posten genom försäljning eller utrangering anges som ett positivt belopp.',
  'revaluation.arets': 'Årets uppskrivningar anges som ett positivt belopp.',
  'revaluation.nedskrivningar': 'Årets nedskrivningar på uppskrivet belopp anges som ett positivt belopp.',
  'revaluation.avskrivningar': 'Årets avskrivningar på uppskrivet belopp anges som ett positivt belopp.',
}

/** Why a stated row cannot stand on the post, or null when it can. */
export function statedRowPostIssue(post: string, row: string): string | null {
  return post === NO_REVALUATION_POST && isFixedAssetRevaluationRow(row)
    ? 'Noten för goodwill har inga rader för uppskrivningar.'
    : null
}

/** Why a stated amount cannot stand on its row, or null when it can. */
export function statedRowIssue(row: FixedAssetStatedRow, amount: number): string | null {
  if (!Number.isInteger(amount)) return 'Ange beloppet i hela kronor.'
  if (amount < 0) return NEVER_NEGATIVE_ROWS[row] ?? null
  return null
}

/**
 * The year's stated rows per post (arsredovisning_narratives.fixed_asset_note_rows),
 * and on balanserade utgifter of a K3 year the split rows (K2_KONCESSIONER_SPLIT_ROWS).
 */
export type FixedAssetNoteRows = Partial<
  Record<FixedAssetNotePost, Partial<Record<FixedAssetStatedRow | K2KoncessionerSplitRow, number>>>
>

export interface FixedAssetNoteRow {
  /** `block.row`, stable: the iXBRL concept is resolved from it. */
  key: string
  label: string
  /** Kronor, positive in the direction the taxonomy's standard label names. */
  amount: number
  /** What a positive amount does to the block's balance: 1 raises it, -1 lowers it. */
  effect: 1 | -1
  kind: 'opening' | 'movement' | 'closing'
}

export interface FixedAssetNoteBlock {
  key: FixedAssetBlockKey
  /**
   * Accumulated avskrivningar and nedskrivningar reduce the redovisat värde:
   * their figures print with the opposite sign.
   */
  contra: boolean
  rows: FixedAssetNoteRow[]
}

export interface FixedAssetNoteTable {
  /** The balance sheet post (K2 concept); null when the asset's account is in no post. */
  post: string | null
  label: string
  blocks: FixedAssetNoteBlock[]
  /** Utgående redovisat värde: anskaffningsvärden and uppskrivningar less avskrivningar and nedskrivningar. */
  carrying: number
}

interface RowDef {
  row: string
  label: string
  effect: 1 | -1
}

/**
 * Blocks and rows in print order, labelled with the taxonomy's row labels
 * and with the direction of each row's standard label (both pinned against
 * the registry in ixbrl/__tests__/fixed-asset-note.test.ts).
 */
const BLOCKS: ReadonlyArray<{
  key: FixedAssetBlockKey
  contra: boolean
  opening: string
  closing: string
  rows: readonly RowDef[]
}> = [
  {
    key: 'cost',
    contra: false,
    opening: 'Ingående anskaffningsvärden',
    closing: 'Utgående anskaffningsvärden',
    rows: [
      { row: 'inkop', label: 'Inköp', effect: 1 },
      { row: 'rorelseforvarv', label: 'Rörelseförvärv', effect: 1 },
      { row: 'fusion', label: 'Fusion', effect: 1 },
      { row: 'forsaljningar', label: 'Försäljningar/utrangeringar', effect: -1 },
      { row: 'omklassificeringar', label: 'Omklassificeringar', effect: 1 },
      { row: 'omrakningsdifferenser', label: 'Omräkningsdifferenser', effect: 1 },
    ],
  },
  {
    key: 'depreciation',
    contra: true,
    opening: 'Ingående avskrivningar',
    closing: 'Utgående avskrivningar',
    rows: [
      { row: 'fusion', label: 'Fusion', effect: 1 },
      { row: 'forsaljningar', label: 'Försäljningar/utrangeringar', effect: -1 },
      { row: 'omklassificeringar', label: 'Omklassificeringar', effect: -1 },
      { row: 'arets', label: 'Årets avskrivningar', effect: 1 },
      { row: 'omrakningsdifferenser', label: 'Omräkningsdifferenser', effect: -1 },
    ],
  },
  {
    key: 'revaluation',
    contra: false,
    opening: 'Ingående uppskrivningar',
    closing: 'Utgående uppskrivningar',
    rows: [
      { row: 'fusion', label: 'Fusion', effect: 1 },
      { row: 'forsaljningar', label: 'Försäljningar/utrangeringar', effect: -1 },
      { row: 'omklassificeringar', label: 'Omklassificeringar', effect: 1 },
      { row: 'arets', label: 'Årets uppskrivningar', effect: 1 },
      { row: 'nedskrivningar', label: 'Årets nedskrivningar på uppskrivet belopp', effect: -1 },
      { row: 'avskrivningar', label: 'Årets avskrivningar på uppskrivet belopp', effect: -1 },
      { row: 'omrakningsdifferenser', label: 'Omräkningsdifferenser', effect: 1 },
    ],
  },
  {
    key: 'impairment',
    contra: true,
    opening: 'Ingående nedskrivningar',
    closing: 'Utgående nedskrivningar',
    rows: [
      { row: 'fusion', label: 'Fusion', effect: 1 },
      { row: 'forsaljningar', label: 'Försäljningar/utrangeringar', effect: -1 },
      { row: 'aterforda', label: 'Återförda nedskrivningar', effect: -1 },
      { row: 'omklassificeringar', label: 'Omklassificeringar', effect: -1 },
      { row: 'arets', label: 'Årets nedskrivningar', effect: 1 },
      { row: 'omrakningsdifferenser', label: 'Omräkningsdifferenser', effect: -1 },
    ],
  },
]

/**
 * A row a post's note names otherwise. Balanserade utgifter för
 * utvecklingsarbeten has no Inköp row: what comes onto the post is
 * "Aktiverade utgifter" (K3 element list 2021-10-31 rev 2026-08-31, Noter:
 * BalanseradeUtgifterUtvecklingsarbetenLiknadeArbetenForandringAnskaffningsvardenAktiveradeUtgifter).
 * Byggnader och mark writes "av uppskrivet belopp" on one row where the
 * other posts write "på".
 */
const ROW_LABELS_OF_POST: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'cost.inkop': 'Aktiverade utgifter' },
  ByggnaderMark: { 'revaluation.nedskrivningar': 'Årets nedskrivningar av uppskrivet belopp' },
}

export const FIXED_ASSET_CARRYING_LABEL = 'Redovisat värde'

/** Whether the post's note has these rows: the K2 posts unless a K3 note passes its own. */
function isNotePost(value: string, posts: readonly string[] = K2_FIXED_ASSET_NOTE_POSTS): value is FixedAssetNotePost {
  return posts.includes(value)
}

function isStatedRow(value: string): value is FixedAssetStatedRow {
  return (FIXED_ASSET_STATED_ROWS as readonly string[]).includes(value) || isFixedAssetRevaluationRow(value)
}

/**
 * What the stated uppskrivning rows of a post do to its accumulated
 * uppskrivningar over the year: `opening` is what the year states it opened
 * with, `raised` and `lowered` the year's movements, both positive.
 */
function statedRevaluation(stated: Partial<Record<FixedAssetStatedRow, number>>): {
  opening: number
  raised: number
  lowered: number
} {
  let raised = 0
  let lowered = 0
  for (const row of FIXED_ASSET_REVALUATION_ROWS) {
    if (row === 'revaluation.ingaende') continue
    const effect = effectOf(row) * (stated[row] ?? 0)
    if (effect > 0) raised = roundOre(raised + effect)
    else lowered = roundOre(lowered - effect)
  }
  return { opening: stated['revaluation.ingaende'] ?? 0, raised, lowered }
}

/**
 * Uppskrivningar that came or left with an asset in the year. The rows state
 * them net of the avskrivningar on them, while the post's accounts moved
 * gross, by amounts no row states.
 */
function revaluationMovedWithAssets(stated: Partial<Record<FixedAssetStatedRow, number>>): boolean {
  return (['revaluation.fusion', 'revaluation.forsaljningar', 'revaluation.omklassificeringar'] as const).some(
    (row) => (stated[row] ?? 0) !== 0,
  )
}

/** What a positive amount on the row does to its block's balance. */
function effectOf(row: FixedAssetStatedRow): 1 | -1 {
  const [block, name] = row.split('.')
  const def = BLOCKS.find((candidate) => candidate.key === block)?.rows.find((candidate) => candidate.row === name)
  if (!def) throw new Error(`Unknown row of the anläggningstillgångar note: ${row}`)
  return def.effect
}

/**
 * Keep only known posts and rows with an amount other than zero, in whole
 * kronor. An amount its row cannot carry (statedRowIssue) is dropped; the
 * API refuses it before it is stored. `posts` are the posts of the note the
 * rows are read for (K2_FIXED_ASSET_NOTE_POSTS, K3_FIXED_ASSET_NOTE_POSTS).
 * The split rows are kept on the post they are stated on, which only K3 has,
 * 0 included: a split row stated as 0 overrides what an earlier year stated
 * (k2KoncessionerSplit). Uppskrivningar are kept for K3's posts only, and not
 * on goodwill: a row stored while the year was reported under K3 never
 * reaches a K2 note.
 */
export function normalizeFixedAssetNoteRows(
  value: unknown,
  posts: readonly string[] = K2_FIXED_ASSET_NOTE_POSTS,
): FixedAssetNoteRows {
  const result: FixedAssetNoteRows = {}
  const underK3 = posts.includes(K2_KONCESSIONER_SPLIT_POST)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [post, rows] of Object.entries(value as Record<string, unknown>)) {
    if (!isNotePost(post, posts) || !rows || typeof rows !== 'object' || Array.isArray(rows)) continue
    const kept: Partial<Record<FixedAssetStatedRow | K2KoncessionerSplitRow, number>> = {}
    for (const [row, amount] of Object.entries(rows as Record<string, unknown>)) {
      const split = post === K2_KONCESSIONER_SPLIT_POST && isK2KoncessionerSplitRow(row)
      if (!isStatedRow(row) && !split) continue
      if (isFixedAssetRevaluationRow(row) && (!underK3 || statedRowPostIssue(post, row) !== null)) continue
      if (typeof amount !== 'number' || !Number.isFinite(amount)) continue
      const rounded = roundWhole(amount)
      if (split || (rounded !== 0 && statedRowIssue(row as FixedAssetStatedRow, rounded) === null)) kept[row] = rounded
    }
    if (Object.keys(kept).length > 0) result[post] = kept
  }
  return result
}

/** What a save sends: a row with an amount, a row or a post to clear (null), or null for everything. */
export type FixedAssetNoteRowsPatch = Record<string, Record<string, number | null> | null> | null

/**
 * The posts with rows of their own among stated rows: a split row
 * (K2_KONCESSIONER_SPLIT_ROWS) moves nothing on the post it is stated on;
 * what it places is carried (carriedIntoK3Year), and a split of 0 places
 * nothing there.
 */
export function postsWithStatedRows(stated: FixedAssetNoteRows): string[] {
  return Object.entries(stated)
    .filter(([, rows]) => Object.keys(rows ?? {}).some(isStatedRow))
    .map(([post]) => post)
}

/**
 * The stored rows with a save applied, row by row: a row sent replaces that
 * row, a null row removes it, a null post removes the post's rows, null
 * removes everything, and what is not named stays. A user or an agent states
 * one row at a time, so a save must never drop the rows it did not repeat.
 */
export function mergeFixedAssetNoteRows(stored: unknown, sent: FixedAssetNoteRowsPatch): FixedAssetNoteRows {
  if (sent === null) return {}
  // The rows of either note are kept: a K3 year states its own post too
  // (the API refuses that post for a K2 year before anything is stored).
  const posts = K3_FIXED_ASSET_NOTE_POSTS
  const merged: Record<string, Record<string, number>> = {}
  for (const [post, rows] of Object.entries(normalizeFixedAssetNoteRows(stored, posts))) merged[post] = { ...rows }
  for (const [post, rows] of Object.entries(sent)) {
    if (rows === null || rows === undefined) {
      delete merged[post]
      continue
    }
    const next = { ...(merged[post] ?? {}) }
    for (const [row, amount] of Object.entries(rows)) {
      if (amount === null || amount === undefined) delete next[row]
      else next[row] = amount
    }
    merged[post] = next
  }
  return normalizeFixedAssetNoteRows(merged, posts)
}

/** What the earlier years' stated rows left in a post's opening balances. */
export interface CarriedOpening {
  /** In the ingående anskaffningsvärden beyond the register's. */
  cost: number
  /** In the ingående avskrivningar beyond the register's. */
  depreciation: number
  /** The ingående uppskrivningar (K3): absent when there are none. */
  revaluation?: number
}

const NOTHING_CARRIED: CarriedOpening = { cost: 0, depreciation: 0 }

/** What a post's balances hold beyond the register after a year that states these rows. */
function afterStatedRows(before: CarriedOpening, stated: Partial<Record<FixedAssetStatedRow, number>>): CarriedOpening {
  const written = statedRevaluation(stated)
  const revaluation = roundOre((before.revaluation ?? 0) + written.opening + written.raised - written.lowered)
  return {
    cost: roundOre(before.cost + effectOf('cost.omrakningsdifferenser') * (stated['cost.omrakningsdifferenser'] ?? 0)),
    depreciation: roundOre(
      before.depreciation + effectOf('depreciation.omrakningsdifferenser') * (stated['depreciation.omrakningsdifferenser'] ?? 0),
    ),
    ...(revaluation !== 0 ? { revaluation } : {}),
  }
}

/** What the stated rows hold in a post's balances beyond the register, at both ends of the year. */
export interface StatedBalances {
  opening: CarriedOpening
  closing: CarriedOpening
  /** The year's avskrivningar on uppskrivet belopp, as stated. */
  revaluationDepreciation: number
}

/** A post's StatedBalances: what the years before left (carriedFromEarlierYears), and this year's rows. */
export function statedBalances(
  post: string,
  carried: ReadonlyMap<string, CarriedOpening>,
  stated: FixedAssetNoteRows,
): StatedBalances {
  const before = carried.get(post) ?? NOTHING_CARRIED
  const rows = stated[post as FixedAssetNotePost] ?? {}
  return {
    opening: afterStatedRows(before, { 'revaluation.ingaende': rows['revaluation.ingaende'] ?? 0 }),
    closing: afterStatedRows(before, rows),
    revaluationDepreciation: rows['revaluation.avskrivningar'] ?? 0,
  }
}

/**
 * What the stated rows of the years before left in each post's opening
 * balances, oldest year first. An omräkningsdifferens changes the booked
 * anskaffningsvärden or avskrivningar without the register knowing, and it
 * stays on the post's accounts: every later year opens with it, until a
 * stated row takes it out again (when the asset is sold, the opposite
 * amount). The uppskrivningar of a K3 note, which only the rows hold, carry
 * the same way: a year opens with what all rows of the years before leave.
 * The nedskrivning rows need no carrying: they describe movements
 * on the write-down accounts, whose balance the ledger holds.
 */
export function carriedFromEarlierYears(
  earlierYears: readonly FixedAssetNoteRows[],
  posts: readonly FixedAssetNotePost[] = K2_FIXED_ASSET_NOTE_POSTS,
): Map<FixedAssetNotePost, CarriedOpening> {
  const carried = new Map<FixedAssetNotePost, CarriedOpening>()
  for (const year of earlierYears) {
    for (const post of posts) {
      const stated = year[post]
      if (!stated) continue
      carried.set(post, afterStatedRows(carried.get(post) ?? NOTHING_CARRIED, stated))
    }
  }
  for (const [post, amounts] of carried) {
    if (amounts.cost === 0 && amounts.depreciation === 0 && !amounts.revaluation) carried.delete(post)
  }
  return carried
}

/** How many amounts the years before stated that a post's opening balances sum. The two posts of K2's koncessioner share theirs (carriedIntoK3Year). */
function carriedAmounts(post: string, earlierYears: readonly FixedAssetNoteRows[]): number {
  const koncessioner: readonly string[] = [K2_KONCESSIONER, K2_KONCESSIONER_SPLIT_POST]
  const from = koncessioner.includes(post) ? koncessioner : [post]
  return earlierYears
    .flatMap((year) => from.flatMap((name) => Object.keys(year[name as FixedAssetNotePost] ?? {})))
    .filter((row) => !row.startsWith('impairment.')).length
}

/**
 * The carried amounts with their rounding settled against the books. A row
 * is stated in whole kronor (statedRowIssue) and booked in öre, so it may be
 * half a krona off, and carried year after year the halves add up: of an
 * uppskrivning written off by 3 333,33 kr a year, the rows are 1,32 kr off
 * after the fourth, more than the krona the tie-out allows, though every one
 * is what was booked. The year opens with last year's utgående balans (ÅRL
 * 2 kap. 4 § första stycket 7), which the books hold: a difference no larger
 * than the rows and that krona explain is taken off what they left, on the
 * uppskrivningar if the post has any. A larger one stays for the tie-out.
 */
export function settleCarriedRounding(
  tables: readonly FixedAssetNoteTable[],
  carried: ReadonlyMap<FixedAssetNotePost, CarriedOpening>,
  /** The rows of the years before, as stated. */
  earlierYears: readonly FixedAssetNoteRows[],
  /** The post's booked value at the start of the year, less what the ledger note discloses. */
  openingOnBooks: (post: string) => number,
): Map<FixedAssetNotePost, CarriedOpening> {
  const settled = new Map(carried)
  for (const table of tables) {
    const post = table.post as FixedAssetNotePost | null
    const amounts = post && carried.get(post)
    if (!post || !amounts) continue
    const off = roundOre(fixedAssetOpeningCarrying(table) - openingOnBooks(post))
    if (Math.abs(off) > 1 + carriedAmounts(post, earlierYears) / 2) continue
    if (amounts.revaluation) settled.set(post, { ...amounts, revaluation: roundOre(amounts.revaluation - off) })
    else if (amounts.cost !== 0) settled.set(post, { ...amounts, cost: roundOre(amounts.cost - off) })
    else settled.set(post, { ...amounts, depreciation: roundOre(amounts.depreciation + off) })
  }
  return settled
}

/** The stated rows of a year before a K3 year, as carriedIntoK3Year reads them. */
export interface EarlierYearRows {
  rows: FixedAssetNoteRows
  /**
   * Set when the year is reported under K2 and its rows reach a post K3
   * reads otherwise (koncessioner's omräkningsdifferenser, or rows stored while
   * the year was K3 that only a K3 note holds: rows on the K3-only post and
   * uppskrivningar): the K3 posts of the
   * register's assets on the accounts of K2's koncessioner that year
   * (balanserade utgifter, koncessioner, both or none).
   */
  k2?: { koncessionerAssetPosts: ReadonlySet<string> }
}

/** Omräkningsdifferenser as the rows state them (FIXED_ASSET_STATED_ROWS), not as carried. */
export interface StatedTranslation {
  cost: number
  depreciation: number
}

/** The K2 years' omräkningsdifferenser on koncessioner, as a K3 year reads them (carriedIntoK3Year). */
export interface K2KoncessionerTranslation {
  /** What all K2 years stated on koncessioner, together. */
  stated: StatedTranslation
  /** What the register placed of it, per K3 post: the rows no split row states. */
  placed: Partial<Record<FixedAssetNotePost, StatedTranslation>>
  /** How many K2 years stated an omräkningsdifferens there: with none, a split row has nothing to split. */
  years: number
}

/** The split rows that hold for a K3 year (k2KoncessionerSplit): a row no year states is absent. */
export type K2KoncessionerSplit = Partial<StatedTranslation>

const SPLIT_ROW_OF: ReadonlyArray<readonly [keyof StatedTranslation, K2KoncessionerSplitRow]> = [
  ['cost', 'k2.cost.omrakningsdifferenser'],
  ['depreciation', 'k2.depreciation.omrakningsdifferenser'],
]

/**
 * The split rows that hold for a K3 year (K2_KONCESSIONER_SPLIT_ROWS), each
 * row on its own: this year's when it states the row, otherwise the latest
 * earlier year's that does. A row stated as 0 is a statement and holds like
 * any amount; a row no year states is absent, and the register places that
 * row's part. A year now reported under K2 has no post for 1010-1019, so a
 * split row stored for it while it was a K3 year is not read.
 */
export function k2KoncessionerSplit(
  statedRows: FixedAssetNoteRows,
  earlierYears: readonly EarlierYearRows[],
): K2KoncessionerSplit {
  const latestFirst = [statedRows, ...earlierYears.filter((year) => !year.k2).map((year) => year.rows).reverse()]
  const split: K2KoncessionerSplit = {}
  for (const [key, row] of SPLIT_ROW_OF) {
    const amount = latestFirst.map((rows) => rows[K2_KONCESSIONER_SPLIT_POST]?.[row]).find((value) => value !== undefined)
    if (amount !== undefined) split[key] = amount
  }
  return split
}

/**
 * What the stated rows of the years before a K3 year left in each post's
 * opening balances (carriedFromEarlierYears), a K2 year's rows read by
 * their accounts: a row on K2's koncessioner, which holds 1010-1019 too,
 * lands on the K3 post of the register's assets on its accounts that year,
 * when they were all on one of the two (the post its assets belong to).
 * Otherwise such a row stays on koncessioner, and `unplaced` says how much
 * did, so the user can state the split. A split row
 * (K2_KONCESSIONER_SPLIT_ROWS, k2KoncessionerSplit) replaces the register's
 * placement of its amounts for every K2 year, one rule for all of them:
 * that part of all K2 years' rows on koncessioner lands on balanserade
 * utgifter, the rest on koncessioner. `fromK2` gives the total, what the
 * register placed of it, which a split row must account for too, and how
 * many K2 years stated such a row. A K2 year's rows on the K3-only post and
 * its uppskrivningar, stored while the year was K3, were never in its report
 * and are not carried.
 */
export function carriedIntoK3Year(
  earlierYears: readonly EarlierYearRows[],
  split: K2KoncessionerSplit,
): {
  carried: Map<FixedAssetNotePost, CarriedOpening>
  unplaced: StatedTranslation | null
  fromK2: K2KoncessionerTranslation
} {
  const years: FixedAssetNoteRows[] = []
  const stated: StatedTranslation = { cost: 0, depreciation: 0 }
  const placed: Partial<Record<FixedAssetNotePost, StatedTranslation>> = {}
  const unplaced: StatedTranslation = { cost: 0, depreciation: 0 }
  let stating = 0
  const add = (sum: StatedTranslation, cost: number, depreciation: number) => {
    sum.cost = roundOre(sum.cost + cost)
    sum.depreciation = roundOre(sum.depreciation + depreciation)
  }
  const translation = (cost: number, depreciation: number) => ({
    'cost.omrakningsdifferenser': cost,
    'depreciation.omrakningsdifferenser': depreciation,
  })
  for (const year of earlierYears) {
    if (!year.k2) {
      years.push(year.rows)
      continue
    }
    // K2 has no post for 1010-1019 (BFNAR 2016:10 punkt 4.7).
    const rows: FixedAssetNoteRows = Object.fromEntries(
      Object.entries(year.rows)
        .filter(([post]) => post !== K2_KONCESSIONER_SPLIT_POST)
        .map(([post, stated]) => [
          post,
          Object.fromEntries(Object.entries(stated ?? {}).filter(([row]) => !isFixedAssetRevaluationRow(row))),
        ]),
    )
    const koncessioner = rows[K2_KONCESSIONER]
    if (!koncessioner) {
      years.push(rows)
      continue
    }
    const cost = koncessioner['cost.omrakningsdifferenser'] ?? 0
    const depreciation = koncessioner['depreciation.omrakningsdifferenser'] ?? 0
    years.push({ ...rows, [K2_KONCESSIONER]: { ...koncessioner, ...translation(0, 0) } })
    add(stated, cost, depreciation)
    if (cost !== 0 || depreciation !== 0) stating += 1
    // The register places each row no split row states.
    const own = {
      cost: split.cost === undefined ? cost : 0,
      depreciation: split.depreciation === undefined ? depreciation : 0,
    }
    if (own.cost === 0 && own.depreciation === 0) continue
    const posts = year.k2.koncessionerAssetPosts
    const post = posts.size === 1 ? ([...posts][0] as FixedAssetNotePost) : null
    years.push({ [post ?? K2_KONCESSIONER]: translation(own.cost, own.depreciation) })
    if (post === null) add(unplaced, own.cost, own.depreciation)
    else add((placed[post] ??= { cost: 0, depreciation: 0 }), own.cost, own.depreciation)
  }
  if (split.cost !== undefined || split.depreciation !== undefined) {
    const onDevelopment = { cost: split.cost ?? 0, depreciation: split.depreciation ?? 0 }
    years.push({
      [K2_KONCESSIONER_SPLIT_POST]: translation(onDevelopment.cost, onDevelopment.depreciation),
      [K2_KONCESSIONER]: translation(
        split.cost === undefined ? 0 : roundOre(stated.cost - split.cost),
        split.depreciation === undefined ? 0 : roundOre(stated.depreciation - split.depreciation),
      ),
    })
  }
  return {
    carried: carriedFromEarlierYears(years, K3_FIXED_ASSET_NOTE_POSTS),
    unplaced: unplaced.cost !== 0 || unplaced.depreciation !== 0 ? unplaced : null,
    fromK2: { stated, placed, years: stating },
  }
}

/** A split row stated while no K2 year stated an omräkningsdifferens on koncessioner (k2KoncessionerSplitWithoutK2Amounts). */
export interface K2KoncessionerSplitWithoutAmounts {
  row: K2KoncessionerSplitRow
  amount: number
}

/**
 * The nonzero split rows when no K2 year stated an omräkningsdifferens on
 * koncessioner: such a row places amounts no year stated, and a cost row and
 * a depreciation row that cancel in a post's value leave each post tied to
 * its books. With K2 amounts to split, a row is not bounded by them: a K2
 * year's part on 1010-1019 can be larger than what it stated, or of the
 * other sign, when its amounts on the other accounts go the other way. A
 * row that places them wrong shows in each post's tie to its books, or in
 * the post's parts when its value still ties
 * (fixedAssetGrossOpeningDifferences).
 */
export function k2KoncessionerSplitWithoutK2Amounts(
  split: K2KoncessionerSplit,
  fromK2: Pick<K2KoncessionerTranslation, 'years'>,
): K2KoncessionerSplitWithoutAmounts[] {
  if (fromK2.years > 0) return []
  return SPLIT_ROW_OF.flatMap(([of, row]) => {
    const amount = split[of]
    return amount === undefined || amount === 0 ? [] : [{ row, amount }]
  })
}

/** What a post's write-down accounts hold beyond the register (ledger-fixed-asset-notes.ts), positive amounts. */
export interface WriteDownsOutsideRegister {
  opening: number
  written: number
  released: number
}

const NOTHING_OUTSIDE: WriteDownsOutsideRegister = { opening: 0, written: 0, released: 0 }

/**
 * What the stated nedskrivning rows of a post do to its accumulated
 * nedskrivningar in the year, gross: `increase` raises them, `decrease`
 * lowers them, both positive.
 */
function statedImpairment(stated: Partial<Record<FixedAssetStatedRow, number>>): { increase: number; decrease: number } {
  let increase = 0
  let decrease = 0
  for (const row of FIXED_ASSET_STATED_ROWS) {
    if (!row.startsWith('impairment.')) continue
    const effect = effectOf(row) * (stated[row] ?? 0)
    if (effect > 0) increase = roundOre(increase + effect)
    else decrease = roundOre(decrease - effect)
  }
  return { increase, decrease }
}

/**
 * A stated nedskrivning row relabels a movement on the post's write-down
 * accounts beyond the register. The rows that raise the nedskrivningar
 * therefore cannot exceed what those accounts were credited beyond the
 * register, nor the rows that lower them what they were debited. The krona
 * the rows are stated in covers the rounding of what is booked (the accounts
 * are in öre); with nothing booked in a direction, no row in it stands. Two
 * rows that are both too large by the same amount would otherwise cancel in
 * the closing balance and pass the tie.
 */
export function statedWriteDownIssues(
  stated: FixedAssetNoteRows,
  outsideWriteDowns: ReadonlyMap<string, WriteDownsOutsideRegister> | undefined,
  labelOfPost: (post: string) => string,
  posts: readonly FixedAssetNotePost[] = K2_FIXED_ASSET_NOTE_POSTS,
): string[] {
  const issues: string[] = []
  for (const post of posts) {
    const rows = stated[post]
    if (!rows) continue
    const { increase, decrease } = statedImpairment(rows)
    const outside = outsideWriteDowns?.get(post) ?? NOTHING_OUTSIDE
    const label = labelOfPost(post)
    const unbooked = (statedAmount: number, booked: number) => statedAmount > 0 && (booked < 0.005 || statedAmount - booked > 1)
    if (unbooked(increase, outside.written)) {
      issues.push(
        `Anläggningsnoten för ${label}: de angivna raderna ökar nedskrivningarna med ${formatPdfKronor(increase)} kr, men postens nedskrivningskonton har krediterats ${formatPdfKronor(outside.written)} kr utöver anläggningsregistret under året. En angiven nedskrivningsrad måste vara bokförd på postens nedskrivningskonton: ta annars bort den.`,
      )
    }
    if (unbooked(decrease, outside.released)) {
      issues.push(
        `Anläggningsnoten för ${label}: de angivna raderna minskar nedskrivningarna med ${formatPdfKronor(decrease)} kr, men postens nedskrivningskonton har debiterats ${formatPdfKronor(outside.released)} kr utöver anläggningsregistret under året. En angiven nedskrivningsrad måste vara bokförd på postens nedskrivningskonton: ta annars bort den.`,
      )
    }
  }
  return issues
}

/** What a post's accounts moved in the year, gross (grossMovementsByPost in ledger-fixed-asset-notes.ts). */
export interface GrossMovement {
  cost: number
  /** Null when the accumulated avskrivningar cannot be told from the nedskrivningar on the post's accounts. */
  depreciation: number | null
}

/**
 * A stated omräkningsdifferens must be on the post's accounts, block by
 * block: what the anskaffningskonton moved in the year beyond the rows the
 * register fills is the stated difference of the anskaffningsvärden, and
 * likewise for the accumulated avskrivningar (within the krona the rows are
 * stated in). The tie of the post's value cannot see it: one row in each
 * block of the same amount, neither of them booked, leaves the redovisat
 * värde where it was. Meant for the posts that tie: on one that does not,
 * the tie-out has already named the difference, and this would name it again.
 * The year's uppskrivning rows may be booked on the same accounts, and which
 * of them holds which part cannot be told: the difference may then be off by
 * what those rows raised and lowered, and no more. Only a post whose
 * uppskrivningar came or left with an asset (revaluationMovedWithAssets) is
 * not checked: its rows are net of avskrivningar the accounts hold gross.
 */
export function statedTranslationIssues(
  tables: readonly FixedAssetNoteTable[],
  stated: FixedAssetNoteRows,
  grossMovements: ReadonlyMap<string, GrossMovement>,
  posts: readonly string[] = K2_FIXED_ASSET_NOTE_POSTS,
): string[] {
  const issues: string[] = []
  for (const table of tables) {
    if (table.post === null || !isNotePost(table.post, posts)) continue
    const rows = stated[table.post] ?? {}
    const revaluation = statedRevaluation(rows)
    if (revaluationMovedWithAssets(rows)) continue
    const gross = grossMovements.get(table.post) ?? { cost: 0, depreciation: 0 }
    // What the register's rows of a block did to its balance in the year.
    const registerMoved = (key: FixedAssetBlockKey, statedRow: FixedAssetStatedRow): number =>
      roundOre(
        (table.blocks.find((block) => block.key === key)?.rows ?? [])
          .filter((row) => row.kind === 'movement' && row.key !== statedRow)
          .reduce((sum, row) => sum + row.effect * row.amount, 0),
      )

    const cost = rows['cost.omrakningsdifferenser'] ?? 0
    if (cost !== 0) {
      const beyond = roundOre(gross.cost - registerMoved('cost', 'cost.omrakningsdifferenser'))
      const off = roundOre(beyond - effectOf('cost.omrakningsdifferenser') * cost)
      if (off > revaluation.raised + 1 || off < -revaluation.lowered - 1) {
        issues.push(
          `Anläggningsnoten för ${table.label}: omräkningsdifferensen i anskaffningsvärdena är angiven till ${signedKronor(cost)} kr, men postens anskaffningskonton har under året ändrats med ${signedKronor(beyond)} kr utöver anläggningsregistret. En angiven omräkningsdifferens måste vara bokförd på postens konton.`,
        )
      }
    }

    const depreciation = rows['depreciation.omrakningsdifferenser'] ?? 0
    if (depreciation !== 0 && gross.depreciation !== null) {
      const beyond = roundOre(gross.depreciation - registerMoved('depreciation', 'depreciation.omrakningsdifferenser'))
      // The accounts of avskrivningar are contra accounts: what lowers the uppskrivningar raises them.
      const off = roundOre(beyond - effectOf('depreciation.omrakningsdifferenser') * depreciation)
      if (off > revaluation.lowered + 1 || off < -revaluation.raised - 1) {
        issues.push(
          `Anläggningsnoten för ${table.label}: omräkningsdifferensen i avskrivningarna är angiven till ${signedKronor(depreciation)} kr (ett positivt belopp minskar de ackumulerade avskrivningarna), men postens konton för ackumulerade avskrivningar har under året ändrats med ${signedKronor(beyond)} kr utöver anläggningsregistret (ett positivt belopp ökar dem). En angiven omräkningsdifferens måste vara bokförd på postens konton.`,
        )
      }
    }
  }
  return issues
}

/**
 * Stated uppskrivningar must be on the post's accounts. The rows that raise
 * them cannot exceed what the accounts that hold the post's
 * anskaffningsvärden and uppskrivningar were debited beyond what the register
 * and a stated omräkningsdifferens put there: the tie of the post's value
 * cannot see an uppskrivning and an avskrivning of the uppskrivet belopp that
 * cancel when neither is booked. An asset taken over with avskrivningar may be
 * booked net of them, so they are not counted as debits of the register's.
 * Nor can the accumulated uppskrivningar close below zero. Meant for the posts that tie (statedTranslationIssues).
 */
export function statedRevaluationIssues(
  tables: readonly FixedAssetNoteTable[],
  stated: FixedAssetNoteRows,
  /** What each post's accounts of anskaffningsvärden and uppskrivningar were debited in the year (costDebitsByPost). */
  costDebits: ReadonlyMap<string, number>,
): string[] {
  const issues: string[] = []
  for (const table of tables) {
    const block = table.blocks.find((candidate) => candidate.key === 'revaluation')
    if (table.post === null || !block) continue
    const closing = block.rows.find((row) => row.kind === 'closing')?.amount ?? 0
    if (closing < 0) {
      issues.push(
        `Anläggningsnoten för ${table.label}: raderna för uppskrivningar ger utgående uppskrivningar på ${signedKronor(closing)} kr, och de kan inte vara negativa. Finns det uppskrivningar från tidigare år som inte är angivna i Accounted anges de på raden revaluation.ingaende.`,
      )
    }
    const { raised } = statedRevaluation(stated[table.post as FixedAssetNotePost] ?? {})
    if (raised === 0) continue
    const raisedOn = (key: FixedAssetBlockKey, names?: readonly string[]) =>
      (table.blocks.find((candidate) => candidate.key === key)?.rows ?? [])
        .filter((row) => row.kind === 'movement' && row.effect * row.amount > 0 && (!names || names.includes(row.key)))
        .reduce((sum, row) => sum + row.effect * row.amount, 0)
    const others = roundOre(raisedOn('cost') - raisedOn('depreciation', ['depreciation.fusion', 'depreciation.omklassificeringar']))
    const debited = Math.max(0, roundOre((costDebits.get(table.post) ?? 0) - others))
    if (raised - debited <= 1) continue
    issues.push(
      `Anläggningsnoten för ${table.label}: de angivna raderna ökar uppskrivningarna med ${formatPdfKronor(raised)} kr, men postens konton för anskaffningsvärden och uppskrivningar har debiterats ${formatPdfKronor(debited)} kr under året utöver notens övriga rader. En angiven uppskrivning måste vara bokförd på postens konton.`,
    )
  }
  return issues
}

/**
 * A post with a stated uppskrivning whose anskaffningskonton rose by more
 * than its rows say. The value ties, so the rest was taken back on another of
 * its accounts: typically an avskrivning on the uppskrivet belopp left out,
 * and the uppskrivning stated that much too low. A notice and not a refusal,
 * as the same is true of a purchase booked straight on the account.
 */
export function understatedRevaluationNotices(
  tables: readonly FixedAssetNoteTable[],
  stated: FixedAssetNoteRows,
  grossMovements: ReadonlyMap<string, GrossMovement>,
): string[] {
  const notices: string[] = []
  for (const table of tables) {
    if (table.post === null) continue
    const rows = stated[table.post as FixedAssetNotePost] ?? {}
    const { raised } = statedRevaluation(rows)
    if (raised === 0 || revaluationMovedWithAssets(rows)) continue
    const onRows = (table.blocks.find((block) => block.key === 'cost')?.rows ?? [])
      .filter((row) => row.kind === 'movement')
      .reduce((sum, row) => sum + row.effect * row.amount, 0)
    const beyond = roundOre((grossMovements.get(table.post)?.cost ?? 0) - onRows)
    if (beyond - raised <= 1) continue
    notices.push(
      `Uppskrivningar, ${table.label}: postens konton för anskaffningsvärden och uppskrivningar har under året ökat med ${formatPdfKronor(beyond)} kr utöver notens rader för anskaffningsvärden, men de angivna raderna ökar uppskrivningarna med ${formatPdfKronor(raised)} kr. Kontrollera att hela uppskrivningen är angiven och att årets avskrivning på det uppskrivna beloppet har en egen rad.`,
    )
  }
  return notices
}

/**
 * What a post's write-down accounts were debited beyond the register, and no
 * stated row accounts for, prints as återförda nedskrivningar. The same debit
 * is booked when a written-down asset is sold or scrapped, or leaves the post
 * by omklassificering, and only the user knows which: the amount and the rows
 * are named, so the row it prints on is a choice and not a default nobody saw.
 * One notice per post with a table; nothing within the krona the rows are
 * stated in.
 */
export function unstatedWriteDownReleases(
  tables: readonly FixedAssetNoteTable[],
  stated: FixedAssetNoteRows,
  outsideWriteDowns: ReadonlyMap<string, WriteDownsOutsideRegister> | undefined,
  posts: readonly string[] = K2_FIXED_ASSET_NOTE_POSTS,
): string[] {
  const notices: string[] = []
  for (const table of tables) {
    if (table.post === null || !isNotePost(table.post, posts)) continue
    const outside = outsideWriteDowns?.get(table.post)
    if (!outside) continue
    const released = roundOre(outside.released - statedImpairment(stated[table.post] ?? {}).decrease)
    if (released <= 1) continue
    notices.push(
      `Nedskrivningar utanför anläggningsregistret, ${table.label}: postens nedskrivningskonton har debiterats ${formatPdfKronor(released)} kr under året utöver registret, och noten visar beloppet som återförda nedskrivningar. Hör det till en tillgång som sålts eller utrangerats, eller har det lämnat posten genom omklassificering, anges det på den raden i noten i stället. Är det en återföring behöver inget göras.`,
    )
  }
  return notices
}

function buildTable(
  post: string | null,
  label: string,
  register: CategoryRollforward,
  stated: Partial<Record<FixedAssetStatedRow, number>>,
  outside: WriteDownsOutsideRegister,
  carried: CarriedOpening,
): FixedAssetNoteTable {
  const s = (row: FixedAssetStatedRow) => stated[row] ?? 0
  // The year's new assets, each on the row of how it came in. Goodwill has
  // no Inköp row: what the register holds as bought is a rörelseförvärv.
  const cameIn = register.tillkommandePerSatt
  const noPurchaseRow = post === NO_PURCHASE_ROW_POST
  // What the new assets had been depreciated before they came onto these
  // books (an asset's opening amount). Taken over in a fusion or with an
  // omklassificering it is that row of the avskrivningar block; on an asset
  // bought in the year it is the part of the year's avskrivningar that a
  // previous system booked.
  const cameWith = register.overtagnaAck

  // The nedskrivningar the write-down accounts hold beyond the register are
  // the post's too. A stated nedskrivning row says which part of what those
  // accounts moved came by fusion, försäljning, omklassificering or
  // omräkning: it is taken out of the year's nedskrivningar and återföringar,
  // where the movement otherwise shows. Rows that exceed what the accounts
  // moved are refused before the document can be locked
  // (statedWriteDownIssues).
  const statedWriteDowns = statedImpairment(stated)
  const writtenOutside = Math.max(0, roundOre(outside.written - statedWriteDowns.increase))
  const releasedOutside = Math.max(0, roundOre(outside.released - statedWriteDowns.decrease))

  // A row is the register's or the ledger's where they know it, else the stated one.
  const known: Record<string, number> = {
    'cost.opening': register.ibAnskaffning + carried.cost,
    'cost.inkop': noPurchaseRow ? 0 : cameIn.purchase,
    'cost.rorelseforvarv': cameIn.business_acquisition + (noPurchaseRow ? cameIn.purchase : 0),
    'cost.fusion': cameIn.merger,
    'cost.forsaljningar': register.avgaende,
    'cost.omklassificeringar': cameIn.reclassification,
    'depreciation.opening': register.ibAck + carried.depreciation,
    'depreciation.fusion': cameWith.merger,
    'depreciation.forsaljningar': register.avgaendeAck,
    // "Minskning (ökning)": what came in with the asset raises the accumulated amount.
    'depreciation.omklassificeringar': -cameWith.reclassification,
    'depreciation.arets': register.aretsAvskrivning + cameWith.purchase + cameWith.business_acquisition,
    'revaluation.opening': (carried.revaluation ?? 0) + s('revaluation.ingaende'),
    'impairment.opening': register.ibNed + outside.opening,
    // The register's disposals, and what left the write-down accounts beyond it the same way.
    'impairment.forsaljningar': register.avgaendeNed + s('impairment.forsaljningar'),
    'impairment.aterforda': register.aterfordaNed + releasedOutside,
    'impairment.arets': register.aretsNed + writtenOutside,
  }
  const value = (key: string): number => roundOre(known[key] ?? (isStatedRow(key) ? s(key) : 0))

  const closing: Record<FixedAssetBlockKey, number> = { cost: 0, depreciation: 0, revaluation: 0, impairment: 0 }
  const blocks: FixedAssetNoteBlock[] = []
  for (const def of BLOCKS) {
    const opening = value(`${def.key}.opening`)
    const movements = def.rows.map((row) => ({
      key: `${def.key}.${row.row}`,
      label: (post && ROW_LABELS_OF_POST[post]?.[`${def.key}.${row.row}`]) || row.label,
      amount: value(`${def.key}.${row.row}`),
      effect: row.effect,
      kind: 'movement' as const,
    }))
    const sum = roundOre(movements.reduce((total, row) => total + row.effect * row.amount, opening))
    // The last avskrivning of an uppskrivning, stated in whole kronor, may take off some öre more than were left.
    const end = def.key === 'revaluation' && sum < 0 && sum > -1 ? 0 : sum
    closing[def.key] = end
    // Anskaffningsvärden always print; another block only when it holds a figure.
    if (def.key !== 'cost' && opening === 0 && end === 0 && movements.every((row) => row.amount === 0)) continue
    blocks.push({
      key: def.key,
      contra: def.contra,
      rows: [
        { key: `${def.key}.opening`, label: def.opening, amount: opening, effect: 1, kind: 'opening' },
        ...movements.filter((row) => row.amount !== 0),
        { key: `${def.key}.closing`, label: def.closing, amount: end, effect: 1, kind: 'closing' },
      ],
    })
  }

  return {
    post,
    label,
    blocks,
    carrying: roundOre(closing.cost - closing.depreciation + closing.revaluation - closing.impairment),
  }
}

/**
 * The note's tables for the year: the register's assets grouped per balance
 * sheet post, with the stated rows. An asset whose account is in no post
 * keeps its register category as an untagged table of its own. A post with
 * stated rows, or with an amount carried from earlier years, gets its table
 * even without a register asset.
 */
export function buildK2FixedAssetTables(params: {
  assets: AnlaggningAsset[]
  periodStart: string
  periodEnd: string
  stated: FixedAssetNoteRows
  /** The balance sheet post of a BAS asset account, null when none covers it. */
  postOfAccount: (account: string) => string | null
  /** The label the balance sheet prints the post with. */
  labelOfPost: (post: string) => string
  /** Balance sheet order of the posts (K2_BR_MAPPINGS). */
  postOrder: readonly string[]
  /**
   * What each post's write-down accounts hold beyond the register
   * (writeDownsOutsideRegisterByPost). A post with a table shows them in it;
   * the ledger note keeps the posts without one.
   */
  outsideWriteDowns?: ReadonlyMap<string, WriteDownsOutsideRegister>
  /** What the earlier years' stated rows left in the opening balances (carriedFromEarlierYears). */
  carried?: ReadonlyMap<string, CarriedOpening>
  /** The posts whose note has these rows: K2_FIXED_ASSET_NOTE_POSTS unless a K3 note passes K3_FIXED_ASSET_NOTE_POSTS. */
  notePosts?: readonly string[]
}): FixedAssetNoteTable[] {
  const { assets, periodStart, periodEnd, stated, postOfAccount, labelOfPost, postOrder, outsideWriteDowns, carried } = params
  const notePosts = params.notePosts ?? K2_FIXED_ASSET_NOTE_POSTS
  const isNotePostHere = (value: string) => isNotePost(value, notePosts)
  const UNMAPPED = 'category:'
  const groupOf = (asset: AnlaggningAsset): string => {
    const post = asset.bas_asset_account ? postOfAccount(asset.bas_asset_account) : null
    return post ?? `${UNMAPPED}${asset.category}`
  }
  const byGroup = new Map(buildRollforward(assets, periodStart, periodEnd, groupOf).map((row) => [row.category, row]))

  const groups = new Set<string>([
    ...byGroup.keys(),
    ...postsWithStatedRows(stated).filter(isNotePostHere),
    ...[...(carried?.keys() ?? [])].filter(isNotePostHere),
  ])
  const rank = (group: string): number => {
    if (group.startsWith(UNMAPPED)) return postOrder.length + 1 + Object.keys(CATEGORY_LABELS).indexOf(group.slice(UNMAPPED.length))
    const index = postOrder.indexOf(group)
    return index === -1 ? postOrder.length : index
  }

  return [...groups]
    .sort((a, b) => rank(a) - rank(b))
    .map((group) => {
      const unmapped = group.startsWith(UNMAPPED)
      const category = group.slice(UNMAPPED.length)
      const label = unmapped ? (CATEGORY_LABELS[category] ?? category) : labelOfPost(group)
      // Only a post whose note has these rows is tagged, tied and takes
      // stated rows: an asset booked on pågående nyanläggningar keeps its
      // table, under that post's name, as plain figures.
      const post = !unmapped && isNotePostHere(group) ? group : null
      return buildTable(
        post,
        label,
        byGroup.get(group) ?? emptyRollforward(group),
        post ? (stated[post as FixedAssetNotePost] ?? {}) : {},
        (post && outsideWriteDowns?.get(post)) || NOTHING_OUTSIDE,
        (post && carried?.get(post)) || NOTHING_CARRIED,
      )
    })
}

/** How a row's figure prints: a reduction of the redovisat värde with a minus. */
export function fixedAssetRowDisplay(block: FixedAssetNoteBlock, row: FixedAssetNoteRow): number {
  return (block.contra ? -1 : 1) * row.effect * row.amount
}

// The note's minus sign, as in every note body. A zero never carries a sign.
function signedKronor(amount: number): string {
  return formatNoteKronor(roundWhole(amount))
}

/** The note body the PDF prints: the same rows as the tagged tables, as text. */
export function fixedAssetNoteBody(tables: readonly FixedAssetNoteTable[]): string {
  const lines: string[] = []
  for (const table of tables) {
    lines.push(table.label)
    for (const block of table.blocks) {
      for (const row of block.rows) {
        lines.push(`  ${row.label}: ${signedKronor(fixedAssetRowDisplay(block, row))} kr`)
      }
    }
    lines.push(`  ${FIXED_ASSET_CARRYING_LABEL}: ${signedKronor(table.carrying)} kr`)
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

/** Ingående redovisat värde of a table: what its blocks open the year with. */
export function fixedAssetOpeningCarrying(table: FixedAssetNoteTable): number {
  return roundOre(
    table.blocks.reduce((sum, block) => {
      const opening = block.rows.find((row) => row.kind === 'opening')?.amount ?? 0
      return sum + (block.contra ? -opening : opening)
    }, 0),
  )
}

/** What a post's accounts held at the start of the year, gross (grossOpeningsByPost in ledger-fixed-asset-notes.ts). */
export interface GrossOpening {
  cost: number
  /** Null when one of the post's accounts holds avskrivningar and nedskrivningar together. */
  depreciation: number | null
  impairment: number | null
  /** Avskrivningar and nedskrivningar together. */
  contra: number
}

/** A part of a table's opening balance that differs from the books (fixedAssetGrossOpeningDifferences). */
export interface FixedAssetGrossOpeningDifference {
  /** 'contra': avskrivningar and nedskrivningar together, when the books cannot tell them apart. */
  part: Exclude<FixedAssetBlockKey, 'revaluation'> | 'contra'
  note: number
  books: number
}

/**
 * The parts of a table's opening balance that differ from the books by more
 * than the krona the tie-out allows: anskaffningsvärden, avskrivningar and
 * nedskrivningar, each against the post's accounts of that kind at the start
 * of the year, or the last two together when one account holds both. A post
 * whose opening value ties can still differ in its parts, for causes its
 * value cannot tell apart: the note puts an amount in the wrong part (split
 * rows that move anskaffningsvärden and avskrivningar between two posts by
 * amounts that cancel in each), or the books hold it in another part than
 * the note does (avskrivningar booked on the anskaffningskonto). A table that
 * opens with uppskrivningar is not compared: the books hold them on the same
 * accounts as the anskaffningsvärden or the avskrivningar.
 */
export function fixedAssetGrossOpeningDifferences(
  table: FixedAssetNoteTable,
  books: GrossOpening,
): FixedAssetGrossOpeningDifference[] {
  const openingOf = (key: FixedAssetBlockKey) =>
    table.blocks.find((block) => block.key === key)?.rows.find((row) => row.kind === 'opening')?.amount ?? 0
  const differences: FixedAssetGrossOpeningDifference[] = []
  if (openingOf('revaluation') !== 0) return differences
  const compare = (part: FixedAssetGrossOpeningDifference['part'], note: number, onBooks: number) => {
    if (Math.abs(note - onBooks) > 1) differences.push({ part, note: roundOre(note), books: roundOre(onBooks) })
  }
  compare('cost', openingOf('cost'), books.cost)
  if (books.depreciation !== null && books.impairment !== null) {
    compare('depreciation', openingOf('depreciation'), books.depreciation)
    compare('impairment', openingOf('impairment'), books.impairment)
  } else {
    compare('contra', openingOf('depreciation') + openingOf('impairment'), books.contra)
  }
  return differences
}

/**
 * Why a post can close as the books do and open differently: each is
 * something the register holds that puts an amount in the opening balances
 * instead of on a row of the year, or the other way round.
 */
const OPENING_CAUSES =
  'Vanliga orsaker: en tillgång som kommit in under året (köp, rörelseförvärv, fusion eller omklassificering) har ett tidigare anskaffningsdatum än dagen den kom in; redan avskrivet belopp är angivet per ett datum inne i året och postens avskrivningar kan inte stämmas av mot bokföringen, så att beloppet helt eller delvis räknas som ingående avskrivningar; en tillgång har flyttats till ett konto i en annan post; eller en avyttring är bokförd ett annat år än den är registrerad.'

/** What the tie of each post to its books found (fixedAssetPostTieOut). */
export interface FixedAssetPostTieOut {
  /** Blocking: a post whose figures a user stated does not tie. */
  errors: string[]
  /** A post the register alone fills that closes wrong: replaced by the note-level message when the whole note is off. */
  closingWarnings: string[]
  /** A post the register alone fills that closes right and opens wrong: a finding of its own. */
  openingWarnings: string[]
  /** True when a stated post closes wrong: the same cause as a note-level mismatch, which is then not reported on top. */
  closingBlocked: boolean
  /** The posts named above: whatever else is checked on a post presumes it ties. */
  untiedPosts: Set<string>
}

/**
 * Each post's table against the books of its own balance sheet post, at the
 * end of the year and at its start. A row stated on the wrong post leaves the
 * note's total right and both posts wrong, and the iXBRL document tags the
 * figures per post, so a post in `statedPosts` (rows stated for the year, or
 * an amount carried from earlier years) that is more than 1 kr from `booked`
 * blocks the document. A post the register alone fills only warns, as the
 * note's total does (a register approximated before onboarding can differ
 * by design).
 *
 * The opening balance is compared when the closing ties: a table that closes
 * right and opens wrong shows the year's movements wrong by the difference.
 * OPENING_CAUSES names what the register can hold that does it.
 */
export function fixedAssetPostTieOut(
  tables: readonly FixedAssetNoteTable[],
  statedPosts: ReadonlySet<string>,
  /** The post's booked value at the start and at the end of the year, less what the ledger note discloses. */
  booked: { opening: (post: string) => number; closing: (post: string) => number },
): FixedAssetPostTieOut {
  const result: FixedAssetPostTieOut = {
    errors: [],
    closingWarnings: [],
    openingWarnings: [],
    closingBlocked: false,
    untiedPosts: new Set(),
  }
  for (const table of tables) {
    if (table.post === null) continue
    const stated = statedPosts.has(table.post)
    const closingOnBooks = booked.closing(table.post)
    if (Math.abs(table.carrying - closingOnBooks) > 1) {
      result.untiedPosts.add(table.post)
      const message = `Anläggningsnoten för ${table.label}: redovisat värde (${formatPdfKronor(table.carrying)} kr) stämmer inte med balansräkningens bokförda värde för posten (${formatPdfKronor(closingOnBooks)} kr).`
      if (stated) {
        result.closingBlocked = true
        const revaluation = table.blocks.some((block) => block.key === 'revaluation')
        result.errors.push(
          `${message} Noten har rader som angetts för året eller tidigare år (${revaluation ? 'uppskrivningar, ' : ''}omräkningsdifferenser eller nedskrivningar som kommit genom fusion, försäljning, omklassificering eller omräkning): den måste stämma mot balansräkningen innan årsredovisningen kan låsas. Kontrollera att raderna motsvarar det som är bokfört på postens konton.${revaluation ? ' Nedskrivningar som är bokförda på postens nedskrivningskonton visar noten redan som nedskrivningar: de anges inte på raderna för uppskrivningar.' : ''}`,
        )
      } else {
        result.closingWarnings.push(
          `${message} Kontrollera att tillgångarna i anläggningsregistret ligger på postens konton och att årets avskrivningar är bokförda.`,
        )
      }
      continue
    }
    const opening = fixedAssetOpeningCarrying(table)
    const openingOnBooks = booked.opening(table.post)
    if (Math.abs(opening - openingOnBooks) <= 1) continue
    result.untiedPosts.add(table.post)
    const message = `Anläggningsnoten för ${table.label}: ingående redovisat värde (${formatPdfKronor(opening)} kr) stämmer inte med postens bokförda värde vid årets ingång (${formatPdfKronor(openingOnBooks)} kr).`
    if (stated) {
      result.errors.push(
        `${message} Noten har rader som angetts för året eller tidigare år: de ingående balanserna måste stämma mot bokföringen innan årsredovisningen kan låsas. Kontrollera de angivna raderna och anläggningsregistret. ${OPENING_CAUSES}`,
      )
    } else {
      result.openingWarnings.push(`${message} Årets rader i noten blir då fel med samma belopp. ${OPENING_CAUSES}`)
    }
  }
  return result
}

/** The accumulated avskrivningar the tables show, per post (NoteDepreciation in ledger-fixed-asset-notes.ts). */
export function depreciationByPost(tables: readonly FixedAssetNoteTable[]): Map<string, NoteDepreciation> {
  return new Map(
    tables.flatMap((table) => {
      if (table.post === null) return []
      const rows = table.blocks.find((block) => block.key === 'depreciation')?.rows ?? []
      const withAssets = rows.filter((row) => row.kind === 'movement' && row.key !== 'depreciation.arets').map((row) => row.effect * row.amount)
      return [
        [
          table.post,
          {
            opening: rows.find((row) => row.kind === 'opening')?.amount ?? 0,
            written: sumOre(withAssets.map((amount) => Math.max(0, amount))),
            released: sumOre(withAssets.map((amount) => Math.max(0, -amount))),
          },
        ] as const,
      ]
    }),
  )
}

/**
 * The redovisat värde is the balance sheet post: a table that ties to the
 * post's booked value (the krona fixedAssetPostTieOut allows, on the same
 * unrounded figures) prints the balance sheet's own figure for the post, in
 * whole kronor as the balance sheet rounds it, so the note, the balance
 * sheet and both documents show one number. A table that does not tie keeps
 * its own figure, which the tie-out reports; so does a post with write-downs
 * the ledger note discloses, whose table is not the whole post.
 */
export function alignCarryingWithBalanceSheet(
  tables: readonly FixedAssetNoteTable[],
  /** What the post's accounts hold at the end of the year, unrounded; undefined when the post is not on the books. */
  bookedOnPost: (post: string) => number | undefined,
  /** The post as the balance sheet prints it. */
  balanceSheetPost: (post: string) => number | undefined,
): FixedAssetNoteTable[] {
  return tables.map((table) => {
    if (table.post === null) return table
    const booked = bookedOnPost(table.post)
    const onBalanceSheet = balanceSheetPost(table.post)
    return booked !== undefined && onBalanceSheet !== undefined && Math.abs(table.carrying - booked) <= 1
      ? { ...table, carrying: onBalanceSheet }
      : table
  })
}

/** The note's closing redovisat värde over every table, for the tie to the balance sheet. */
export function fixedAssetNoteCarryingTotal(tables: readonly FixedAssetNoteTable[]): number {
  return roundOre(tables.reduce((sum, table) => sum + table.carrying, 0))
}
