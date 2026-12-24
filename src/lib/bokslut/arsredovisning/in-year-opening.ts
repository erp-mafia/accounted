/**
 * An opening amount ("redan avskrivet per datum",
 * assets.opening_accumulated_depreciation) dated inside the year being
 * reported. The register counts it as on the books at the start of the year
 * (asset-note-figures.ts), but what the previous system or a hand booking
 * wrote off from the year's first day to the stated day went on the books
 * during the year: the note opened too high and showed too little as årets
 * avskrivningar (ÅRL 5 kap. 8 § första stycket 4), while its closing balance
 * was right. The ingående balans must be last year's utgående (ÅRL 2 kap. 4 §
 * första stycket 7), and the books say how much of the amount they held at
 * the start of the year.
 *
 * Per balance sheet post, on the post's accounts of accumulated av- och
 * nedskrivningar (isAccumulatedContraAccount):
 *
 *   gap   = the register's accumulated avskrivningar at the start of the year
 *           less the books'
 *   moved = gap, never below 0 and never more than the post's opening
 *           amounts dated inside the year
 *
 * moves from ingående to årets avskrivningar, and only when the post's
 * accumulated avskrivningar at the end of the year agree with the books
 * within the krona the tie-out allows. What the rows a user stated hold on
 * those accounts is not in the register, so both comparisons leave it out: an
 * omräkningsdifferens, and the avskrivningar on uppskrivet belopp
 * (writtenOffRevaluation). Per post, not per account: a previous
 * system that kept the depreciation on 1248/1249 while the register says 1229
 * still opens right. On the accumulated accounts, not on the post's value: a
 * cost booked during the year, or an asset or mark the register lacks, stays
 * the difference the tie-out reports instead of becoming avskrivningar. A
 * post with nedskrivningar, in the register or on the books, is left as it
 * is: its accumulated accounts hold more than avskrivningar. Unless one of
 * them can hold both (DepreciationAccounts): then the year's verifikat are
 * read, and gap is what they book as avskrivningar beyond the register's
 * year, whatever the accounts hold at its end.
 *
 * Where less than the gap moves, the outcome says why and the note keeps the
 * difference; so does a cost-side difference the move cannot see. The
 * note's tie-out reports both per post, K2 and K3 alike
 * (fixedAssetPostTieOut), when they change the post's value; the K3 report
 * also names a post whose value ties while its anskaffningsvärden and
 * avskrivningar differ by the same amount (inYearOpeningWarnings). Nothing
 * is written to the books: the figures are computed when the report is
 * built, and a version locked for signing renders from its stored copy.
 */
import { roundOre } from '@/lib/money'
import { isAccumulatedContraAccount } from '@/lib/bookkeeping/accumulated-contra-accounts'
import { arrivesDepreciated, assetAcquisitionType } from '@/lib/bokslut/assets/acquisition-type'
import { depreciationStartOf } from '@/lib/bokslut/assets/asset-units'
import { activeComponentsOf } from '@/lib/bokslut/assets/component-depreciation'
import { openingDepreciationOf } from '@/lib/bokslut/assets/depreciation-engine'
import { addDaysIso, addMonthsIso, earlierIso, laterIso, monthsBetween } from '@/lib/bokslut/assets/plan-calendar'
import { allocateByWeight } from '@/lib/bokslut/assets/value-adjustment-service'
import { writeDownMovement } from '@/lib/bokslut/assets/value-adjustments'
import type { Asset, TrialBalanceRow } from '@/types'
import type { AssetDepreciationFigures } from './asset-note-figures'
import type { StatedBalances } from './k2-fixed-asset-note'
import { tangibleImpairmentBalance, type BookedDepreciation } from './ledger-fixed-asset-notes'
import { formatPdfKronor } from './pdf-format'

type LedgerRow = Pick<
  TrialBalanceRow,
  'account_number' | 'account_name' | 'opening_debit' | 'opening_credit' | 'period_debit' | 'period_credit' | 'closing_debit' | 'closing_credit'
>

interface Period {
  period_start: string
  period_end: string
}

/** A post's figures may differ from its books by a krona (fixedAssetPostTieOut). */
const KRONA = 1

