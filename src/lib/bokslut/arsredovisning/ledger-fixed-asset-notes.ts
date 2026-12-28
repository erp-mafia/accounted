/**
 * Fixed-asset notes read from the ledger where the asset register does not
 * reach (ÅRL 5 kap. 8 §):
 *   - finansiella anläggningstillgångar (BAS 13xx): per balance sheet post,
 *     the anskaffningsvärde at the start of the year, what came in and went
 *     out, the accumulated nedskrivningar with the year's change, also those
 *     booked straight on the holding's account (holding-write-downs.ts), and
 *     under K3 the uppskrivningar (financial-asset-revaluations.ts);
 *   - nedskrivningar of immateriella and materiella anläggningstillgångar
 *     (the "Ackumulerade nedskrivningar" accounts 10x8-12x8) that were
 *     booked OUTSIDE the anläggningsregister: by hand, or before Accounted.
 *     A write-down posted through the register is in the register
 *     roll-forward (anlaggningstillgangar-note.ts); here each account shows
 *     only what the register did not book (registerWriteDownsByAccount),
 *     so no nedskrivning is disclosed twice (ÅRL 5 kap. 8 § p. 5).
 *
 * Pure, from the year's FULL trial balance. An account is an impairment
 * account when its name says so ("nedskrivning"), as in BAS (1018, 1118,
 * 1318, 1369, ...): the register cannot carry these and the chart is the
 * only source that names them. One the register depreciates on may hold its
 * avskrivningar all the same (withoutSharedDepreciation).
 */
