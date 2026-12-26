/**
 * Per-asset depreciation figures for the anläggningstillgångar roll-forward
 * note (ÅRL 5:8 §), anchored to what was actually BOOKED.
 *
 * The note must reconcile with the balansräkning, which is ledger-driven.
 * Posted `depreciation_schedules` rows are the source of truth: they carry
 * the exact amounts the engine committed to the journal, and they are also
 * exactly what `disposeAsset()` reverses via `sumPostedDepreciation()`.
 *
 * Fallbacks (only when nothing is posted for the relevant span) reuse the
 * booking engines (plannedCharges) so the note previews the same amount that
 * WOULD be booked: never a parallel formula. Nothing is posted either when
 * the register has nothing to charge, so the preview must then be 0. For years
 * before the company's fiscal periods exist in the DB (pre-onboarding
 * assets), synthetic 12-month windows are stepped back from the earliest
 * known period start; irregular pre-onboarding years are approximated,
 * which the balansräkning tie-out warning in build-data surfaces.
 *
 * An asset split on components at the transition to K3 (K3 35.18,
 * split_asset_at_k3_transition) carries everything depreciated before the
 * transition in its components' openings: the asset's own opening plus every
 * schedule posted on it as a whole. Its posted K2 rows stay on the register,
 * so from the transition on they are already in the opening and are not
 * counted again; a year before the transition sees the plain asset as it was
 * before the split (the split row keeps that opening for an exact undo).
 *
 * A K3 year reads an asset depreciated per component as its components
 * (componentsAsAssets), each with its own cost, dates and posted
 * depreciation. A K2 report reads the asset row as it always has
 * (build-data.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  computeAnnualDepreciation,
  openingDepreciationOf,
  postedDepreciationHistory,
  type PriorDepreciation,
} from '@/lib/bokslut/assets/depreciation-engine'
import { plainAssetUnit, usesUnitEngine } from '@/lib/bokslut/assets/asset-units'
import {
  componentsOf,
  computeComponentDepreciation,
  computeUnitCharge,
  historyCompleteFrom,
  type ComponentPlan,
} from '@/lib/bokslut/assets/component-depreciation'
import { loadComponentSplits, postedByComponent, type ComponentSplitRow } from '@/lib/bokslut/assets/component-history'
import { writtenDownByKey } from '@/lib/bokslut/assets/value-adjustments'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { Asset } from '@/types'
import { roundOre, sumOre } from '@/lib/money'

export interface AssetDepreciationFigures {
  /** Accumulated depreciation on the books at period start. */
  ibAck: number
  /** Depreciation charged during the period (posted schedule, else engine). */
  aretsAvskrivning: number
  /** Accumulated depreciation reversed on in-period disposal. */
  avgaendeAck: number
}

export interface PostedScheduleRow {
  /** The schedule row: what a component asset's split rows name (componentsAsAssets). */
  id?: string
  asset_id: string
  fiscal_period_id: string
  /** NUMERIC arrives as string from PostgREST. */
  planned_depreciation: number | string
  journal_entry_id: string | null
}

export interface PeriodLike {
  id: string
  period_start: string
  period_end: string
}

/** An asset split on components at the transition to K3 (asset_transition_splits). */
export interface TransitionSplitOpening {
  asset_id: string
  /** The transition date: the first day of the first K3 year. */
  split_date: string
  /** The plain asset before the split. NUMERIC arrives as string. */
  original_cost: number | string
  original_opening: number | string
  original_opening_date: string | null
  original_salvage: number | string
}

/** The company's K3 transition splits, paginated. */
export async function loadTransitionSplitOpenings(
  supabase: SupabaseClient,
  companyId: string,
): Promise<TransitionSplitOpening[]> {
  return fetchAllRows<TransitionSplitOpening>(({ from, to }) =>
    supabase
      .from('asset_transition_splits')
      .select('asset_id, split_date, original_cost, original_opening, original_opening_date, original_salvage')
      .eq('company_id', companyId)
      .order('asset_id')
      .range(from, to),
  )
}

/** Whether the register holds component rows for the asset: only such an asset can have been split. */
export function hasComponentRows(asset: Pick<Asset, 'components' | 'k3_components'>): boolean {
  return (Array.isArray(asset.components) && asset.components.length > 0)
    || (Array.isArray(asset.k3_components) && asset.k3_components.length > 0)
}

/**
 * The asset as the note reads it for a period starting `periodStart`: before
 * the transition, the plain asset as it was before the split (cost, salvage
 * and opening from the split row, no components); from the transition, the
 * split asset as registered.
 */
