import type { SupabaseClient } from '@supabase/supabase-js'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import {
  AccountsNotInChartError,
  AssetDepreciationRefusedError,
  BookkeepingDatabaseError,
  VOUCHER_POSTED_THEN_FAILED,
} from '@/lib/bookkeeping/errors'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { thrownReason, thrownRefusal } from '@/lib/pending-operations/thrown-refusal'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { linkBasisColumns } from '@/lib/links/stamp'
import { mappingVersion } from '@/lib/posting/mapping-version'
import { postingPort } from '@/lib/posting/port'
import type { BusinessEventDraft } from '@/lib/posting/types'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { AssetComponentSplitLine } from '@/lib/bookkeeping/engine'
import { chunk } from '@/lib/utils'
import {
  activeComponentsOf,
  computeComponentDepreciation,
  computeUnitCharge,
  hasComponents,
  historyCompleteFrom,
  type ComponentCharge,
} from './component-depreciation'
import { loadComponentSplits, postedByComponent } from './component-history'
import { plainAssetUnit, usesUnitEngine } from './asset-units'
import { writtenDownByKey } from './value-adjustments'
import type {
  Asset,
  FiscalPeriod,
  JournalEntry,
  CreateJournalEntryLineInput,
} from '@/types'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

export interface AssetDepreciation {
  asset: Asset
  /** Planenlig avskrivning för denna period, avrundad till hela kronor. */
  amount: number
  /** Net book value vid periodens slut (ackumulerad avskrivning inklusive
   *  denna period subtraherat från anskaffningsvärdet). Används av wizard
   *  UI:t för att visa restvärde efter avskrivning. */
  netBookValueAfter: number
  /** True om avskrivningen pro-rateras (tillgång anskaffad eller fullt
   *  avskriven mitt i perioden). */
  proRated: boolean
  /** Befintligt depreciation_schedules-id om en proposal redan finns för
   *  denna kombination. Wizard:t använder detta för att veta att proposalen
   *  redan har bokförts (om journal_entry_id är satt) eller är väntande
   *  (om journal_entry_id är null). */
  existingScheduleId?: string
  existingJournalEntryId?: string | null
  /** K3 components: the charge per active component, summing to `amount`. */
  components?: ComponentCharge[]
}

export interface DepreciationProposal {
  fiscalPeriod: { id: string; name: string; period_start: string; period_end: string }
  items: AssetDepreciation[]
  totalAmount: number
}

/**
 * Planenlig avskrivning Accounted posted for an asset in one earlier fiscal
 * period: the period's dates and the posted (journal-linked) amount.
 */
export interface PostedDepreciationPeriod {
  period_start: string
  period_end: string
  amount: number
}

/**
 * Depreciation booked IN ACCOUNTED for the asset before the period, as the
 * engine is told it. The opening balance from a previous system is never in
 * here: it is read from the asset itself.
 *
 * - The posted periods (preferred). The engine then knows whether the posted
 *   history is the plan that the asset's current useful life and salvage
 *   value give. When it is not (the life or salvage value was changed after
 *   depreciation was posted), what is left is spread over the remaining life
 *   from the period start: a changed estimate is applied prospectively. When
 *   the register holds the whole history, the period that reaches the end
 *   of the life takes exactly what is left.
 * - A bare total (older callers). The charge is capped at what is left, but
 *   without the periods the engine cannot tell a changed estimate from
 *   history that is missing from the register, so it neither re-plans nor
 *   trues up the final period (the opening path keeps its own true-up).
 */
export type PriorDepreciation = number | readonly PostedDepreciationPeriod[]

/**
 * Compute avskrivning för en enskild tillgång under en given fiscal period.
 *
 * Ordinary depreciation is always linear at asset level and pro-rates by the
 * active-life overlap, scaled by the fiscal year's length (see
 * fiscalYearLengthFactor). The pooled 30, 20 and 25 percent tax rules live in
 * tax-depreciation.ts and never create ordinary per-asset postings.
 */
export function computeAnnualDepreciation(
  asset: Asset,
  fiscalPeriod: Pick<FiscalPeriod, 'period_start' | 'period_end'>,
  /** Depreciation booked in Accounted for this asset before this period:
   *  the posted periods, or (older callers) their total. See
   *  PriorDepreciation. */
  prior: PriorDepreciation = 0,
): { amount: number; proRated: boolean } {
  if (asset.disposed_at && asset.disposed_at < fiscalPeriod.period_start) {
    return { amount: 0, proRated: false }
  }

  // K3 component approach (BFNAR 2012:1 ch.17.4) overrides the method-based
  // dispatch entirely. When non-null and non-empty, each component is
  // depreciated linearly on its own life (with the same pro-ration logic
  // as the asset-level linear method) and the per-component amounts are
  // summed. The asset's `depreciation_method` and `salvage_value` are
  // ignored: components carry their own salvage_value and life.
  if (Array.isArray(asset.k3_components) && asset.k3_components.length > 0) {
    const result = computeComponentDepreciation(asset, fiscalPeriod)
    return { amount: result.amount, proRated: result.proRated }
  }

  const opening = openingDepreciationOf(asset)
  const plan = opening ? linearPlanFromOpening(asset, opening) : linearPlan(asset)
  return settleLinear(plan, asset, fiscalPeriod, prior)
}