export interface InYearOpeningOutcome {
  /** The balance sheet post. */
  post: string
  /** The post's opening amounts dated inside the year: the most that can move. */
  inYear: number
  /** The register's accumulated avskrivningar on the post at the start of the year, before the move. */
  registerAtStart: number
  /**
   * The books' accumulated avskrivningar on the post at the start of the
   * year: its 10x8/10x9 to 12x8/12x9 accounts, less what accounts named for
   * nedskrivningar hold (nothing on a post the move reads) and what the
   * stated rows hold there. Where one can hold both: the register's less
   * what the verifikat book beyond its year and the stated row.
   */
  booksAtStart: number
  /** The register's anskaffningsvärden of the post's assets on the books at the start of the year. */
  costAtStart: number
  /** What the post's other accounts, its anskaffningsvärden, held at the start of the year, less what the stated rows hold there. */
  booksCostAtStart: number
  /** Moved from ingående to årets avskrivningar. */
  moved: number
  /**
   * The register categories the move was shared between when the books held
   * more than a krona more or less than the assets' plans give: the note's
   * total for the post is the books', its split between the categories an
   * estimate.
   */
  estimatedAcross: string[]
  /**
   * 'moved': the post now opens as the books do. 'clamped': the gap was below
   * 0 or above the in-year amounts, so a difference is left. Nothing moved
   * on 'closing-not-tied' (the year's end, or on a post with uppskrivningar
   * the year's movements, do not agree with the books) or 'write-downs' (the
   * post holds nedskrivningar).
   */
  reason: 'moved' | 'clamped' | 'closing-not-tied' | 'write-downs'
}

/**
 * The part of an asset's opening amount the note counts as on the books at
 * the start of the year although it is dated inside the year. 0 for an asset
 * that came in during the year (its opening amount is on the year's rows
 * already) and for one dated before or after the year. A component asset's
 * opening is its components' (the register keeps their sum, dated at the
 * latest): only the components dated inside the year count.
 */
export function openingDatedInYear(asset: Asset, period: Period): number {
  if (asset.acquisition_date >= period.period_start) return 0
  if (asset.disposed_at && asset.disposed_at < period.period_start) return 0
  const opening = openingDepreciationOf(asset)
  // The note counts the opening from the year its date falls in.
  if (!opening || opening.date < period.period_start || opening.date > period.period_end) return 0
  const stated = activeComponentsOf(asset).filter((component) => component.opening !== null)
  if (stated.length === 0) return opening.amount
  const inYear = stated.reduce(
    (sum, component) => (component.opening!.date >= period.period_start ? sum + component.opening!.amount : sum),
    0,
  )
  return Math.min(opening.amount, roundOre(inYear))
}

/**
 * What a straight-line plan writes off on the asset from the start of the
 * year to its stated day, at most the in-year part: how a post's moved amount
 * is shared between its assets. A component asset sums its components stated
 * inside the year, each on its own plan. Only a weight: the note is per post,
 * K2 and K3 alike, so the shares never print.
 */
function inYearWeight(asset: Asset, period: Period, inYear: number): number {
  const opening = openingDepreciationOf(asset)
  if (!opening) return 0
  const components = activeComponentsOf(asset).filter(
    (component) => component.opening !== null && component.opening.date >= period.period_start && component.opening.date <= period.period_end,
  )
  const plans = components.length > 0
    ? components.map((component) => ({
        start: component.depreciationStartDate,
        life: component.usefulLifeMonths ?? 0,
        base: component.cost - component.salvage,
        through: component.opening!.date,
        stated: component.opening!.amount,
      }))
    : [{
        start: depreciationStartOf(asset),
        life: Number(asset.useful_life_months),
        base: Number(asset.acquisition_cost) - Number(asset.salvage_value || 0),
        through: opening.date,
        stated: inYear,
      }]
  const planned = plans.reduce((sum, plan) => {
    if (!(plan.life > 0) || !(plan.base > 0)) return sum
    const months = monthsBetween(
      laterIso(period.period_start, plan.start),
      earlierIso(addDaysIso(plan.through, 1), addMonthsIso(plan.start, plan.life)),
    )
    return sum + Math.min(plan.stated, (plan.base * months) / plan.life)
  }, 0)
  return Math.min(inYear, roundOre(planned))
}