export function noteAsset(asset: Asset, split: TransitionSplitOpening | undefined, periodStart: string): Asset {
  if (!split || periodStart >= split.split_date) return asset
  const opening = roundOre(Number(split.original_opening) || 0)
  return {
    ...asset,
    k3_components: null,
    components: [],
    acquisition_cost: roundOre(Number(split.original_cost) || 0),
    salvage_value: roundOre(Number(split.original_salvage) || 0),
    opening_accumulated_depreciation: opening,
    opening_depreciation_date: opening > 0 ? split.original_opening_date : null,
  }
}

/**
 * Whether a posted schedule of a period starting `start` is counted on top
 * of the asset's opening. From the transition a split asset's opening already
 * holds every row posted before the transition date, so only rows of periods
 * from that date count; a row whose period is unknown cannot be placed and is
 * not counted for a split asset. Otherwise every row counts.
 */
function countsOnTopOfOpening(
  split: TransitionSplitOpening | undefined,
  periodStart: string,
  rowPeriodStart: string | undefined,
): boolean {
  if (!split || periodStart < split.split_date) return true
  return rowPeriodStart !== undefined && rowPeriodStart >= split.split_date
}

/** Posted (journal-linked) schedule rows for the whole company, paginated. */
export async function loadPostedSchedules(
  supabase: SupabaseClient,
  companyId: string,
): Promise<PostedScheduleRow[]> {
  return fetchAllRows<PostedScheduleRow>(({ from, to }) =>
    supabase
      .from('depreciation_schedules')
      .select('id, asset_id, fiscal_period_id, planned_depreciation, journal_entry_id')
      .eq('company_id', companyId)
      .not('journal_entry_id', 'is', null)
      .order('id')
      .range(from, to),
  )
}

/**
 * What the component assets' posted rows charged per component
 * (depreciation_schedule_components). One read, none when no component asset
 * has a posted row.
 */
export async function loadPostedComponentSplits(
  supabase: SupabaseClient,
  companyId: string,
  assets: readonly Asset[],
  postedSchedules: readonly PostedScheduleRow[],
): Promise<ComponentSplitRow[]> {
  const componentAssets = new Set(assets.filter(hasComponentRows).map((asset) => asset.id))
  const ids = postedSchedules.flatMap((row) =>
    row.id && row.journal_entry_id != null && componentAssets.has(row.asset_id) ? [row.id] : [],
  )
  return ids.length === 0 ? [] : loadComponentSplits(supabase, companyId, ids)
}

/**
 * A component as an asset of its own. One that came later than the asset, in
 * the place of another or as a new part, is bought (K3 17.5) however the
 * asset itself came in; the others came in with it.
 */
function componentAsAsset(asset: Asset, component: ComponentPlan): Asset {
  const row = asset.components?.find((candidate) => candidate.id === component.id)
  const cameLater = component.acquisitionDate > asset.acquisition_date || Boolean(row?.replaces_component_id)
  const opening = {
    opening_accumulated_depreciation: component.opening?.amount ?? 0,
    opening_depreciation_date: component.opening?.date ?? null,
  }
  return {
    ...asset,
    ...opening,
    id: `${asset.id}:${component.id}`,
    acquisition_date: component.acquisitionDate,
    acquisition_type: cameLater ? 'purchase' : asset.acquisition_type,
    acquisition_cost: component.cost,
    salvage_value: component.salvage,
    useful_life_months: component.usefulLifeMonths ?? 0,
    depreciation_start_date: component.depreciationStartDate,
    disposed_at: component.derecognisedAt ?? asset.disposed_at,
    // The one component, so what is not posted is previewed on its own plan.
    components: row ? [row] : undefined,
    k3_components: [
      {
        ...opening,
        component_id: component.id,
        name: component.name,
        cost: component.cost,
        useful_life_months: component.usefulLifeMonths,
        salvage_value: component.salvage,
        acquisition_date: component.acquisitionDate,
        depreciation_start_date: component.depreciationStartDate,
      },
    ],
    // A component asset is written down per component
    // (guard_asset_components_impairment).
    value_adjustments: asset.value_adjustments?.filter((adjustment) => adjustment.component_id === component.id),
  }
}