/**
 * The total depreciation booked in Accounted before the period, from either
 * form of PriorDepreciation. Posted periods that do not end before the
 * period starts are not before it and are left out.
 */
export function priorDepreciationTotal(prior: PriorDepreciation, periodStart: string): number {
  if (!isPostedHistory(prior)) return roundOre(Number(prior) || 0)
  return roundOre(
    postedBefore(prior, periodStart).reduce((sum, row) => sum + (Number(row.amount) || 0), 0),
  )
}

/**
 * The posted history in the form the engine wants, from posted
 * depreciation_schedules rows and the company's fiscal periods. Unposted
 * rows are skipped. Null when a posted row's period is unknown: the caller
 * then passes the bare total instead.
 */
export function postedDepreciationHistory(
  rows: ReadonlyArray<{
    fiscal_period_id: string
    planned_depreciation: number | string
    journal_entry_id?: string | null
  }>,
  periods: ReadonlyArray<{ id: string; period_start: string; period_end: string }>,
): PostedDepreciationPeriod[] | null {
  const byId = new Map(periods.map((period) => [period.id, period]))
  const history: PostedDepreciationPeriod[] = []
  for (const row of rows) {
    if (row.journal_entry_id === null) continue
    const period = byId.get(row.fiscal_period_id)
    if (!period) return null
    history.push({
      period_start: period.period_start,
      period_end: period.period_end,
      amount: Number(row.planned_depreciation) || 0,
    })
  }
  return history
}

export interface OpeningDepreciation {
  /** Ackumulerad avskrivning already on the books, in SEK (öre-rounded). */
  amount: number
  /** ISO date the amount is stated per (inclusive). */
  date: string
}

/**
 * The asset's opening accumulated depreciation (depreciation booked in a
 * previous system before the asset entered Accounted), or null when there is
 * none. It is part of the accumulated depreciation on the books but was never
 * posted by Accounted, so every place that sums posted schedules must add it.
 */
export function openingDepreciationOf(asset: Asset): OpeningDepreciation | null {
  const amount = roundOre(Number(asset.opening_accumulated_depreciation ?? 0) || 0)
  const date = asset.opening_depreciation_date ?? null
  if (amount <= 0 || !date) return null
  return { amount, date }
}

/** One period's charge under a linear plan, before any cap. */
interface PlanCharge {
  /** Whole kronor. */
  amount: number
  proRated: boolean
  /** The period runs to the last day of the useful life. */
  reachesLifeEnd: boolean
}

/**
 * A linear depreciation plan for one asset (the non-component paths). It
 * spreads `depreciable` from `start` to the end of the useful life; `charge`
 * gives one period's whole-krona amount, pro-rated and scaled by the fiscal
 * year's length, before any cap at what is left.
 */
interface LinearPlan {
  /** Öre-rounded amount the plan spreads: cost less salvage, less any opening amount. */
  depreciable: number
  /** First day the plan depreciates. */
  start: Date
  lifeEndExclusive: Date
  /** The opening path trues up its final period from the opening anchor
   *  whatever Accounted knows about the periods in between, as before. */
  anchored: boolean
  charge(fiscalPeriod: Pick<FiscalPeriod, 'period_start' | 'period_end'>): PlanCharge | null
}

/**
 * The original plan: (cost - salvage) x 12 / useful life a year from the
 * acquisition date. The arithmetic is kept exactly as it was, so an asset
 * whose estimates never changed gets the same amounts as before.
 */
function linearPlan(asset: Asset): LinearPlan | null {
  const acquisitionCost = Number(asset.acquisition_cost)
  const salvageValue = Number(asset.salvage_value)
  const depreciableBase = acquisitionCost - salvageValue
  if (depreciableBase <= 0) return null

  const usefulLifeMonths = asset.useful_life_months
  const annualRate = 12 / usefulLifeMonths
  const acquisition = isoToDate(asset.acquisition_date)
  const lifeEndExclusive = addMonths(acquisition, usefulLifeMonths)

  return {
    depreciable: roundOre(depreciableBase),
    start: acquisition,
    lifeEndExclusive,
    anchored: false,
    charge(fiscalPeriod) {
      const window = lifeWindow(asset, fiscalPeriod, acquisition, lifeEndExclusive)
      if (!window) return null
      // Full-year amount = annualRate × depreciableBase (linear), for 12 months.
      const annualAmount = depreciableBase * annualRate
      const proRatedAmount = annualAmount * window.fraction * window.yearLength
      return {
        amount: Math.round(proRatedAmount),
        proRated: window.proRated,
        reachesLifeEnd: window.reachesLifeEnd,
      }
    },
  }
}

/**
 * Linear planenlig avskrivning for an asset that arrived partly depreciated.
 *
 * The remaining depreciable amount (cost - salvage - opening accumulated
 * depreciation) is spread linearly over the remaining useful life, which
 * runs from the day after the opening date to the end of the original life
 * (acquisition_date + useful_life_months). Depreciation for periods on or
 * before the opening date is 0: it is already in the opening amount.
 *
 * When the previous system followed the same linear plan this reproduces
 * the original schedule exactly (the remaining amount over the remaining
 * months is the original annual rate). When it did not, the plan continues
 * from the actual book value, so the asset is fully depreciated exactly when
 * the life ends and never below its salvage value.
 */