import { isAccumulatedContraAccount } from '@/lib/bookkeeping/accumulated-contra-accounts'
import { K2_BR_MAPPINGS, k2BrSectionForAccount } from '@/lib/bokslut/ixbrl/k2-mapper'
import { roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import type { WriteDownMovement } from '@/lib/bokslut/assets/value-adjustments'
import { isZeroOre, roundOre, sumOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import type { NoteEntry } from './types'
import { formatNoteKronor } from './pdf-format'
import type { HoldingRevaluations, HoldingVoucher, RevaluationChange } from './financial-asset-revaluations'
import { holdingWriteDowns, type HoldingWriteDowns } from './holding-write-downs'

type Row = Pick<
  TrialBalanceRow,
  'account_number' | 'account_name' | 'opening_debit' | 'opening_credit' | 'period_debit' | 'period_credit' | 'closing_debit' | 'closing_credit'
>

export const FINANCIAL_ASSETS_NOTE_TITLE = 'Finansiella anläggningstillgångar'

/** The heading of each post in the note on finansiella anläggningstillgångar, by the post's concept. */
export const FINANCIAL_POST_LABELS: Record<string, string> = {
  AndelarKoncernforetag: 'Andelar i koncernföretag',
  FordringarKoncernforetagLangfristiga: 'Fordringar hos koncernföretag',
  AndelarIntresseforetagGemensamtStyrdaForetag: 'Andelar i intresseföretag och gemensamt styrda företag',
  FordringarIntresseforetagGemensamtStyrdaForetagLangfristiga: 'Fordringar hos intresseföretag och gemensamt styrda företag',
  AgarintressenOvrigaForetag: 'Ägarintressen i övriga företag',
  FordringarOvrigaForetagAgarintresseLangfristiga: 'Fordringar hos övriga företag som det finns ett ägarintresse i',
  AndraLangfristigaVardepappersinnehav: 'Andra långfristiga värdepappersinnehav',
  LanDelagareNarstaende: 'Lån till delägare eller närstående',
  AndraLangfristigaFordringar: 'Andra långfristiga fordringar',
}

/** The row of a post's redovisat värde, which the iXBRL document tags as the post (financial-asset-note.ts). */
export const FINANCIAL_CARRYING_LABEL = 'Utgående redovisat värde'

const IMPAIRMENT_NAME = /nedskrivning/i

/**
 * Uppskjuten skattefordran (1370-1379) is a post of its own under K3 and is
 * disclosed with deferred tax (K3 kapitel 29), not as a holding.
 */
function isDeferredTaxAsset(account: string): boolean {
  return account >= '1370' && account <= '1379'
}

function isImpairment(row: Pick<Row, 'account_name'>): boolean {
  return IMPAIRMENT_NAME.test(row.account_name ?? '')
}

function moved(row: Row): boolean {
  return [row.opening_debit, row.opening_credit, row.period_debit, row.period_credit].some((n) => Math.abs(n || 0) >= 0.005)
}

const net = (debit: number | undefined, credit: number | undefined) => (debit || 0) - (credit || 0)

interface Movement {
  opening: number
  increase: number
  decrease: number
  closing: number
}

function sumMovement(rows: Row[]): Movement {
  return rows.reduce<Movement>(
    (acc, row) => ({
      opening: acc.opening + net(row.opening_debit, row.opening_credit),
      increase: acc.increase + (row.period_debit || 0),
      decrease: acc.decrease - (row.period_credit || 0),
      closing: acc.closing + net(row.closing_debit, row.closing_credit),
    }),
    { opening: 0, increase: 0, decrease: 0, closing: 0 },
  )
}

/** Whole kronor, rounded as the statements round them. */
const fmt = (n: number) => `${formatNoteKronor(roundWhole(n))} kr`

/** One balance sheet post of the finansiella anläggningstillgångar: its accounts of anskaffningsvärden and of nedskrivningar. */
interface FinancialPost {
  post: string
  label: string
  cost: Row[]
  impairment: Row[]
}

/**
 * The year's finansiella anläggningstillgångar per post, in balance sheet
 * order. K2 has no post for uppskjuten skattefordran: what 1370-1379 holds
 * is in Andra långfristiga fordringar there, so it is in that post's note too.
 */
function financialPosts(rows: readonly Row[], underK3: boolean): FinancialPost[] {
  const financial = rows.filter(
    (row) =>
      k2BrSectionForAccount(row.account_number, 'aktiebolag') === 'finansiellaAnlaggningstillgangar'
      && !(underK3 && isDeferredTaxAsset(row.account_number))
      && moved(row),
  )
  return K2_BR_MAPPINGS.flatMap((mapping) => {
    const label = FINANCIAL_POST_LABELS[mapping.concept]
    const inPost = financial.filter((row) =>
      mapping.ranges.some((range) => row.account_number >= range.start && row.account_number <= range.end),
    )
    if (!label || inPost.length === 0) return []
    return [
      {
        post: mapping.concept,
        label,
        cost: inPost.filter((row) => !isImpairment(row)),
        impairment: inPost.filter(isImpairment),
      },
    ]
  })
}

/** The post an account of the note is in, by its number. */
const postOfHolding = (underK3: boolean) => (account: string) =>
  k2BrSectionForAccount(account, 'aktiebolag') !== 'finansiellaAnlaggningstillgangar' || (underK3 && isDeferredTaxAsset(account))
    ? null
    : (K2_BR_MAPPINGS.find(({ concept, ranges }) => concept in FINANCIAL_POST_LABELS && ranges.some((range) => account >= range.start && account <= range.end))?.concept ?? null)

/** The accounts of finansiella anläggningstillgångar, whose verifikat of every year the note reads. */
export const FINANCIAL_ASSET_ACCOUNTS: readonly string[] = Array.from({ length: 100 }, (_, n) => String(1300 + n)).filter(
  (account) => postOfHolding(false)(account) !== null,
)

/**
 * The nedskrivningar booked straight on the holdings' accounts, per post
 * (holding-write-downs.ts). A post with a holding that was ever written up is
 * left as booked: a nedskrivning there takes the uppskrivning first, which
 * financial-asset-revaluations.ts reads.
 */
export function writeDownsOnHoldings(
  /** The company's chart: an account of nedskrivningar that is empty by now is in no trial balance. */
  chart: ReadonlyArray<Pick<Row, 'account_number' | 'account_name'>>,
  history: readonly HoldingVoucher[],
  yearStarts: readonly string[],
  underK3: boolean,
  revaluations?: HoldingRevaluations,
): ReadonlyMap<string, HoldingWriteDowns> {
  const impairments = new Set(chart.filter(isImpairment).map((account) => account.account_number))
  const posts = holdingWriteDowns(history, yearStarts, { postOf: postOfHolding(underK3), isImpairment: (account) => impairments.has(account) })
  for (const account of revaluations?.opening.keys() ?? []) posts.delete(postOfHolding(underK3)(account) ?? '')
  return posts
}

/** What the note reads as nedskrivningar, or as less sold, on the holdings' own accounts, for the user to judge. */
export function writeDownsOnHoldingsWarnings(writeDowns: ReadonlyMap<string, HoldingWriteDowns>): string[] {
  return [...writeDowns].flatMap(([post, of]) => {
    const told = (text: string) => `Noten ${FINANCIAL_ASSETS_NOTE_TITLE}, posten ${FINANCIAL_POST_LABELS[post]}: ${text}`
    return [
      ...(of.assumed >= 0.005
        ? [
            told(`${fmt(of.assumed)} av årets återförda eller omförda nedskrivningar finns inte som nedskrivning i bokföringen. Noten räknar med att innehaven var nedskrivna med det beloppet vid årets ingång. Var de nedskrivna med mer är anskaffningsvärdet högre än noten visar (ÅRL 5 kap. 8 §).`),
          ]
        : []),
      ...(of.excess >= 0.005
        ? [
            told(`årets återföring är ${fmt(of.excess)} större än de nedskrivningar som bokföringen visar på posten, och beloppet står som tillkommande i noten. Mer än nedskrivningen får inte återföras (ÅRL 4 kap. 5 och 6 §§). Stäm av det mot innehavet, och rätta bokföringen om återföringen är för stor.`),
          ]
        : []),
      ...(of.interpreted.length > 0
        ? [
            told(`verifikat ${of.interpreted.join(', ')} räknas som nedskrivningar eller återföringar, efter sin text och sina konton. Stäm av att det stämmer.${of.interpretedInYear ? ' Årets nedskrivningar och återföringar ska stå på resultatkontona för nedskrivningar (8070, 8170 eller 8270) och återföringar (8080, 8180 eller 8280), annars hamnar de i fel post i resultaträkningen.' : ''}`),
          ]
        : []),
      ...(of.corrected >= 0.005
        ? [
            told(`verifikat ${of.corrections.join(', ')} ökar posten mot resultatet av en försäljning, utan betalning. Det räknas som en rättelse av årets avgående belopp (${fmt(of.corrected)}), inte som ett köp.`),
          ]
        : []),
      ...(of.partSold
        ? [
            told('en del av det som står på ett konto med nedskrivna innehav har sålts eller tagits ut. Bokföringen visar inte om något av nedskrivningen hörde till den delen, och noten räknar med att hela nedskrivningen hör till resten. Stäm av det mot innehaven (ÅRL 5 kap. 8 §).'),
          ]
        : []),
      ...(of.allSold
        ? [
            told('allt som stod kvar på ett konto med nedskrivna innehav har sålts, tagits ut eller betalats, och noten räknar med att nedskrivningen följde med. Finns något av det kvar, till exempel ett innehav som är nedskrivet till noll eller en fordran som inte är betald i sin helhet, ska det stå kvar i noten (ÅRL 5 kap. 8 §). Bokför i så fall om nedskrivningen till ett eget konto för ackumulerade nedskrivningar, till exempel 1358 eller 1389, med datum i räkenskapsåret.'),
          ]
        : []),
      ...(of.unsettled.length > 0
        ? [
            told(`verifikat ${of.unsettled.join(', ')} rör nedskrivna innehav, och bokföringen visar inte säkert hur nedskrivningen ska stå i noten. En del av den kan därför vara inräknad i anskaffningsvärdet i stället för att stå för sig. Det redovisade värdet stämmer. Stäm av det mot innehaven (ÅRL 5 kap. 8 §).`),
          ]
        : []),
    ]
  })
}

/** The year's movement on accounts of one kind, without what only went in and out (internalMovement). */
function yearsMovement(rows: Row[], vouchers: readonly WriteDownVoucher[], movedBetween: MovedBetween): Movement {
  const sum = sumMovement(rows)
  const internal = internalMovement(accountsOf(rows), vouchers, movedBetween)
  const taken = Math.max(0, Math.min(internal, sum.increase, -sum.decrease))
  return { ...sum, increase: roundOre(sum.increase - taken), decrease: roundOre(sum.decrease + taken) }
}

const accountsOf = (rows: readonly Row[]) => new Set(rows.map((row) => row.account_number))

/**
 * What the note left out as moved within a post, per post, for the user to
 * judge: the ledger cannot tell that from one holding exchanged for another
 * at the same amount, and an exchange is both an acquisition and a disposal.
 */
export function financialMoveWithinPostWarnings(
  rows: readonly Row[],
  vouchers: readonly WriteDownVoucher[],
  underK3: boolean,
): string[] {
  const undone = new Set(vouchers.flatMap((voucher) => (voucher.reverses_id ? [voucher.id, voucher.reverses_id] : [])))
  return financialPosts(rows, underK3).flatMap(({ label, cost, impairment }) => {
    const movedBetween = holdingsMovedWithin(accountsOf([...cost, ...impairment]))
    const moves = vouchers
      .filter((voucher) => !undone.has(voucher.id))
      .map((voucher) => ({ voucher: voucher.voucher, amount: movedBetween(accountsOf(cost), voucher) }))
      .filter((move) => move.amount >= 0.005)
    if (moves.length === 0) return []
    const named = moves.map((move) => `${move.voucher ?? 'utan nummer'} (${fmt(move.amount)})`).join(', ')
    return [
      `Noten Finansiella anläggningstillgångar: verifikat ${named} flyttar belopp mellan konton i posten ${label}. Det räknas som en omföring inom posten, inte som ett köp och en försäljning. Var det ett byte av ett innehav mot ett annat ska noten visa båda (ÅRL 5 kap. 8 §): rätta då bokföringen så att försäljningen och köpet står i var sitt verifikat.`,
    ]
  })
}

const isZero = (amounts: Movement | PostRevaluation) => Object.values(amounts).every((value: number) => Math.abs(value) < 0.005)

/** The uppskrivningar on a post's accounts of anskaffningsvärden over the year. */
interface PostRevaluation {
  opening: number
  written: number
  /** Moved with a holding from another post, and to one. */
  came: number
  went: number
  /** Taken back or gone with what was sold, and back again by a storno. */
  released: number
  restored: number
  closing: number
}

function revaluationOf(cost: readonly Row[], revaluations: HoldingRevaluations | undefined): PostRevaluation {
  const accounts = accountsOf(cost)
  const isIn = (account: string | undefined) => account !== undefined && accounts.has(account)
  const sum = (isOne: (change: RevaluationChange) => boolean) => sumOre((revaluations?.changes ?? []).filter(isOne).map(({ amount }) => amount))
  const opening = sumOre([...accounts].map((account) => revaluations?.opening.get(account) ?? 0))
  const written = sum(({ from, to }) => from === undefined && isIn(to))
  const came = sum(({ from, to }) => from !== undefined && !isIn(from) && isIn(to))
  const went = sum(({ from, to }) => isIn(from) && to !== undefined && !isIn(to))
  const released = sum(({ from, to, amount }) => isIn(from) && to === undefined && amount > 0)
  const restored = -sum(({ from, to, amount }) => isIn(from) && to === undefined && amount < 0)
  return { opening, written, came, went, released, restored, closing: roundOre(opening + written + came + restored - went - released) }
}

/**
 * A post's anskaffningsvärden, without the uppskrivningar booked on the same
 * accounts. A purchase and a sale netted on one line can leave less than the
 * uppskrivning that came or went with them: the difference then belongs to
 * the other row.
 */
function withoutRevaluation(cost: Movement, { opening, written, came, went, released, restored, closing }: PostRevaluation): Movement {
  const increase = cost.increase - written - came - restored
  const decrease = cost.decrease + went + released
  return {
    opening: roundOre(cost.opening - opening),
    increase: roundOre(Math.max(0, increase) + Math.max(0, decrease)),
    decrease: roundOre(Math.min(0, increase) + Math.min(0, decrease)),
    closing: roundOre(cost.closing - closing),
  }
}

/** A post's anskaffningsvärden and nedskrivningar, with the nedskrivningar booked on the holdings' own accounts moved from the first to the second. */
function withWriteDownsApart(cost: Movement, impairment: Movement, onHoldings: HoldingWriteDowns | undefined): { cost: Movement; impairment: Movement } {
  if (!onHoldings) return { cost, impairment }
  const { opening, written, released, left, movedOut, movedIn, corrected } = onHoldings
  const closing = opening + written + movedIn - released - left - movedOut
  return {
    cost: {
      opening: roundOre(cost.opening + opening),
      increase: roundOre(cost.increase - released - movedOut - corrected),
      decrease: roundOre(cost.decrease + written + movedIn + corrected - left),
      closing: roundOre(cost.closing + closing),
    },
    impairment: {
      opening: roundOre(impairment.opening - opening),
      increase: roundOre(impairment.increase + released + left - movedIn),
      decrease: roundOre(impairment.decrease - written + movedOut),
      closing: roundOre(impairment.closing - closing),
    },
  }
}

/** Whether the year's ledger has finansiella anläggningstillgångar the note shows. */
export function holdsFinancialFixedAssets(rows: readonly Row[], underK3: boolean): boolean {
  return financialPosts(rows, underK3).length > 0
}

/** Whether a holding was written up in the year (ÅRL 5 kap. 8 § första stycket 6). */
export function holdingsRevaluedInYear(rows: readonly Row[], revaluations: HoldingRevaluations): boolean {
  return financialPosts(rows, true).some(({ cost }) => revaluationOf(cost, revaluations).written >= 0.005)
}

/**
 * What the note on uppskrivna holdings cannot read from the books, for the
 * user to judge (HoldingRevaluations). An uppskrivningsfond from before the
 * books is told of when it is more than the uppskrivningar the tables of the
 * other anläggningstillgångar open on (`statedElsewhere`).
 */
export function holdingRevaluationWarnings(
  rows: readonly Row[],
  revaluations: HoldingRevaluations,
  statedElsewhere: number,
): string[] {
  const posts = financialPosts(rows, true)
  const held = accountsOf(posts.flatMap(({ cost }) => cost))
  const postOf = (account: string) => K2_BR_MAPPINGS.find(({ ranges }) => ranges.some((range) => account >= range.start && account <= range.end))?.concept ?? ''
  const verifikat = (numbers: readonly string[]) => `verifikat ${[...new Set(numbers)].join(', ')}`
  const parts = revaluations.unexplained.filter((part) => [part.account, ...part.movedTo].some((account) => held.has(account)))
  const warnings = [...new Set(parts.map((part) => postOf(part.account)))].flatMap((post) => {
    const ofPost = parts.filter((part) => postOf(part.account) === post)
    const told = (of: typeof parts, did: string, advice = '') =>
      of.length === 0
        ? []
        : [
            `Noten ${FINANCIAL_ASSETS_NOTE_TITLE}: i posten ${FINANCIAL_POST_LABELS[post]} fanns en uppskrivning på upp till ${fmt(Math.max(...of.map((part) => part.revalued)))} när ${verifikat(of.map((part) => part.voucher))} ${did}. Bokföringen visar inte säkert hur mycket av den som gick med, och noten räknar med ${fmt(sumOre(of.map((part) => part.leaves)))}. Stäm av det mot innehavet (ÅRL 5 kap. 8 §).${advice}`,
          ]
    return [
      ...told(
        ofPost.filter((part) => part.movedTo.length === 0),
        'minskade innehaven',
        ' Såldes den uppskrivna tillgången ska uppskrivningsfonden minskas i motsvarande utsträckning (ÅRL 4 kap. 8 §), och noten läser beloppet där när bokföringen visar vilken försäljning det gäller.',
      ),
      ...told(
        ofPost.filter((part) => part.movedTo.some((account) => postOf(account) !== post)),
        'flyttade innehav till en annan post',
      ),
    ]
  })
  const unread = revaluations.unread.filter(({ accounts }) => accounts.some((account) => held.has(account)))
  if (unread.length > 0) {
    warnings.push(
      `Noten ${FINANCIAL_ASSETS_NOTE_TITLE}: ${verifikat(unread.map(({ voucher }) => voucher))} sätter av till uppskrivningsfonden och ökar flera anläggningstillgångar. Bokföringen visar inte vilken av dem som skrevs upp, så noten räknar uppskrivningen som anskaffningsvärde. Bokförs uppskrivningen i ett eget verifikat visar noten den för sig (ÅRL 5 kap. 8 §).`,
    )
  }
  const heldBefore = posts.some(({ cost }) => sumMovement(cost).opening >= 0.005)
  if (revaluations.reserveBroughtIn > statedElsewhere + 1 && heldBefore) {
    warnings.push(
      `Uppskrivningsfonden har ${fmt(revaluations.reserveBroughtIn)} från en ingående balans, utan ett verifikat som visar vilken tillgång som skrevs upp. Var det en finansiell anläggningstillgång räknar noten ${FINANCIAL_ASSETS_NOTE_TITLE} uppskrivningen som anskaffningsvärde, fast den ska stå för sig (ÅRL 5 kap. 8 §).`,
    )
  }
  return warnings
}

/** The note on finansiella anläggningstillgångar, K2 and K3 alike, or null when the year has none. */
export function buildFinancialFixedAssetsNote(
  rows: readonly Row[],
  noteNumber: number,
  opts: {
    underK3: boolean
    /** The year's verifikat on the accounts. */
    vouchers?: readonly WriteDownVoucher[]
    /** The nedskrivningar on the holdings' own accounts (writeDownsOnHoldings). */
    writeDowns?: ReadonlyMap<string, HoldingWriteDowns>
    /** K3: the uppskrivningar on the accounts, which are no anskaffningsvärden. */
    revaluations?: HoldingRevaluations
    /** The post as the balance sheet prints it, in whole kronor. */
    balanceSheetPost?: (post: string) => number | null | undefined
  },
): NoteEntry | null {
  const blocks: string[] = []
  const posts: string[] = []
  for (const { post, label, cost: costRows, impairment: impairmentRows } of financialPosts(rows, opts.underK3)) {
    const inPost = accountsOf([...costRows, ...impairmentRows])
    const revaluation = revaluationOf(costRows, opts.revaluations)
    const { cost, impairment } = withWriteDownsApart(
      withoutRevaluation(yearsMovement(costRows, opts.vouchers ?? [], holdingsMovedWithin(inPost)), revaluation),
      yearsMovement(impairmentRows, opts.vouchers ?? [], holdingsWriteDownsMovedWithin(inPost)),
      opts.writeDowns?.get(post),
    )
    if (isZero(cost) && isZero(revaluation) && isZero(impairment)) continue
    const lines = [
      label,
      `  Ingående anskaffningsvärde: ${fmt(cost.opening)}`,
      `  Tillkommande: ${fmt(cost.increase)}`,
      `  Avgående: ${fmt(cost.decrease)}`,
      `  Utgående anskaffningsvärde: ${fmt(cost.closing)}`,
    ]
    if (!isZero(revaluation)) {
      lines.push(
        `  Ingående uppskrivningar: ${fmt(revaluation.opening)}`,
        `  Årets uppskrivningar: ${fmt(revaluation.written)}`,
        ...(isZeroOre(revaluation.came - revaluation.went) ? [] : [`  Omklassificerade uppskrivningar: ${fmt(revaluation.came - revaluation.went)}`]),
        `  Återförda och avgående uppskrivningar: ${fmt(revaluation.restored - revaluation.released)}`,
        `  Utgående uppskrivningar: ${fmt(revaluation.closing)}`,
      )
    }
    if (!isZero(impairment)) {
      lines.push(
        `  Ingående nedskrivningar: ${fmt(impairment.opening)}`,
        `  Årets nedskrivningar: ${fmt(impairment.decrease)}`,
        `  Återförda och avgående nedskrivningar: ${fmt(impairment.increase)}`,
        `  Utgående nedskrivningar: ${fmt(impairment.closing)}`,
      )
    }
    // The redovisat värde is the balance sheet post, so it prints that
    // figure: the balance sheet may put a krona of rounding on a post.
    const carrying = cost.closing + revaluation.closing + impairment.closing
    const printed = opts.balanceSheetPost?.(post)
    const tied = typeof printed === 'number' && Math.abs(printed - carrying) <= 1.5
    lines.push(`  ${FINANCIAL_CARRYING_LABEL}: ${fmt(tied ? printed : carrying)}`)
    blocks.push(lines.join('\n'))
    posts.push(post)
  }
  if (blocks.length === 0) return null
  return { number: noteNumber, title: FINANCIAL_ASSETS_NOTE_TITLE, body: blocks.join('\n\n'), posts }
}

/**
 * Whether the year's books hold nedskrivningar of immateriella or
 * materiella anläggningstillgångar (ÅRL 4 kap. 5 §, K3 kapitel 27): an
 * impairment account of 1000-1299 at the start of the year or moved in it,
 * or a write-down of the register, whatever account it is on. These are the
 * nedskrivningar the notes on anläggningstillgångar disclose. Finansiella
 * anläggningstillgångar (13xx) are not read here: chapter 11 values its own
 * (27.1 c), and andelar i dotter-, intresse- och gemensamt styrda företag
 * are holdsShareImpairments'.
 */
export function holdsFixedAssetImpairments(rows: readonly Row[], registered: RegisteredWriteDowns = new Map()): boolean {
  return holdsRegisteredWriteDowns(registered) || rows.some((row) => isTangibleImpairmentAccount(row) && moved(row))
}

/**
 * The balance sheet posts of the finansiella anläggningstillgångar K3
 * kapitel 27 covers: andelar i dotter-, intresse- och gemensamt styrda
 * företag (27.1 c). Ägarintressen i övriga företag and every other
 * finansiell anläggningstillgång are chapter 11's.
 */
const CHAPTER_27_SHARE_POSTS = ['AndelarKoncernforetag', 'AndelarIntresseforetagGemensamtStyrdaForetag']

/**
 * Whether the year's ledger holds nedskrivningar of andelar i dotter-,
 * intresse- or gemensamt styrda företag (ÅRL 4 kap. 5 §, K3 27.1 c): an
 * impairment account of those posts (BAS 1318, 1332, 1334) at the start of
 * the year or moved in it, or one booked straight on the holdings' own
 * accounts, as the note shows it (writeDownsOnHoldings).
 */
export function holdsShareImpairments(rows: readonly Row[], writeDowns: ReadonlyMap<string, HoldingWriteDowns> = new Map()): boolean {
  if (CHAPTER_27_SHARE_POSTS.some((post) => (writeDowns.get(post)?.opening ?? 0) >= 0.005 || (writeDowns.get(post)?.written ?? 0) >= 0.005)) return true
  const ranges = K2_BR_MAPPINGS.filter((mapping) => CHAPTER_27_SHARE_POSTS.includes(mapping.concept)).flatMap(
    (mapping) => mapping.ranges,
  )
  return rows.some(
    (row) =>
      isImpairment(row)
      && moved(row)
      && ranges.some((range) => row.account_number >= range.start && row.account_number <= range.end),
  )
}

/** What the register booked on one write-down account in the year, by account number. */
export type RegisteredWriteDowns = ReadonlyMap<string, WriteDownMovement>

const holdsRegisteredWriteDowns = (registered: RegisteredWriteDowns) =>
  [...registered.values()].some((m) => m.opening !== 0 || m.writtenDown !== 0 || m.reversed !== 0 || m.disposed !== 0 || m.closing !== 0)

function isTangibleImpairmentAccount(row: Row): boolean {
  return row.account_number >= '1000' && row.account_number < '1300' && isImpairment(row)
}

/** The accounts of 1000-1299 that can hold accumulated avskrivningar. */
export interface DepreciationAccounts {
  /** Those that hold no nedskrivningar by their names. */
  own: ReadonlySet<string>
  /**
   * The write-down accounts that can hold them too: those the register
   * depreciates on (an asset registered on 1228), then those named for both
   * ("Ackumulerade av- och nedskrivningar").
   */
  shared: ReadonlySet<string>
}

export function depreciationAccountsOf(
  rows: readonly Row[],
  /** The accounts the register depreciates on. */
  accumulated: ReadonlySet<string>,
): DepreciationAccounts {
  const onRegister = (row: Row) => accumulated.has(row.account_number)
  const own = rows.filter(
    (row) =>
      row.account_number >= '1000' && row.account_number < '1300' && !isImpairment(row)
      && (onRegister(row) || isNamedForDepreciation(row) || isAccumulatedContraAccount(row.account_number)),
  )
  const writeDownRows = rows.filter(isTangibleImpairmentAccount)
  return { own: accountsOf(own), shared: accountsOf([...writeDownRows.filter(onRegister), ...writeDownRows.filter(isNamedForDepreciation)]) }
}

/** BAS 78xx, the cost of an avskrivning; a nedskrivning costs 77xx. */
const isDepreciationCost = (account: string) => account.startsWith('78')

/** A verifikat without its avskrivningar: what it books on their cost, taken off its lines on the accounts, the shared ones last. */
export function withoutDepreciation<T extends WriteDownVoucher>(voucher: T, { own, shared }: DepreciationAccounts): T {
  const lines = voucher.lines.map((line) => ({ ...line }))
  const cost = lines.filter((line) => isDepreciationCost(line.account_number))
  const onAccounts = [...own, ...shared].flatMap((account) => lines.filter((line) => line.account_number === account))
  for (const [side, against] of [['credit', 'debit'], ['debit', 'credit']] as const) {
    let left = cost.reduce((sum, line) => sum + (line[against] || 0), 0)
    for (const line of onAccounts) {
      const taken = Math.min(left, line[side] || 0)
      line[side] = roundOre((line[side] || 0) - taken)
      left -= taken
    }
  }
  return { ...voucher, lines }
}

/** What the year's verifikat book as avskrivningar on each account (withoutDepreciation), a reversed one on both sides. */
export type BookedDepreciation = ReadonlyMap<string, { credit: number; debit: number }>

export function bookedDepreciation(vouchers: readonly WriteDownVoucher[], accounts: DepreciationAccounts): BookedDepreciation {
  const booked = new Map<string, { credit: number; debit: number }>()
  for (const voucher of vouchers) {
    const { lines } = withoutDepreciation(voucher, accounts)
    voucher.lines.forEach(({ account_number: account, credit, debit }, i) => {
      const sum = booked.get(account) ?? { credit: 0, debit: 0 }
      booked.set(account, { credit: roundOre(sum.credit + credit - lines[i].credit), debit: roundOre(sum.debit + debit - lines[i].debit) })
    })
  }
  return booked
}

/** The note's accumulated avskrivningar in a post at the start of the year, and in it what came in (`written`) and left with an asset. */
export type NoteDepreciation = Pick<Remainder, 'opening' | 'written' | 'released'>

/**
 * The trial balance without the avskrivningar on the shared accounts. The
 * year's are what its verifikat book. At the start of the year, and in or
 * gone with an asset, they are the note's that the post's own accounts of
 * avskrivningar do not hold, a krona more or less being rounding. What a
 * shared account has left is what the register wrote down on it and
 * nedskrivningar booked by hand, as on any write-down account.
 */
export function withoutSharedDepreciation<T extends Row>(
  rows: readonly T[],
  { own, shared }: DepreciationAccounts,
  books: {
    yearsDepreciation: BookedDepreciation
    note: ReadonlyMap<string, NoteDepreciation>
    registered: RegisteredWriteDowns
    postOfAccount: (account: string) => string | null
  },
): T[] {
  const { registered } = books
  const withoutYears = (row: T): T => {
    const { credit, debit } = books.yearsDepreciation.get(row.account_number) ?? { credit: 0, debit: 0 }
    return {
      ...row,
      period_credit: roundOre((row.period_credit || 0) - credit),
      period_debit: roundOre((row.period_debit || 0) - debit),
      closing_credit: roundOre((row.closing_credit || 0) - credit + debit),
    }
  }
  const without = new Map<string, T>()
  for (const [post, note] of books.note) {
    const inPost = rows.filter((row) => books.postOfAccount(row.account_number) === post).map(withoutYears)
    const left = { ...note }
    for (const row of inPost.filter((candidate) => own.has(candidate.account_number))) {
      const held = remainderOf(row, registered)
      left.opening -= held.opening
      left.written -= held.written
      left.released -= held.released
    }
    const take = (row: T, part: keyof NoteDepreciation) => {
      const most = Math.max(0, remainderOf(row, registered)[part])
      const taken = left[part] >= most - 1 ? most : Math.max(0, left[part])
      left[part] -= taken
      return taken
    }
    for (const row of [...shared].flatMap((account) => inPost.filter((candidate) => candidate.account_number === account))) {
      const taken = { opening: take(row, 'opening'), written: take(row, 'written'), released: take(row, 'released') }
      without.set(row.account_number, {
        ...row,
        opening_credit: roundOre((row.opening_credit || 0) - taken.opening),
        period_credit: roundOre((row.period_credit || 0) - taken.written),
        period_debit: roundOre((row.period_debit || 0) - taken.released),
        closing_credit: roundOre((row.closing_credit || 0) - taken.opening - taken.written + taken.released),
      })
    }
  }
  return rows.map((row) => without.get(row.account_number) ?? row)
}

/**
 * What the note makes of each shared account withoutSharedDepreciation read,
 * for the user to judge: the balance at the start of the year does not say
 * how much of it was written down, only the register does.
 */
export function sharedAccountWarnings(
  shared: ReadonlySet<string>,
  rows: readonly Row[],
  /** The same rows without the avskrivningar. */
  without: readonly Row[],
  /** The label of the account's post, when the note has a table for it. */
  labelOf: (account: string) => string | undefined,
): string[] {
  return without.flatMap((row, i) => {
    const label = shared.has(row.account_number) ? labelOf(row.account_number) : undefined
    const depreciation = roundOre((rows[i].opening_credit || 0) - (row.opening_credit || 0))
    const { opening, written } = remainderOf(row, new Map())
    if (label === undefined || Math.max(depreciation, opening, written) < 0.005) return []
    return [
      `Anläggningsnoten för ${label}: konto ${row.account_number} kan ha både avskrivningar och nedskrivningar. Av det som fanns där vid årets ingång räknar noten ${fmt(depreciation)} som avskrivningar, efter anläggningsregistret, och ${fmt(opening)} som nedskrivningar. Av det som bokförts där under året räknar den ${fmt(written)} som nedskrivningar. Stämmer det inte, rätta registret: en tillgång saknas där, eller så är redan avskrivet belopp fel. Har kontot bara avskrivningar, ge det ett namn utan ordet nedskrivningar.`,
    ]
  })
}

/**
 * For the ledger's note on nedskrivningar: the accounts in it whose names say
 * they hold avskrivningar too. The register has no asset in their posts, so
 * nothing tells the two apart.
 */
export function combinedAccountsInLedgerNoteWarnings(rows: readonly Row[], registered: RegisteredWriteDowns): string[] {
  return outsideRegister(rows, registered)
    .filter(({ name }) => isNamedForDepreciation({ account_name: name }))
    .map(
      ({ account }) =>
        `Noten Nedskrivningar av anläggningstillgångar: konto ${account} har enligt sitt namn både avskrivningar och nedskrivningar, och noten visar allt på kontot som nedskrivningar. Lägg in tillgångarna i anläggningsregistret, så visar noten avskrivningarna för sig.`,
    )
}

/** One write-down account's nedskrivningar booked outside the register (positive amounts). */
interface OutsideRegister {
  account: string
  name: string
  opening: number
  written: number
  released: number
  closing: number
}

/**
 * The ledger's write-down accounts of 1000-1299 less what the register
 * booked on them. An account whose remainder does not add up as a
 * write-down (the register holds more than the ledger) is left out: the
 * note cannot show it, and the asset note's tie-out reports it instead.
 */
function outsideRegister(rows: readonly Row[], registered: RegisteredWriteDowns): OutsideRegister[] {
  const out: OutsideRegister[] = []
  for (const row of rows) {
    if (!isTangibleImpairmentAccount(row)) continue
    const remainder = remainderOf(row, registered)
    if (isNothing(remainder) || !addsUpAsWriteDown(remainder)) continue
    out.push({ account: row.account_number, name: row.account_name, ...remainder })
  }
  return out
}

type Remainder = Omit<OutsideRegister, 'account' | 'name'>

const emptyRow = (account: string): Row => ({
  account_number: account,
  account_name: '',
  opening_debit: 0,
  opening_credit: 0,
  period_debit: 0,
  period_credit: 0,
  closing_debit: 0,
  closing_credit: 0,
})

/** What one write-down account holds beyond what the register booked on it. */
function remainderOf(row: Row, registered: RegisteredWriteDowns): Remainder {
  const booked = registered.get(row.account_number)
  return {
    opening: roundOre(-net(row.opening_debit, row.opening_credit) - (booked?.opening ?? 0)),
    written: roundOre((row.period_credit || 0) - (booked?.writtenDown ?? 0)),
    released: roundOre((row.period_debit || 0) - (booked?.reversed ?? 0) - (booked?.disposed ?? 0)),
    closing: roundOre(-net(row.closing_debit, row.closing_credit) - (booked?.closing ?? 0)),
  }
}

const parts = (remainder: Remainder) => [remainder.opening, remainder.written, remainder.released, remainder.closing]
const isNothing = (remainder: Remainder) => parts(remainder).every((value) => Math.abs(value) < 0.005)
const addsUpAsWriteDown = (remainder: Remainder) => parts(remainder).every((value) => value >= -0.005)

/** What the write-down accounts of one balance sheet post hold beyond the register (positive amounts). */
export interface PostWriteDownsOutsideRegister extends Remainder {
  /** The accounts summed: the ledger note leaves them to the post's table. */
  accounts: string[]
}

/**
 * The same remainder summed per balance sheet post, for the K2 note: its
 * table per post shows every nedskrivning of the post, the register's and
 * what the ledger holds beyond it (k2-fixed-asset-note.ts). Summed over the
 * post and judged there, not per account: a balance the register holds on
 * one write-down account of the post and the ledger on another nets out, and
 * the post then keeps its accounts with nothing beyond the register, so the
 * ledger note does not show the same nedskrivning again. A post whose sum
 * does not add up as a write-down is left out: its accounts stay with the
 * ledger note, account by account as above, and the tie-out reports the rest.
 *
 * `written` and `released` are the year's credits and debits on the
 * accounts: a movement between two of them, and a voucher with its storno,
 * are in both (withoutInternalMovements takes them out).
 */
export function writeDownsOutsideRegisterByPost(
  rows: readonly Row[],
  registered: RegisteredWriteDowns,
  postOfAccount: (account: string) => string | null,
): Map<string, PostWriteDownsOutsideRegister> {
  const sums = new Map<string, PostWriteDownsOutsideRegister>()
  const differs = new Set<string>()
  const add = (account: string, remainder: Remainder) => {
    const post = postOfAccount(account)
    if (!post) return
    if (!isNothing(remainder)) differs.add(post)
    const sum = sums.get(post) ?? { opening: 0, written: 0, released: 0, closing: 0, accounts: [] }
    sums.set(post, {
      opening: roundOre(sum.opening + remainder.opening),
      written: roundOre(sum.written + remainder.written),
      released: roundOre(sum.released + remainder.released),
      closing: roundOre(sum.closing + remainder.closing),
      accounts: [...sum.accounts, account],
    })
  }
  const onLedger = new Set<string>()
  for (const row of rows) {
    onLedger.add(row.account_number)
    if (isTangibleImpairmentAccount(row)) add(row.account_number, remainderOf(row, registered))
  }
  // An account the register wrote down on that the trial balance does not
  // list (nothing on it any more): the ledger holds nothing there, and what
  // the register holds must still be taken off the post's other accounts.
  // An account that is listed is read by its name only, as everywhere here:
  // one the company named itself may hold avskrivningar too.
  for (const account of registered.keys()) {
    if (!onLedger.has(account)) add(account, remainderOf(emptyRow(account), registered))
  }
  for (const [post, sum] of sums) {
    if (!differs.has(post) || !addsUpAsWriteDown(sum)) sums.delete(post)
  }
  return sums
}

/** A year's verifikat as far as the notes' accounts need it. */
export interface WriteDownVoucher {
  id: string
  /** Its number as printed ("A12"), for a message about it. */
  voucher?: string | null
  /** The verifikat this one reverses (a storno), or null. */
  reverses_id: string | null
  /** 'opening_balance' marks a year's ingående balans, which is no movement of the year. */
  source_type?: string | null
  lines: ReadonlyArray<{ account_number: string; debit: number; credit: number }>
}

/** A post whose write-down accounts were both credited and debited beyond the register: the vouchers must say why. */
export function hasBothWriteDownMovements(sum: Pick<PostWriteDownsOutsideRegister, 'written' | 'released'>): boolean {
  return sum.written >= 0.005 && sum.released >= 0.005
}

/** How much of a verifikat only moved a balance from one of the accounts to another: the part its own lines prove. */
type MovedBetween = (accounts: ReadonlySet<string>, voucher: WriteDownVoucher) => number

/**
 * Write-down accounts: what the verifikat credited them beyond what its
 * other lines debit (a nedskrivning has its cost, or the asset it came with,
 * on the debit side). A verifikat that books a nedskrivning on one account
 * and an återföring on another, each against the result, moves nothing and
 * keeps both.
 */
const writeDownsMovedBetween: MovedBetween = (accounts, voucher) => {
  let debit = 0
  let credit = 0
  let otherDebit = 0
  for (const line of voucher.lines) {
    if (accounts.has(line.account_number)) {
      debit += line.debit || 0
      credit += line.credit || 0
    } else {
      otherDebit += line.debit || 0
    }
  }
  return Math.max(0, Math.min(debit, credit - otherDebit))
}

/**
 * Accounts of anskaffningsvärden: a holding sold and another bought in one
 * verifikat also credits one account and debits another, with the money, the
 * claim or the gain on its other lines, and a holding that leaves for another
 * post while another comes in does the same. So a balance only moved when
 * every line is on the post itself (inPost: its anskaffningsvärden and its
 * nedskrivningar) and one account rose by what another fell, or by more, with
 * its nedskrivning put on an account of its own; anything else stays as
 * booked. A new holding taken up at the old one's carrying amount, its
 * nedskrivningar on the other lines, is an exchange. A storno has the same
 * lines the other way, and is what the verifikat it takes back was.
 */
const holdingsMovedWithin = (inPost: ReadonlySet<string>): MovedBetween => (accounts, voucher) => {
  const net = new Map<string, number>()
  for (const line of voucher.lines) {
    if (!inPost.has(line.account_number)) return 0
    if (!accounts.has(line.account_number)) continue
    net.set(line.account_number, (net.get(line.account_number) ?? 0) + (line.debit || 0) - (line.credit || 0))
  }
  let raised = 0
  let lowered = 0
  for (const amount of net.values()) {
    raised += Math.max(0, amount)
    lowered += Math.max(0, -amount)
  }
  const [to, from] = voucher.reverses_id ? [lowered, raised] : [raised, lowered]
  return to - from > -0.005 ? from : 0
}

/** The holdings' nedskrivningar: as any write-down, and they also move with a holding that does. */
const holdingsWriteDownsMovedWithin = (inPost: ReadonlySet<string>): MovedBetween => (accounts, voucher) =>
  Math.max(writeDownsMovedBetween(accounts, voucher), holdingsMovedWithin(inPost)(accounts, voucher))

/**
 * What the year's verifikat put on both sides of the accounts without
 * anything coming in or going out:
 *   - a verifikat that moves a balance from one of the accounts to another
 *     (movedBetween, by the kind of accounts);
 *   - a verifikat and its storno, both in the year, cancel each other (a
 *     write-down posted through the register and reversed again is in the
 *     ledger twice and in the register not at all).
 * A year's ingående balans is no movement and is not read. One that was
 * replaced is: the trial balance leaves out the year's own only, so the
 * replaced one and its storno are in the year's debits and credits.
 */
function internalMovement(
  accounts: ReadonlySet<string>,
  vouchers: readonly WriteDownVoucher[],
  movedBetween: MovedBetween,
): number {
  const byId = new Map(vouchers.map((voucher) => [voucher.id, voucher]))
  const reversed = new Set(vouchers.map((voucher) => voucher.reverses_id))
  // Per verifikat: what it credited and debited on the accounts once a
  // movement between them is taken out.
  const net = new Map<string, { credit: number; debit: number }>()
  let internal = 0
  for (const voucher of vouchers) {
    if (voucher.source_type === 'opening_balance' && !reversed.has(voucher.id)) continue
    let debit = 0
    let credit = 0
    for (const line of voucher.lines) {
      if (!accounts.has(line.account_number)) continue
      debit += line.debit || 0
      credit += line.credit || 0
    }
    const moved = movedBetween(accounts, voucher)
    internal += moved
    net.set(voucher.id, { credit: credit - moved, debit: debit - moved })
  }
  for (const storno of vouchers) {
    const original = storno.reverses_id ? byId.get(storno.reverses_id) : undefined
    if (!original) continue
    const was = net.get(original.id)
    const undone = net.get(storno.id)
    if (!was || !undone) continue
    internal += Math.min(was.credit, undone.debit) + Math.min(was.debit, undone.credit)
  }
  return internal
}

/**
 * The posts' write-downs beyond the register without the movements that are
 * neither a nedskrivning nor an återföring (internalMovement). Both are in
 * the accounts' credits and in their debits, and the post's table would
 * otherwise show them as a nedskrivning and an återföring of the same amount.
 */
export function withoutInternalMovements(
  outside: ReadonlyMap<string, PostWriteDownsOutsideRegister>,
  vouchers: readonly WriteDownVoucher[],
): Map<string, PostWriteDownsOutsideRegister> {
  const result = new Map<string, PostWriteDownsOutsideRegister>()
  for (const [post, sum] of outside) {
    const internal = internalMovement(new Set(sum.accounts), vouchers, writeDownsMovedBetween)
    const taken = roundOre(Math.min(internal, sum.written, sum.released))
    result.set(post, {
      ...sum,
      written: roundOre(sum.written - taken),
      released: roundOre(sum.released - taken),
    })
  }
  return result
}

/** What the accounts of one balance sheet post moved in the year, gross. */
export interface PostGrossMovement {
  /** The year's net debit on the post's anskaffningskonton: what raised the booked anskaffningsvärden. */
  cost: number
  /**
   * The year's net credit on its accounts of accumulated avskrivningar: what
   * raised them. Null when one of those accounts also holds nedskrivningar,
   * so the two cannot be told apart.
   */
  depreciation: number | null
}

const DEPRECIATION_NAME = /avskrivning/i
const COMBINED_NAME = /av-\s*(?:och|o|&|\/)\s*nedskrivning/i

const isNamedForDepreciation = ({ account_name }: Pick<Row, 'account_name'>) =>
  DEPRECIATION_NAME.test(account_name ?? '') || COMBINED_NAME.test(account_name ?? '')

/** The register's accounts of accumulated avskrivningar and of nedskrivningar. */
interface RegisterAccounts {
  accumulated: ReadonlySet<string>
  writeDown: ReadonlySet<string>
}

/**
 * What one of a post's accounts of 1000-1299 holds. An account holds
 * accumulated avskrivningar when the register depreciates an asset on it or
 * its name says so, and nedskrivningar when its name says so or the register
 * wrote down on it; one that holds both, or is named for both, cannot be
 * told apart; every other account of the post holds anskaffningsvärden.
 */
function accountKindOf(row: Row, registerAccounts: RegisterAccounts): 'cost' | 'accumulated' | 'writeDown' | 'combined' {
  const name = row.account_name ?? ''
  const writeDown = isImpairment(row) || registerAccounts.writeDown.has(row.account_number)
  const accumulated = registerAccounts.accumulated.has(row.account_number) || DEPRECIATION_NAME.test(name)
  if ((writeDown && accumulated) || COMBINED_NAME.test(name)) return 'combined'
  if (writeDown) return 'writeDown'
  return accumulated ? 'accumulated' : 'cost'
}

/**
 * The year's movement on each post's accounts of 1000-1299, split in
 * anskaffningsvärden and accumulated avskrivningar (accountKindOf): the
 * evidence a stated omräkningsdifferens needs (statedTranslationIssues in
 * k2-fixed-asset-note.ts). A write-down account's movements are read on
 * their own.
 */
export function grossMovementsByPost(
  rows: readonly Row[],
  postOfAccount: (account: string) => string | null,
  registerAccounts: RegisterAccounts,
): Map<string, PostGrossMovement> {
  const movements = new Map<string, PostGrossMovement>()
  for (const row of rows) {
    if (row.account_number < '1000' || row.account_number >= '1300') continue
    const post = postOfAccount(row.account_number)
    if (!post) continue
    const movement = movements.get(post) ?? { cost: 0, depreciation: 0 }
    movements.set(post, movement)
    const kind = accountKindOf(row, registerAccounts)
    if (kind === 'combined') {
      movement.depreciation = null
    } else if (kind === 'writeDown') {
      continue
    } else if (kind === 'accumulated') {
      if (movement.depreciation !== null) {
        movement.depreciation = roundOre(movement.depreciation + (row.period_credit || 0) - (row.period_debit || 0))
      }
    } else {
      movement.cost = roundOre(movement.cost + (row.period_debit || 0) - (row.period_credit || 0))
    }
  }
  return movements
}

/**
 * What each post's accounts of anskaffningsvärden were debited in the year,
 * an account that holds its uppskrivningar included: the evidence a stated
 * uppskrivning needs (statedRevaluationIssues in k2-fixed-asset-note.ts).
 */
export function costDebitsByPost(
  rows: readonly Row[],
  postOfAccount: (account: string) => string | null,
  registerAccounts: RegisterAccounts,
): Map<string, number> {
  const debits = new Map<string, number>()
  for (const row of rows) {
    if (row.account_number < '1000' || row.account_number >= '1300') continue
    const post = postOfAccount(row.account_number)
    if (!post || accountKindOf(row, registerAccounts) !== 'cost') continue
    debits.set(post, roundOre((debits.get(post) ?? 0) + (row.period_debit || 0)))
  }
  return debits
}

/** What the accounts of one balance sheet post held at the start of the year, gross. */
export interface PostGrossOpening {
  /** Net debit on the post's anskaffningskonton. */
  cost: number
  /** Net credit on its accounts of accumulated avskrivningar; null when one of its accounts also holds nedskrivningar. */
  depreciation: number | null
  /** Net credit on its write-down accounts; null as `depreciation`. */
  impairment: number | null
  /** Net credit on all its accounts of avskrivningar and nedskrivningar. */
  contra: number
}

/**
 * Each post's accounts of 1000-1299 at the start of the year, split as
 * grossMovementsByPost splits the year's movements (accountKindOf), with the
 * write-down accounts on their own: the books a note's opening anskaffnings-
 * värden, avskrivningar and nedskrivningar are compared with
 * (fixedAssetGrossOpeningDifferences in k2-fixed-asset-note.ts).
 */
export function grossOpeningsByPost(
  rows: readonly Row[],
  postOfAccount: (account: string) => string | null,
  registerAccounts: RegisterAccounts,
): Map<string, PostGrossOpening> {
  const openings = new Map<string, PostGrossOpening>()
  for (const row of rows) {
    if (row.account_number < '1000' || row.account_number >= '1300') continue
    const post = postOfAccount(row.account_number)
    if (!post) continue
    const opening = openings.get(post) ?? { cost: 0, depreciation: 0, impairment: 0, contra: 0 }
    openings.set(post, opening)
    const debit = net(row.opening_debit, row.opening_credit)
    const kind = accountKindOf(row, registerAccounts)
    if (kind === 'cost') {
      opening.cost = roundOre(opening.cost + debit)
      continue
    }
    opening.contra = roundOre(opening.contra - debit)
    if (kind === 'combined') {
      opening.depreciation = null
      opening.impairment = null
    } else if (kind === 'accumulated') {
      if (opening.depreciation !== null) opening.depreciation = roundOre(opening.depreciation - debit)
    } else if (opening.impairment !== null) {
      opening.impairment = roundOre(opening.impairment - debit)
    }
  }
  return openings
}

/**
 * Accumulated nedskrivningar of immateriella and materiella
 * anläggningstillgångar (1000-1299) booked outside the register, net
 * debit: what the asset note discloses from the ledger next to the
 * register roll-forward, at the end of the year or at its start.
 */
export function tangibleImpairmentBalance(
  rows: readonly Row[],
  registered: RegisteredWriteDowns = new Map(),
  at: 'opening' | 'closing' = 'closing',
): number {
  return roundOre(outsideRegister(rows, registered).reduce((sum, row) => sum - row[at], 0))
}

/**
 * The note on nedskrivningar of immateriella and materiella
 * anläggningstillgångar booked outside the register, or null without any.
 * `postOfAccount` names the balance sheet post of each write-down account:
 * the posts the note is about (NoteEntry.posts).
 */
export function buildTangibleImpairmentNote(
  rows: readonly Row[],
  noteNumber: number,
  registered: RegisteredWriteDowns = new Map(),
  postOfAccount?: (account: string) => string | null,
): NoteEntry | null {
  const outside = outsideRegister(rows, registered)
  if (outside.length === 0) return null
  const posts = [...new Set(outside.flatMap((row) => postOfAccount?.(row.account) ?? []))]
  const blocks = outside.map((row) =>
    [
      row.name,
      `  Ingående nedskrivningar: ${fmt(-row.opening)}`,
      `  Årets nedskrivningar: ${fmt(-row.written)}`,
      `  Återförda och avgående nedskrivningar: ${fmt(row.released)}`,
      `  Utgående nedskrivningar: ${fmt(-row.closing)}`,
    ].join('\n'),
  )
  const registerHolds = holdsRegisteredWriteDowns(registered)
  return {
    number: noteNumber,
    title: 'Nedskrivningar av anläggningstillgångar',
    body: [
      ...(registerHolds
        ? ['Nedskrivningar som bokförts utanför anläggningsregistret. Nedskrivningar som bokförts genom registret redovisas i noten Anläggningstillgångar.', '']
        : []),
      blocks.join('\n\n'),
    ].join('\n'),
    ...(posts.length > 0 ? { posts } : {}),
  }
}