/** `moved` over the post's in-year assets: first as their plans would have it, the rest by what each in-year part leaves room for. */
function shareOut(moved: number, items: ReadonlyArray<{ id: string; inYear: number; weight: number }>): Map<string, number> {
  const planned = roundOre(items.reduce((sum, item) => sum + item.weight, 0))
  const first = allocateByWeight(
    Math.min(moved, planned),
    items.map((item) => ({ key: item.id, weight: item.weight, cap: item.weight })),
  )
  const given = roundOre([...first.values()].reduce((sum, amount) => sum + amount, 0))
  const rest = allocateByWeight(
    roundOre(moved - given),
    items.map((item) => {
      const room = roundOre(item.inYear - (first.get(item.id) ?? 0))
      return { key: item.id, weight: room, cap: room }
    }),
  )
  const shares = new Map<string, number>()
  for (const item of items) {
    const share = roundOre((first.get(item.id) ?? 0) + (rest.get(item.id) ?? 0))
    if (share !== 0) shares.set(item.id, share)
  }
  return shares
}

/** A post's net debit at the start or the end of the year on the accounts `which` picks. */
function onBooks(rows: readonly LedgerRow[], at: 'opening' | 'closing', which: (account: string) => boolean): number {
  return roundOre(
    rows
      .filter((row) => which(row.account_number))
      .reduce(
        (sum, row) =>
          sum + (at === 'opening'
            ? (row.opening_debit || 0) - (row.opening_credit || 0)
            : (row.closing_debit || 0) - (row.closing_credit || 0)),
        0,
      ),
  )
}

/** A post's accumulated av- och nedskrivningar on the books, as a positive amount. */
function accumulatedOnBooks(rows: readonly LedgerRow[], at: 'opening' | 'closing'): number {
  return -onBooks(rows, at, isAccumulatedContraAccount)
}

/** What a post's other accounts hold on the books: its anskaffningsvärden, with uppskrivningar. */
function costOnBooks(rows: readonly LedgerRow[], at: 'opening' | 'closing'): number {
  return onBooks(rows, at, (account) => !isAccumulatedContraAccount(account))
}

/**
 * What has been written off on a post's uppskrivet belopp at both ends of
 * the year. No row holds it, for the note's uppskrivningar are net of it. The
 * anskaffningskonton hold them gross, so it is what those accounts hold
 * beyond the register and the stated rows. 0 where the avskrivningar were
 * booked straight off the uppskrivning.
 */
function writtenOffRevaluation(
  rows: readonly LedgerRow[],
  stated: StatedBalances,
  /** The register's anskaffningsvärden. */
  registerCost: { opening: number; closing: number },
): { opening: number; closing: number } {
  if (!stated.opening.revaluation && !stated.closing.revaluation) return { opening: 0, closing: 0 }
  const at = (when: 'opening' | 'closing') =>
    roundOre(costOnBooks(rows, when) - registerCost[when] - stated[when].cost - (stated[when].revaluation ?? 0))
  return { opening: at('opening'), closing: at('closing') }
}

/**
 * The note's figures with each post's in-year opening amounts moved to the
 * year where the books hold them there (see the module comment), and what
 * happened per post that holds such an amount.
 */