function linearPlanFromOpening(asset: Asset, opening: OpeningDepreciation): LinearPlan | null {
  const acquisitionCost = Number(asset.acquisition_cost)
  const salvageValue = Number(asset.salvage_value)
  const remainingBase = roundOre(acquisitionCost - salvageValue - opening.amount)
  if (remainingBase <= 0) return null

  const acquisition = isoToDate(asset.acquisition_date)
  const lifeEndExclusive = addMonths(acquisition, asset.useful_life_months)
  const remainingStart = maxDate(addDays(isoToDate(opening.date), 1), acquisition)
  const remainingMonths = fractionalMonthsBetween(remainingStart, lifeEndExclusive)

  return {
    depreciable: remainingBase,
    start: remainingStart,
    lifeEndExclusive,
    anchored: true,
    charge(fiscalPeriod) {
      // A life that ended on or before the opening date leaves nothing to plan.
      if (remainingMonths <= 0) return null
      const window = lifeWindow(asset, fiscalPeriod, remainingStart, lifeEndExclusive)
      if (!window) return null
      const annualAmount = (remainingBase * 12) / remainingMonths
      return {
        amount: Math.round(annualAmount * window.fraction * window.yearLength),
        proRated: window.proRated,
        reachesLifeEnd: window.reachesLifeEnd,
      }
    },
  }
}

/**
 * The overlap between the period and the asset's life from `start` (cut at
 * the disposal date) as a share of the period's days, with the period's
 * length factor. Null when they do not overlap.
 */
function lifeWindow(
  asset: Asset,
  fiscalPeriod: Pick<FiscalPeriod, 'period_start' | 'period_end'>,
  start: Date,
  lifeEndExclusive: Date,
): { fraction: number; proRated: boolean; yearLength: number; reachesLifeEnd: boolean } | null {
  const periodStart = isoToDate(fiscalPeriod.period_start)
  const periodEndInclusive = isoToDate(fiscalPeriod.period_end)
  const disposalEnd = asset.disposed_at ? isoToDate(asset.disposed_at) : null
  const lastLifeDay = addDays(lifeEndExclusive, -1)

  const windowStart = maxDate(start, periodStart)
  let windowEnd = minDate(periodEndInclusive, lastLifeDay)
  if (disposalEnd) windowEnd = minDate(windowEnd, disposalEnd)
  if (windowEnd < windowStart) return null

  const fullPeriodDays = daysBetween(periodStart, periodEndInclusive) + 1
  const windowDays = daysBetween(windowStart, windowEnd) + 1
  const fraction = windowDays / fullPeriodDays
  return {
    fraction,
    proRated: fraction < 0.999,
    yearLength: fiscalYearLengthFactor(periodStart, periodEndInclusive),
    reachesLifeEnd: windowEnd >= lastLifeDay,
  }
}

/**
 * The period's charge under the plan, settled against what Accounted has
 * already booked:
 *
 * 1. Never more than is left (cost - salvage - opening - posted), so the
 *    asset is never depreciated below its salvage value.
 * 2. When the posted periods are known, cover the plan from its start
 *    without a gap, and differ from what the plan gives for those periods,
 *    an estimate (useful life or salvage value) was changed after posting.
 *    The change applies "framåt i tiden" (K3 10.9; K2 10.26 and its
 *    kommentar): what is left is spread over the remaining life from this
 *    period's start (see replan).
 * 3. The period that reaches the end of the life takes exactly what is left,
 *    so whole-krona rounding neither strands nor adds kronor. On the plain
 *    path only when the register holds the whole history: otherwise "what
 *    is left" would include years booked before Accounted that the register
 *    does not know about.
 */
function settleLinear(
  plan: LinearPlan | null,
  asset: Asset,
  fiscalPeriod: Pick<FiscalPeriod, 'period_start' | 'period_end'>,
  prior: PriorDepreciation,
): { amount: number; proRated: boolean } {
  if (!plan) return { amount: 0, proRated: false }

  const history = isPostedHistory(prior) ? postedBefore(prior, fiscalPeriod.period_start) : null
  const left = roundOre(plan.depreciable - priorDepreciationTotal(prior, fiscalPeriod.period_start))
  const complete = history !== null && coversPlan(history, plan.start, fiscalPeriod)

  if (complete && history.length > 0 && !followsPlan(plan, history)) {
    return replan(plan, asset, fiscalPeriod, left)
  }

  const charge = plan.charge(fiscalPeriod)
  if (!charge) return { amount: 0, proRated: false }
  if (left <= 0) return { amount: 0, proRated: charge.proRated }

  const trueUp = charge.reachesLifeEnd && (plan.anchored || complete)
  return {
    amount: roundOre(trueUp ? left : Math.min(charge.amount, left)),
    proRated: charge.proRated,
  }
}