/**
 * The register as a K3 year's note reads it: an asset depreciated per
 * component is its components, each an asset of its own. The asset row holds
 * the components active today (its cost is their sum), but the note shows
 * the year (ÅRL 5 kap. 8 § första stycket): a component replaced during it
 * was on the books when it opened and left them that day, and the one in its
 * place, or a new part, came in during it (K3 17.5, 17.21, 17.21A).
 *
 * A component was charged its part of each posted row of its asset, nothing
 * where the row does not name it, and up to the day it left what the
 * replacement voucher charged (derecognition_depreciation). A row that names
 * no component was posted on the asset as a whole, before it had components,
 * and is in the openings of those the asset was split on: such an asset gets
 * components only through the split at the transition to K3
 * (guard_asset_components), which carries that depreciation into them, and
 * from then on every posting names them (check_asset_component_split). A
 * component registered later has no opening: it was charged nothing then. K3 35.18: "Materiella
 * anläggningstillgångar, som enligt punkt 17.4 ska delas upp på komponenter,
 * får inte räknas om retroaktivt. Det redovisade värdet för dessa tillgångar
 * ska, per tidpunkten för övergång, delas upp på betydande komponenter." The
 * K2 years are in the books once, and so in the note, also when the record
 * of the split is gone (deleting the transition voucher deletes it).
 */
export function componentsAsAssets(params: {
  /** The assets as the note reads them for the year (noteAsset). */
  assets: readonly Asset[]
  postedSchedules: readonly PostedScheduleRow[]
  /** What the component assets' posted rows charged per component (loadPostedComponentSplits). */
  componentSplits: readonly ComponentSplitRow[]
  fiscalPeriods: readonly PeriodLike[]
}): { assets: Asset[]; postedSchedules: PostedScheduleRow[] } {
  const chargesBySchedule = new Map<string, Map<string, number>>()
  for (const { schedule_id, component_id, amount } of params.componentSplits) {
    const charges = chargesBySchedule.get(schedule_id) ?? new Map<string, number>()
    chargesBySchedule.set(schedule_id, charges.set(component_id, amount))
  }
  const rowsByAsset = new Map<string, PostedScheduleRow[]>()
  for (const row of params.postedSchedules) {
    rowsByAsset.set(row.asset_id, [...(rowsByAsset.get(row.asset_id) ?? []), row])
  }

  const assets: Asset[] = []
  const postedSchedules: PostedScheduleRow[] = []
  for (const asset of params.assets) {
    const rows = rowsByAsset.get(asset.id) ?? []
    const components = componentsOf(asset)
    if (components.length === 0) {
      assets.push(asset)
      postedSchedules.push(...rows)
      continue
    }
    for (const component of components) {
      const part = componentAsAsset(asset, component)
      assets.push(part)
      const charged = new Map<string, PostedScheduleRow>()
      const charge = (fiscalPeriodId: string, amount: number, journalEntryId: string | null) => {
        const sum = roundOre((Number(charged.get(fiscalPeriodId)?.planned_depreciation) || 0) + amount)
        charged.set(fiscalPeriodId, {
          asset_id: part.id,
          fiscal_period_id: fiscalPeriodId,
          planned_depreciation: sum,
          journal_entry_id: journalEntryId,
        })
      }
      for (const row of rows) {
        const charges = row.id ? chargesBySchedule.get(row.id) : undefined
        if (charges || !component.opening) charge(row.fiscal_period_id, charges?.get(component.id) ?? 0, row.journal_entry_id)
      }
      const left = component.derecognisedAt
      const leftIn = left && params.fiscalPeriods.find((period) => period.period_start <= left && left <= period.period_end)
      if (leftIn) {
        const row = part.components?.[0]
        charge(leftIn.id, Number(row?.derecognition_depreciation) || 0, row?.derecognition_journal_entry_id ?? null)
      }
      postedSchedules.push(...charged.values())
    }
  }
  return { assets, postedSchedules }
}

function isoAddDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Shift an ISO date by whole years, clamping Feb 29 to Feb 28. */
function isoShiftYears(iso: string, deltaYears: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  const year = d.getUTCFullYear() + deltaYears
  const month = d.getUTCMonth()
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return new Date(Date.UTC(year, month, Math.min(d.getUTCDate(), lastDay)))
    .toISOString()
    .slice(0, 10)
}

/** What an asset was charged before a period. */
interface ChargedBefore {
  /** Per component, or on an asset without components as a whole. */
  byUnit: ReadonlyMap<string, number>
  /** The posted rows; the total where nothing is posted and byUnit is a preview itself. */
  prior: PriorDepreciation
  /** The fiscal periods with a posted row. */
  periods: ReadonlySet<string>
}