export function moveInYearOpenings(params: {
  /** The assets as the note reads them for the year (noteAsset). */
  assets: readonly Asset[]
  figures: ReadonlyMap<string, AssetDepreciationFigures>
  period: Period
  /** The balance sheet post of a BAS account, null when none covers it. */
  postOfAccount: (account: string) => string | null
  /** The year's full trial balance: opening balances included. */
  rows: readonly LedgerRow[]
  /** The write-down accounts that can hold avskrivningar too (DepreciationAccounts). */
  shared?: ReadonlySet<string>
  /** What the year's verifikat book as avskrivningar, read when there are such accounts. */
  yearsDepreciation?: BookedDepreciation
  /** What the rows a user stated hold in a post's balances (k2-fixed-asset-note.ts statedBalances). */
  statedOn: (post: string) => StatedBalances
}): { figures: Map<string, AssetDepreciationFigures>; outcomes: InYearOpeningOutcome[] } {
  const { period, postOfAccount } = params
  const figures = new Map(params.figures)
  const outcomes: InYearOpeningOutcome[] = []

  const assetsByPost = new Map<string, Asset[]>()
  for (const asset of params.assets) {
    const post = asset.bas_asset_account ? postOfAccount(asset.bas_asset_account) : null
    if (!post) continue
    assetsByPost.set(post, [...(assetsByPost.get(post) ?? []), asset])
  }

  for (const [post, assets] of assetsByPost) {
    const inYear = assets
      .map((asset) => ({ asset, amount: openingDatedInYear(asset, period) }))
      .filter((entry) => entry.amount > 0)
    if (inYear.length === 0) continue

    const figuresOf = (asset: Asset) => figures.get(asset.id) ?? { ibAck: 0, aretsAvskrivning: 0, avgaendeAck: 0 }
    // In the note for the year: not disposed before it, not bought after it.
    const inNote = assets.filter(
      (asset) => !(asset.disposed_at && asset.disposed_at < period.period_start) && asset.acquisition_date <= period.period_end,
    )
    const atStart = inNote.filter((asset) => asset.acquisition_date < period.period_start)
    // What a new asset carried in is in its ibAck too, and on the books at the end.
    const registerAtEnd = roundOre(
      inNote.reduce((sum, asset) => {
        const f = figuresOf(asset)
        return sum + f.ibAck + f.aretsAvskrivning - f.avgaendeAck
      }, 0),
    )
    const rows = params.rows.filter((row) => postOfAccount(row.account_number) === post)
    // Accounts named for nedskrivningar hold no avskrivningar (net debit, so added).
    const writtenDownOnBooks = (at: 'opening' | 'closing') => tangibleImpairmentBalance(rows, new Map(), at)
    const stated = params.statedOn(post)
    const costOf = (held: readonly Asset[]) => roundOre(held.reduce((sum, asset) => sum + Number(asset.acquisition_cost), 0))
    const costAtStart = costOf(atStart)
    const writtenOff = writtenOffRevaluation(rows, stated, {
      opening: costAtStart,
      closing: costOf(inNote.filter((asset) => !(asset.disposed_at && asset.disposed_at <= period.period_end))),
    })
    // What the year wrote off is the stated row, or nothing where it was booked
    // straight off the uppskrivning. Anything else is a cost the register lacks
    // at one end of the year, which would pass as avskrivningar here.
    const writtenOffStated = [stated.revaluationDepreciation, 0].find(
      (amount) => Math.abs(writtenOff.closing - writtenOff.opening - amount) <= KRONA,
    )
    const accumulated = (at: 'opening' | 'closing') => roundOre(accumulatedOnBooks(rows, at) - stated[at].depreciation - writtenOff[at])
    const registerAtStart = roundOre(atStart.reduce((sum, asset) => sum + figuresOf(asset).ibAck, 0))
    // With one that can hold both the balances do not say what is
    // avskrivningar, but the year's verifikat do: what they book beyond the
    // register's year and the stated row was not there at the start.
    const byVouchers = rows.some((row) => params.shared?.has(row.account_number))
    const bookedInYear = rows.reduce((sum, row) => {
      const booked = params.yearsDepreciation?.get(row.account_number)
      return booked ? sum + booked.credit - booked.debit : sum
    }, 0)
    const registerInYear = inNote.reduce((sum, asset) => {
      const f = figuresOf(asset)
      // The opening amount of an asset bought in the year is the year's too.
      const bought = asset.acquisition_date >= period.period_start && !arrivesDepreciated(assetAcquisitionType(asset))
      return sum + f.aretsAvskrivning + (bought ? f.ibAck : 0)
    }, 0)
    const outcome: InYearOpeningOutcome = {
      post,
      inYear: roundOre(inYear.reduce((sum, entry) => sum + entry.amount, 0)),
      registerAtStart,
      booksAtStart: roundOre(
        byVouchers
          ? registerAtStart - (bookedInYear - registerInYear - (writtenOffStated ?? 0))
          : accumulated('opening') + writtenDownOnBooks('opening'),
      ),
      costAtStart,
      booksCostAtStart: roundOre(costOnBooks(rows, 'opening') - stated.opening.cost - (stated.opening.revaluation ?? 0) - writtenOff.opening),
      moved: 0,
      estimatedAcross: [],
      reason: 'moved',
    }
    outcomes.push(outcome)

    const writeDowns = inNote.some((asset) => {
      const movement = writeDownMovement(asset, period.period_start, period.period_end)
      return [movement.opening, movement.writtenDown, movement.reversed, movement.disposed, movement.closing].some((amount) => amount !== 0)
    })
    if (!byVouchers && (writeDowns || writtenDownOnBooks('opening') !== 0 || writtenDownOnBooks('closing') !== 0)) {
      outcome.reason = 'write-downs'
      continue
    }
    if (writtenOffStated === undefined || (!byVouchers && Math.abs(registerAtEnd - accumulated('closing')) > KRONA)) {
      outcome.reason = 'closing-not-tied'
      continue
    }
    const gap = roundOre(outcome.registerAtStart - outcome.booksAtStart)
    outcome.moved = roundOre(Math.min(outcome.inYear, Math.max(0, gap)))
    if (Math.abs(gap - outcome.moved) >= 0.005) outcome.reason = 'clamped'
    if (outcome.moved <= 0) continue

    const items = inYear.map(({ asset, amount }) => ({ id: asset.id, inYear: amount, weight: inYearWeight(asset, period, amount) }))
    const shares = shareOut(outcome.moved, items)
    // The plans' own amounts are the split; when the books hold more than a
    // krona more or less, the difference is shared by estimate. Within the
    // krona every share is within it too, the note's tolerance.
    const planned = roundOre(items.reduce((sum, item) => sum + item.weight, 0))
    if (Math.abs(planned - outcome.moved) > KRONA) {
      outcome.estimatedAcross = [...new Set(inYear.filter(({ asset }) => shares.has(asset.id)).map(({ asset }) => asset.category))]
    }
    for (const [id, share] of shares) {
      const current = figures.get(id)
      if (!current) continue
      figures.set(id, {
        ...current,
        ibAck: roundOre(current.ibAck - share),
        aretsAvskrivning: roundOre(current.aretsAvskrivning + share),
      })
    }
  }
  return { figures, outcomes }
}