/**
 * A changed estimate, applied prospectively: what is left is spread linearly
 * over the remaining life from the period start, with the same pro-ration
 * and fiscal-year-length scaling as the plan, and the period that reaches
 * the end of the life takes exactly what is left. A life that now ends
 * before the period starts leaves its whole remaining amount to this period.
 */
function replan(
  plan: LinearPlan,
  asset: Asset,
  fiscalPeriod: Pick<FiscalPeriod, 'period_start' | 'period_end'>,
  left: number,
): { amount: number; proRated: boolean } {
  if (left <= 0) return { amount: 0, proRated: false }

  const from = maxDate(plan.start, isoToDate(fiscalPeriod.period_start))
  const remainingMonths = fractionalMonthsBetween(from, plan.lifeEndExclusive)
  if (remainingMonths <= 0) return { amount: left, proRated: false }

  const window = lifeWindow(asset, fiscalPeriod, from, plan.lifeEndExclusive)
  if (!window) return { amount: 0, proRated: false }
  const planned = Math.round(((left * 12) / remainingMonths) * window.fraction * window.yearLength)
  return {
    amount: roundOre(window.reachesLifeEnd ? left : Math.min(planned, left)),
    proRated: window.proRated,
  }
}

function isPostedHistory(prior: PriorDepreciation): prior is readonly PostedDepreciationPeriod[] {
  return Array.isArray(prior)
}

/** Posted periods that end before `periodStart`, in date order. */
function postedBefore(
  history: readonly PostedDepreciationPeriod[],
  periodStart: string,
): PostedDepreciationPeriod[] {
  return history
    .filter((row) => row.period_end < periodStart)
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
}

/**
 * True when the posted periods run without a gap from the period holding the
 * plan's first day to the day before `fiscalPeriod` starts: the register
 * then holds the asset's whole depreciation history. With nothing posted,
 * true when the plan starts in this period. Compared as time values, so an
 * unparseable date answers false instead of throwing.
 */
function coversPlan(
  history: readonly PostedDepreciationPeriod[],
  planStart: Date,
  fiscalPeriod: Pick<FiscalPeriod, 'period_start' | 'period_end'>,
): boolean {
  const start = planStart.getTime()
  const periodStart = isoToDate(fiscalPeriod.period_start).getTime()
  if (history.length === 0) return start >= periodStart
  const first = history[0]
  if (!(isoToDate(first.period_start).getTime() <= start && start <= isoToDate(first.period_end).getTime())) {
    return false
  }
  const dayAfter = (iso: string) => addDays(isoToDate(iso), 1).getTime()
  for (let i = 1; i < history.length; i += 1) {
    if (isoToDate(history[i].period_start).getTime() !== dayAfter(history[i - 1].period_end)) return false
  }
  return dayAfter(history[history.length - 1].period_end) === periodStart
}

/**
 * True when what was posted equals what the plan, as the asset now stands,
 * gives for the same periods (before any cap or true-up). False means the
 * useful life or salvage value changed after depreciation was posted.
 */
function followsPlan(plan: LinearPlan, history: readonly PostedDepreciationPeriod[]): boolean {
  let planned = 0
  let posted = 0
  for (const row of history) {
    planned += plan.charge(row)?.amount ?? 0
    posted += Number(row.amount) || 0
  }
  return Math.abs(roundOre(planned) - roundOre(posted)) < 0.005
}

// The component path (BFNAR 2012:1 17.4) lives in ./component-depreciation:
// per component, prospective, from each component's posted history.
export { computeComponentDepreciation }

interface PriorScheduleRow {
  asset_id: string
  planned_depreciation: number | string
  /** Many-to-one embed: an object, though typed loosely for safety. */
  fiscal_period?:
    | { period_start: string; period_end: string }
    | { period_start: string; period_end: string }[]
    | null
}

/**
 * Each asset's posted history from the prior schedule rows. An asset with a
 * row whose period did not come back falls back to the bare total, which
 * the engine settles as before (cap only).
 */
function priorDepreciationByAsset(rows: readonly PriorScheduleRow[]): Map<string, PriorDepreciation> {
  const history = new Map<string, PostedDepreciationPeriod[]>()
  const totals = new Map<string, number>()
  const incomplete = new Set<string>()
  for (const row of rows) {
    const amount = Number(row.planned_depreciation) || 0
    totals.set(row.asset_id, roundOre((totals.get(row.asset_id) ?? 0) + amount))
    const fiscalPeriod = Array.isArray(row.fiscal_period) ? row.fiscal_period[0] : row.fiscal_period
    if (!fiscalPeriod?.period_start || !fiscalPeriod.period_end) {
      incomplete.add(row.asset_id)
      continue
    }
    const list = history.get(row.asset_id) ?? []
    list.push({ period_start: fiscalPeriod.period_start, period_end: fiscalPeriod.period_end, amount })
    history.set(row.asset_id, list)
  }
  const prior = new Map<string, PriorDepreciation>()
  for (const [assetId, total] of totals) {
    prior.set(assetId, incomplete.has(assetId) ? total : (history.get(assetId) ?? []))
  }
  return prior
}