/**
 * What the register would post on an asset for a period it has posted
 * nothing for, per unit as in `byUnit`: the engines proposeAnnualPostings
 * asks, told what it tells them. Written down to its salvage value, or not
 * taken into use yet, an asset is charged nothing.
 */
function plannedCharges(
  asset: Asset,
  period: Omit<PeriodLike, 'id'>,
  before: ChargedBefore,
  fiscalPeriods: readonly PeriodLike[],
): Array<[unit: string, amount: number]> {
  const writtenDown = writtenDownByKey(asset, { before: period.period_start })
  const isComplete = (anchor: string) => historyCompleteFrom(anchor, period.period_start, fiscalPeriods, before.periods)
  if (componentsOf(asset).length > 0) {
    const { perComponent } = computeComponentDepreciation(asset, period, { posted: before.byUnit, writtenDown, isComplete })
    return perComponent.map(({ componentId, amount }) => [componentId, amount])
  }
  if (!usesUnitEngine(asset)) return [[asset.id, computeAnnualDepreciation(asset, period, before.prior).amount]]
  const history = { posted: before.byUnit.get(asset.id) ?? 0, writtenDown: writtenDown.get(asset.id) ?? 0, isComplete }
  return [[asset.id, computeUnitCharge(plainAssetUnit(asset, history, period.period_start), period).amount]]
}

const sumOfUnits = (charges: Iterable<readonly [unit: string, amount: number]>): number =>
  sumOre([...charges].map(([, amount]) => amount))

/**
 * Accumulated depreciation at period start, per unit, for an asset with NO
 * posted prior schedules. Iterates prior years chronologically through the
 * engine (declining methods compound, so order matters): real DB fiscal
 * periods where they exist, synthetic 12-month windows stepped back from
 * the earliest known period start for the pre-onboarding years before.
 */
function fallbackAccumulatedBefore(
  asset: Asset,
  currentPeriodStart: string,
  fiscalPeriods: PeriodLike[],
): Map<string, number> {
  const priorPeriods = fiscalPeriods
    .filter((p) => p.period_start < currentPeriodStart)
    .sort((a, b) => a.period_start.localeCompare(b.period_start))

  const anchorStart =
    priorPeriods.length > 0 ? priorPeriods[0].period_start : currentPeriodStart
  const synthetic: Array<Omit<PeriodLike, 'id'> & { id?: string }> = []
  let windowEnd = isoAddDays(anchorStart, -1)
  let windowStart = isoShiftYears(anchorStart, -1)
  while (windowEnd >= asset.acquisition_date) {
    synthetic.unshift({ period_start: windowStart, period_end: windowEnd })
    windowEnd = isoAddDays(windowStart, -1)
    windowStart = isoShiftYears(windowStart, -1)
  }

  const byUnit = new Map<string, number>()
  const periods = new Set<string>()
  for (const window of [...synthetic, ...priorPeriods]) {
    if (window.period_end < asset.acquisition_date) continue
    for (const [unit, amount] of plannedCharges(asset, window, { byUnit, prior: sumOfUnits(byUnit), periods }, fiscalPeriods)) {
      byUnit.set(unit, roundOre((byUnit.get(unit) ?? 0) + amount))
    }
    if (window.id) periods.add(window.id)
  }
  return byUnit
}

/**
 * Resolve booked-anchored figures for every asset alive in the period.
 * Assets disposed before the period are omitted (the note skips them).
 */