/**
 * A post with opening amounts dated inside the year whose figures may not
 * be the books' though its value ties: its accumulated avskrivningar at the
 * start of the year still differ from the books (nothing or too little
 * could move), or a move was made while its anskaffningsvärden differ (the
 * move may then hold that difference). When the two differ by the same
 * amount the post's value cannot show it, so the per-post tie
 * (fixedAssetPostTieOut) does not; the caller passes the posts that tie.
 * The K3 report names them, as it did before its note was per post; the K2
 * report never did.
 */
export function inYearOpeningWarnings(
  outcomes: readonly InYearOpeningOutcome[],
  labelOfPost: (post: string) => string,
): string[] {
  const warnings: string[] = []
  for (const outcome of outcomes) {
    const label = labelOfPost(outcome.post)
    const opening = roundOre(outcome.registerAtStart - outcome.moved)
    if (Math.abs(opening - outcome.booksAtStart) > KRONA) {
      warnings.push(
        `Anläggningsnoten för ${label}: ackumulerade avskrivningar vid årets ingång (${formatPdfKronor(opening)} kr) stämmer inte med postens bokförda (${formatPdfKronor(outcome.booksAtStart)} kr). Redan avskrivet belopp är angivet per ett datum inne i året för tillgångar i posten, och årets avskrivningar i noten blir då fel med skillnaden. Kontrollera att tillgångarna ligger på postens konton, att redan avskrivet belopp är de avskrivningar, utan nedskrivningar, som var bokförda det datumet och att årets avskrivningar är bokförda.`,
      )
    } else if (outcome.moved > 0 && Math.abs(outcome.costAtStart - outcome.booksCostAtStart) > KRONA) {
      warnings.push(
        `Anläggningsnoten för ${label}: ingående anskaffningsvärden (${formatPdfKronor(outcome.costAtStart)} kr) stämmer inte med postens bokförda (${formatPdfKronor(outcome.booksCostAtStart)} kr). Noten räknar ingående och årets avskrivningar för posten från bokföringen, eftersom redan avskrivet belopp är angivet per ett datum inne i året, och en skillnad på postens konton kan då ingå i årets avskrivningar. Kontrollera att tillgångarna i anläggningsregistret ligger på postens konton och att köp och avyttringar är bokförda samma år som de är registrerade.`,
      )
    }
  }
  return warnings
}