/**
 * Build a proposal listing planenlig avskrivning för every active asset.
 * Reads existing depreciation_schedules so already-posted entries aren't
 * proposed twice (the unique constraint on (asset_id, fiscal_period_id)
 * would reject duplicates anyway, but the UI wants to display "redan
 * bokförd" rather than fail).
 */
export async function proposeAnnualPostings(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<DepreciationProposal> {
  // Loaded here to keep the pure depreciation calculator reusable from the
  // asset disposal service without creating a module initialization cycle.
  const { listAssets } = await import('./asset-service')
  // Both schedule reads are paged on id: one row per asset and year passes
  // 1,000 soon, and the accumulated depreciation then came up short.
  const [periodResult, assets, currentSchedules, priorSchedules] = await Promise.all([
    supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end')
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)
      .single(),
    listAssets(supabase, companyId),
    // Schedules in the current period (proposal lookup / "already posted" badge)
    fetchAllRows<{ id: string; asset_id: string; journal_entry_id: string | null }>(({ from, to }) =>
      supabase
        .from('depreciation_schedules')
        .select('id, asset_id, journal_entry_id')
        .eq('company_id', companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    // Posted schedules of the other periods, with each period's dates: the
    // engine needs the posted history to apply a changed useful life or
    // salvage value prospectively and to true up the final period.
    fetchAllRows<PriorScheduleRow>(({ from, to }) =>
      supabase
        .from('depreciation_schedules')
        .select(
          'asset_id, planned_depreciation, journal_entry_id, fiscal_period_id, fiscal_period:fiscal_periods!depreciation_schedules_fiscal_period_id_fkey(period_start, period_end)',
        )
        .eq('company_id', companyId)
        .neq('fiscal_period_id', fiscalPeriodId)
        .not('journal_entry_id', 'is', null)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ])

  const period = requireFiscalPeriod(periodResult)
  const existing = new Map<string, { id: string; journal_entry_id: string | null }>(
    currentSchedules.map((r) => [r.asset_id, { id: r.id, journal_entry_id: r.journal_entry_id }]),
  )
  const priorByAsset = priorDepreciationByAsset(priorSchedules)

  const items: AssetDepreciation[] = []
  for (const asset of assets) {
    // Skip assets disposed before period start
    if (asset.disposed_at && asset.disposed_at < period.period_start) continue

    // What Accounted booked before this period: does not count this period's
    // proposal or any unposted current-period draft.
    // Every posted row was read, so an asset without one has an empty history.
    const prior = priorByAsset.get(asset.id) ?? []
    const accumulatedBefore = priorDepreciationTotal(prior, period.period_start)
    const { amount, proRated } = computeAnnualDepreciation(asset, period, prior)
    if (amount <= 0) continue

    const existingSchedule = existing.get(asset.id)
    // Restvärde after this period: cost less the opening accumulated
    // depreciation from a previous system, less what Accounted has booked,
    // less this period's charge.
    const openingAmount = openingDepreciationOf(asset)?.amount ?? 0
    const netBookValueAfter = roundOre(
      Number(asset.acquisition_cost) - openingAmount - accumulatedBefore - amount,
    )

    items.push({
      asset,
      amount,
      netBookValueAfter,
      proRated,
      existingScheduleId: existingSchedule?.id,
      existingJournalEntryId: existingSchedule?.journal_entry_id ?? null,
    })
  }

  // K3 component assets, mark, a later depreciation start and written-down
  // assets are planned by the unit engine from their own posted history:
  // their lines are computed here and take the place of whatever the loop
  // above made of them.
  const unitLines = await unitProposalItems(supabase, companyId, period, assets, existing)
  const proposed = unitLines.size === 0
    ? items
    : assets.flatMap((asset) =>
        unitLines.has(asset.id)
          ? (unitLines.get(asset.id) ? [unitLines.get(asset.id)!] : [])
          : items.filter((item) => item.asset.id === asset.id),
      )

  return {
    fiscalPeriod: period,
    items: proposed,
    totalAmount: proposed.reduce((sum, item) => sum + item.amount, 0),
  }
}

/**
 * The proposal lines of the assets the unit engine plans (asset-units.ts):
 * a K3 component asset per active component from that component's posted
 * split, any other such asset as one unit from its posted total; both after
 * the net write-down dated before the year. An asset maps to null when
 * nothing is due this year. One read of the posted history for those assets,
 * and none when the register has none.
 */
async function unitProposalItems(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
  assets: readonly Asset[],
  existing: ReadonlyMap<string, { id: string; journal_entry_id: string | null }>,
): Promise<Map<string, AssetDepreciation | null>> {
  const unitAssets = assets.filter(
    (asset) => usesUnitEngine(asset) && !(asset.disposed_at && asset.disposed_at < period.period_start),
  )
  const lines = new Map<string, AssetDepreciation | null>()
  if (unitAssets.length === 0) return lines

  type PostedRow = { id: string; asset_id: string; fiscal_period_id: string; planned_depreciation: number | string }
  let posted: PostedRow[]
  let periods: Array<Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>>
  try {
    ;[posted, periods] = await Promise.all([
      Promise.all(
        chunk(unitAssets.map((asset) => asset.id), 200).map((ids) =>
          fetchAllRows<PostedRow>(({ from, to }) =>
            supabase
              .from('depreciation_schedules')
              .select('id, asset_id, fiscal_period_id, planned_depreciation')
              .eq('company_id', companyId)
              .in('asset_id', ids)
              .neq('fiscal_period_id', period.id)
              .not('journal_entry_id', 'is', null)
              .order('id', { ascending: true })
              .range(from, to),
          ),
        ),
      ).then((pages) => pages.flat()),
      fetchAllRows<Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>>(({ from, to }) =>
        supabase
          .from('fiscal_periods')
          .select('id, period_start, period_end')
          .eq('company_id', companyId)
          .order('period_start', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ])
  } catch (error) {
    throw new Error(`Failed to load depreciation history: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Only what was posted for years before this one is its history: a later
  // year's posting (a year booked ahead, or this year proposed again after
  // the next was closed) is not "before", as on the plain path
  // (priorDepreciationTotal).
  const before = new Set(periods.filter((row) => row.period_end < period.period_start).map((row) => row.id))
  posted = posted.filter((row) => before.has(row.fiscal_period_id))
  const componentAssetIds = new Set(unitAssets.filter((asset) => hasComponents(asset)).map((asset) => asset.id))
  const componentRows = posted.filter((row) => componentAssetIds.has(row.asset_id))
  const postedBefore = componentRows.length === 0
    ? new Map<string, number>()
    : postedByComponent(
        await loadComponentSplits(supabase, companyId, componentRows.map((row) => row.id)),
        new Set(componentRows.map((row) => row.id)),
      )

  for (const asset of unitAssets) {
    const assetRows = posted.filter((row) => row.asset_id === asset.id)
    const postedPeriods = new Set(assetRows.map((row) => row.fiscal_period_id))
    const isComplete = (anchor: string) => historyCompleteFrom(anchor, period.period_start, periods, postedPeriods)
    const writtenDown = writtenDownByKey(asset, { before: period.period_start })
    const existingSchedule = existing.get(asset.id)
    const schedule = {
      existingScheduleId: existingSchedule?.id,
      existingJournalEntryId: existingSchedule?.journal_entry_id ?? null,
    }

    if (componentAssetIds.has(asset.id)) {
      const result = computeComponentDepreciation(asset, period, { posted: postedBefore, writtenDown, isComplete })
      if (result.amount <= 0) {
        lines.set(asset.id, null)
        continue
      }
      lines.set(asset.id, {
        asset,
        amount: result.amount,
        netBookValueAfter: roundOre(
          activeComponentsOf(asset).reduce(
            (sum, component) =>
              sum +
              component.cost -
              (component.opening?.amount ?? 0) -
              (postedBefore.get(component.id) ?? 0) -
              (writtenDown.get(component.id) ?? 0),
            0,
          ) - result.amount,
        ),
        proRated: result.proRated,
        ...schedule,
        components: result.perComponent,
      })
      continue
    }

    const postedTotal = roundOre(assetRows.reduce((sum, row) => sum + (Number(row.planned_depreciation) || 0), 0))
    const unit = plainAssetUnit(
      asset,
      { posted: postedTotal, writtenDown: writtenDown.get(asset.id) ?? 0, isComplete },
      period.period_start,
    )
    const charge = computeUnitCharge(unit, period)
    if (charge.amount <= 0) {
      lines.set(asset.id, null)
      continue
    }
    lines.set(asset.id, {
      asset,
      amount: charge.amount,
      netBookValueAfter: roundOre(
        unit.cost - (unit.opening?.amount ?? 0) - unit.postedBefore - unit.writtenDownBefore - charge.amount,
      ),
      proRated: charge.proRated,
      ...schedule,
    })
  }
  return lines
}

/**
 * The per-component split as the posting RPCs take it (p_components).
 * Undefined for a legacy component value with no register rows (only an
 * archived migration-reset company keeps one): the RPC posts it as a whole,
 * as before the register existed.
 */
export function componentSplitOf(charges: readonly ComponentCharge[]): AssetComponentSplitLine[] | undefined {
  if (charges.length === 0 || charges.some((charge) => !charge.registered)) return undefined
  return charges.map((charge) => ({
    component_id: charge.componentId,
    amount: charge.amount,
    expected_opening_amount: charge.openingAmount,
    expected_opening_date: charge.openingDate,
  }))
}

/**
 * The business event of one planenlig avskrivning (kind asset.depreciated),
 * for the posting port: recorded while POSTING_EVENTS is shadow or strict,
 * never built while it is off. Pure. The asset is the subject, dated the
 * period's end, the amount what the register records. No category: the
 * asset's own accounts carry what it was.
 */
export function assetDepreciationBusinessEvent(args: {
  assetId: string
  amount: number
  periodEnd: string
  linkBasis: LinkBasisColumns
}): BusinessEventDraft {
  return {
    kind: 'asset.depreciated',
    category: null,
    occurredOn: args.periodEnd,
    subject: { type: 'asset', id: args.assetId },
    // Planenlig avskrivning is in the ledger currency.
    currency: 'SEK',
    amount: args.amount,
    amountSek: args.amount,
    evidence: { link_basis: args.linkBasis.link_basis, link_evidence: args.linkBasis.link_evidence ?? undefined },
    pendingOperationId: args.linkBasis.link_evidence?.pending_operation_id ?? null,
    mappingVersion: mappingVersion('assetDepreciation'),
    jurisdiction: 'SE',
  }
}

interface PostedDepreciation {
  assetId: string
  entry: JournalEntry
  scheduleId: string
}

/**
 * The batch stopped with verifikat posted: an asset failed after others had
 * theirs, or its own was posted and could not be read back. Each of them
 * stands on its own, so the answer names them and why the rest was not
 * booked. Running it again is safe: an asset that is posted is skipped.
 */
export class DepreciationPartlyPostedError extends Error {
  readonly name = 'DepreciationPartlyPostedError'
  readonly code = VOUCHER_POSTED_THEN_FAILED
  /** Read with the message as one pair (classifyError). */
  readonly messageEn: string
  /** The registry's says never to send the call again, which holds for one verifikat. */
  readonly remediation = { description: 'Run the depreciation again for the rest: an asset that is posted is skipped.' }
  readonly postedIds: Record<string, string>

  constructor(
    posted: readonly PostedDepreciation[],
    failed: Pick<Asset, 'id' | 'name'>,
    readonly cause: unknown,
    /** False when no asset is left to book: the last one was posted and not read back. */
    rest = true,
  ) {
    // The asset that failed can be posted too: only its read back failed.
    const alsoPosted = cause instanceof BookkeepingDatabaseError ? cause.postedEntryId : undefined
    const vouchers = posted.map((p) => formatVoucher(p.entry))
    const sv = [...vouchers, ...(alsoPosted ? [`avskrivningen på ${failed.name}`] : [])].join(', ')
    const en = [...vouchers, ...(alsoPosted ? [`the depreciation of ${failed.name}`] : [])].join(', ')
    const reason = thrownRefusal(cause).error
    const whySv = alsoPosted ? '' : ` Avskrivningarna avbröts vid ${failed.name}: ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`
    const whyEn = alsoPosted ? '' : ` The depreciation stopped at ${failed.name}: ${thrownReason(cause)}.`
    super(`Redan bokfört: ${sv}. Det ska inte bokföras igen.${whySv}${rest ? ' Kör om för resten.' : ''}`)
    this.messageEn = `Already posted: ${en}. Do not book them again.${whyEn}${rest ? ' Run it again for the rest.' : ''}`
    this.postedIds = Object.fromEntries([
      ...posted.map((p) => [`depreciation_${p.assetId}`, p.entry.id]),
      ...(alsoPosted ? [[`depreciation_${failed.id}`, alsoPosted]] : []),
    ])
  }
}

/**
 * Commit the proposal as journal entries. Creates ONE journal entry per
 * asset (rather than a single batch entry) so each can be reversed
 * independently and so the depreciation_schedules row links one-to-one to
 * its journal entry.
 *
 * Skips assets that already have a posted schedule för this period: the
 * unique constraint would block them, and silently skipping is more useful
 * than throwing. Returns the list of (asset_id, schedule, entry) tuples; a
 * failure with a verifikat posted throws DepreciationPartlyPostedError.
 */
export async function commitAnnualPostings(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  options: { assetIds?: string[] } = {},
): Promise<{
  posted: PostedDepreciation[]
  skipped: { assetId: string; reason: string }[]
}> {
  const proposal = await proposeAnnualPostings(supabase, companyId, fiscalPeriodId)
  const periodEnd = proposal.fiscalPeriod.period_end
  const periodName = proposal.fiscalPeriod.name

  const allowed = options.assetIds ? new Set(options.assetIds) : null
  const posted: PostedDepreciation[] = []
  const skipped: { assetId: string; reason: string }[] = []

  // Every account before the first verifikat: one missing for a later asset
  // would stop the batch with the others posted.
  const toPost = proposal.items.filter((i) => !i.existingJournalEntryId && (!allowed || allowed.has(i.asset.id)))
  const unresolvable = await findUnresolvableAccounts(
    supabase,
    companyId,
    toPost.flatMap((i) => [i.asset.bas_expense_account, i.asset.bas_accumulated_account]),
  )
  if (unresolvable.length > 0) throw new AccountsNotInChartError(unresolvable)

  for (const item of proposal.items) {
    if (allowed && !allowed.has(item.asset.id)) continue
    if (item.existingJournalEntryId) {
      skipped.push({ assetId: item.asset.id, reason: 'already_posted' })
      continue
    }

    const lines: CreateJournalEntryLineInput[] = [
      {
        account_number: item.asset.bas_expense_account,
        debit_amount: item.amount,
        credit_amount: 0,
        line_description: `Avskrivning ${item.asset.name}`,
      },
      {
        account_number: item.asset.bas_accumulated_account,
        debit_amount: 0,
        credit_amount: item.amount,
        line_description: `Ack. avskrivning ${item.asset.name}`,
      },
    ]

    // Voucher and register link are ONE database transaction (issue #2779).
    // The old shape committed the voucher and then wrote the schedule row in
    // a second statement, so a failure in between left a posted voucher with
    // no register row. An unposted draft row for (asset, period) is adopted
    // by the RPC; a posted one makes it refuse.
    try {
      // Posting port (step 2): the draft goes through draftJournalEntry, so
      // while POSTING_EVENTS is shadow or strict the asset.depreciated event
      // is recorded first and linked to the draft; commit_asset_depreciation
      // then draws the number and writes the register row as before.
      const draft = await postingPort.draftJournalEntry({
        supabase,
        companyId,
        userId,
        // Built only while the port is on: off, the call is the one it was.
        event: () =>
          assetDepreciationBusinessEvent({
            assetId: item.asset.id,
            amount: item.amount,
            periodEnd,
            linkBasis: linkBasisColumns('user_created'),
          }),
        input: {
          fiscal_period_id: fiscalPeriodId,
          entry_date: periodEnd,
          description: `Planenlig avskrivning ${periodName}: ${item.asset.name}`,
          source_type: 'year_end',
          lines,
        },
      })
      const { entry, scheduleId } = await postingPort.commitSqlPosting({
        supabase,
        companyId,
        userId,
        fn: 'commit_asset_depreciation',
        args: [
          draft,
          {
            asset_id: item.asset.id,
            planned_depreciation: item.amount,
            opening_accumulated_depreciation: Number(item.asset.opening_accumulated_depreciation ?? 0),
            opening_depreciation_date: item.asset.opening_depreciation_date ?? null,
            // The split the RPC records per component (K3 17.4); absent for
            // an asset without components, whose request is unchanged.
            ...(item.components && componentSplitOf(item.components)
              ? { components: componentSplitOf(item.components) }
              : {}),
          },
        ],
      })
      posted.push({ assetId: item.asset.id, entry, scheduleId })
    } catch (error) {
      // Posted by someone else first, or the asset was deleted while we
      // waited on its row lock. Nothing was posted for it: skip, carry on.
      if (error instanceof AssetDepreciationRefusedError) {
        skipped.push({ assetId: item.asset.id, reason: error.reason })
        continue
      }
      const itselfPosted = error instanceof BookkeepingDatabaseError && error.postedEntryId !== undefined
      if (posted.length > 0 || itselfPosted) {
        const later = proposal.items.slice(proposal.items.indexOf(item) + 1)
        const rest =
          !itselfPosted || later.some((i) => !i.existingJournalEntryId && (!allowed || allowed.has(i.asset.id)))
        throw new DepreciationPartlyPostedError(posted, item.asset, error, rest)
      }
      throw error
    }
  }

  return { posted, skipped }
}

// ============================================================
// Date helpers: keep pure so the unit tests don't need to mock anything.
// ============================================================

function isoToDate(iso: string): Date {
  // Force UTC midnight to avoid local-time DST drift confusing days math.
  return new Date(iso + 'T00:00:00Z')
}

function addMonths(date: Date, months: number): Date {
  // Clamp the day to the last valid day of the target month so end-of-month
  // dates don't overflow forward (Jan 31 + 1 month → Feb 28, not Mar 3).
  const targetMonth = date.getUTCMonth() + months
  const lastDayOfTargetMonth = new Date(
    Date.UTC(date.getUTCFullYear(), targetMonth + 1, 0),
  ).getUTCDate()
  return new Date(
    Date.UTC(
      date.getUTCFullYear(),
      targetMonth,
      Math.min(date.getUTCDate(), lastDayOfTargetMonth),
    ),
  )
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date)
  result.setUTCDate(result.getUTCDate() + days)
  return result
}

function maxDate(a: Date, b: Date): Date {
  return a > b ? a : b
}

function minDate(a: Date, b: Date): Date {
  return a < b ? a : b
}

/**
 * The fiscal year's length in months over 12: exactly 1 for every 12-month
 * year, 1.25 for a förlängt 15-month first year, 0.5 for a förkortat 6-month
 * year. Every path multiplies its 12-month amount by this, after the day
 * share of the year the asset was in use.
 *
 * K2 (BFNAR 2016:10) punkt 10.23, BFN's kommentar: "Omfattar räkenskapsåret
 * annan tid än 12 månader behöver avskrivningen justeras utifrån
 * räkenskapsårets längd." Without it a 15-month year never carried more
 * than 12 months of depreciation and a 6-month year carried a full 12.
 */
function fiscalYearLengthFactor(periodStart: Date, periodEndInclusive: Date): number {
  return fractionalMonthsBetween(periodStart, addDays(periodEndInclusive, 1)) / 12
}

/**
 * Months from `start` (inclusive) to `endExclusive`, fractional: whole
 * calendar months stepped with the same end-of-month clamping as addMonths,
 * plus the leftover days as a share of the next month's length.
 */
function fractionalMonthsBetween(start: Date, endExclusive: Date): number {
  if (endExclusive <= start) return 0
  let whole = 0
  while (addMonths(start, whole + 1) <= endExclusive) whole += 1
  const stepStart = addMonths(start, whole)
  const stepEnd = addMonths(start, whole + 1)
  const leftover = daysBetween(stepStart, endExclusive)
  const stepDays = daysBetween(stepStart, stepEnd)
  return whole + (stepDays > 0 ? leftover / stepDays : 0)
}

function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / (1000 * 60 * 60 * 24))
}