export function computeAssetNoteFigures(params: {
  assets: Asset[]
  postedSchedules: PostedScheduleRow[]
  fiscalPeriods: PeriodLike[]
  currentPeriodId: string
  /** Assets split on components at the transition to K3. */
  transitionSplits?: readonly TransitionSplitOpening[]
  /** What the posted rows charged per component (loadPostedComponentSplits), for an asset row with several (a K2 report). */
  componentSplits?: readonly ComponentSplitRow[]
}): Map<string, AssetDepreciationFigures> {
  const { postedSchedules, fiscalPeriods, currentPeriodId } = params
  const currentPeriod = fiscalPeriods.find((p) => p.id === currentPeriodId)
  if (!currentPeriod) {
    throw new Error('Current fiscal period not found in fiscal period list')
  }

  const periodStartById = new Map(fiscalPeriods.map((p) => [p.id, p.period_start]))
  const byAsset = new Map<string, PostedScheduleRow[]>()
  for (const row of postedSchedules) {
    if (row.journal_entry_id == null) continue
    const list = byAsset.get(row.asset_id)
    if (list) list.push(row)
    else byAsset.set(row.asset_id, [row])
  }

  const splitByAsset = new Map((params.transitionSplits ?? []).map((split) => [split.asset_id, split]))

  const figures = new Map<string, AssetDepreciationFigures>()
  for (const registered of params.assets) {
    if (registered.disposed_at && registered.disposed_at < currentPeriod.period_start) continue

    const split = splitByAsset.get(registered.id)
    const asset = noteAsset(registered, split, currentPeriod.period_start)
    // Rows already in the opening (posted before a K3 transition split) are
    // not counted again.
    const rows = (byAsset.get(asset.id) ?? []).filter((r) =>
      countsOnTopOfOpening(split, currentPeriod.period_start, periodStartById.get(r.fiscal_period_id)),
    )
    const currentPosted = rows.find((r) => r.fiscal_period_id === currentPeriodId)
    const priorPosted = rows.filter((r) => {
      const start = periodStartById.get(r.fiscal_period_id)
      return start != null && start < currentPeriod.period_start
    })

    // Depreciation booked in a previous system before the asset entered
    // Accounted. It is on the ledger's 12x9 balance but on no schedule row,
    // so it is added to the booked figures here. An opening amount dated
    // inside the current period is treated as on the books at its start (the
    // usual case is a fiscal-year-end date, which lands before the period).
    const opening = openingDepreciationOf(asset)
    const openingAck =
      opening && opening.date <= currentPeriod.period_end ? opening.amount : 0

    // Depreciation booked or planned in Accounted before the period. The
    // engine is fed this alone (its opening-balance path reads the opening
    // amount from the asset itself).
    let accountedAck: number
    let before: ChargedBefore
    const periods = new Set(priorPosted.map((r) => r.fiscal_period_id))
    if (priorPosted.length > 0) {
      accountedAck = roundOre(
        priorPosted.reduce((sum, r) => sum + (Number(r.planned_depreciation) || 0), 0),
      )
      const components = componentsOf(asset)
      before = {
        byUnit: components.length > 1
          ? postedByComponent(params.componentSplits ?? [], new Set(priorPosted.flatMap((r) => r.id ?? [])))
          : new Map([[components[0]?.id ?? asset.id, accountedAck]]),
        prior: postedDepreciationHistory(priorPosted, fiscalPeriods) ?? accountedAck,
        periods,
      }
    } else if (asset.acquisition_date >= currentPeriod.period_start) {
      accountedAck = 0
      before = { byUnit: new Map(), prior: [], periods }
    } else {
      const byUnit = fallbackAccumulatedBefore(asset, currentPeriod.period_start, fiscalPeriods)
      accountedAck = sumOfUnits(byUnit)
      before = { byUnit, prior: accountedAck, periods }
    }
    const ibAck = roundOre(openingAck + accountedAck)
    const planned = () => sumOfUnits(plannedCharges(asset, currentPeriod, before, fiscalPeriods))

    const disposedDuringPeriod =
      asset.disposed_at != null &&
      asset.disposed_at >= currentPeriod.period_start &&
      asset.disposed_at <= currentPeriod.period_end

    let aretsAvskrivning: number
    let avgaendeAck = 0
    if (disposedDuringPeriod) {
      const hasAnyPosted = rows.length > 0
      if (hasAnyPosted) {
        // Mirror sumPostedDepreciation()/disposeAsset(): the ledger reversed
        // exactly the sum of all posted rows, and the current year's charge
        // is whatever was posted for this period (often nothing).
        aretsAvskrivning = currentPosted
          ? Number(currentPosted.planned_depreciation) || 0
          : 0
        avgaendeAck = roundOre(
          openingAck +
            rows.reduce((sum, r) => sum + (Number(r.planned_depreciation) || 0), 0),
        )
      } else {
        // Nothing ever posted: preview what the engine would have booked so
        // the disposed asset still nets out of the roll-forward.
        aretsAvskrivning = planned()
        avgaendeAck = roundOre(ibAck + aretsAvskrivning)
      }
    } else if (currentPosted) {
      aretsAvskrivning = Number(currentPosted.planned_depreciation) || 0
    } else {
      aretsAvskrivning = planned()
    }

    figures.set(asset.id, {
      ibAck,
      aretsAvskrivning: roundOre(aretsAvskrivning),
      avgaendeAck,
    })
  }
  return figures
}
