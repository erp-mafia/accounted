/**
 * The INK2S 4.9 adjustment for one fiscal year, read from the register:
 * the year's posted depreciation and net write-down on buildings,
 * förbättringsutgifter på annans fastighet, markanläggningar and mark
 * against each asset's tax plan (building-tax.ts). Read by the INK2
 * declaration and by the bolagsskatt computation, so the tax booked and the
 * tax declared agree.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { roundOre } from '@/lib/money'
import { chunk } from '@/lib/utils'
import { AssetNotFoundError, getAsset, listAssets } from './asset-service'
import {
  buildingTaxAdjustment,
  deductedBeforePlanOf,
  isTaxRealProperty,
  realPropertyOnTaxPlan,
  realPropertyWithLaterTaxPlan,
  realPropertyWithoutTaxPlan,
  takesTaxPlan,
  taxDeductedBefore,
  taxPlanForYear,
  taxValueAt,
  type BuildingTaxAdjustment,
} from './building-tax'
import { bookCostAt } from './carrying-amount'
import { addDaysIso } from './plan-calendar'
import { loadCarryingAmountsAt } from './register-carrying-amounts'
import { effectiveAdjustments } from './value-adjustments'
import type { Asset, FiscalPeriod } from '@/types'

/**
 * The book charge that stood as the tax deduction before each plan reached
 * its asset (DeductedBeforePlan in building-tax.ts), for the assets whose
 * plan reaches the year starting yearStart but was stated after an earlier
 * year was closed (tax_plan_applies_from later than the plan's start). Those years were
 * declared without a 4.9 adjustment: the cost on the books the day before
 * tax_plan_applies_from less the carrying amount then, which is the opening
 * accumulated depreciation, the depreciation posted and the net write-down.
 * One carrying-amount read per such day, none when no plan was stated late.
 */
async function loadBookChargeBeforePlans(
  supabase: SupabaseClient,
  companyId: string,
  assets: readonly Asset[],
  yearStart: string,
): Promise<Map<string, number>> {
  const byDay = new Map<string, Asset[]>()
  for (const asset of assets) {
    const plan = taxPlanForYear(asset, yearStart)
    const appliesFrom = asset.tax_plan_applies_from ?? null
    if (!plan || !appliesFrom || appliesFrom <= plan.from) continue
    const day = addDaysIso(appliesFrom, -1)
    byDay.set(day, [...(byDay.get(day) ?? []), asset])
  }
  const charges = new Map<string, number>()
  for (const [day, group] of byDay) {
    const carrying = await loadCarryingAmountsAt(supabase, companyId, group, day)
    for (const asset of group) {
      charges.set(asset.id, roundOre(Math.max(0, bookCostAt(asset, day) - (carrying.get(asset.id) ?? 0))))
    }
  }
  return charges
}

export async function loadBuildingTaxAdjustment(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
): Promise<BuildingTaxAdjustment> {
  const assets = (await listAssets(supabase, companyId)).filter(
    (asset) => isTaxRealProperty(asset) && !(asset.disposed_at && asset.disposed_at < period.period_start),
  )
  if (assets.length === 0) return { net: 0, lines: [], warnings: [] }

  const schedules = (
    await Promise.all(
      chunk(assets.map((asset) => asset.id), 200).map((ids) =>
        fetchAllRows<{ id: string; asset_id: string; planned_depreciation: number | string }>(({ from, to }) =>
          supabase
            .from('depreciation_schedules')
            .select('id, asset_id, planned_depreciation')
            .eq('company_id', companyId)
            .eq('fiscal_period_id', period.id)
            .in('asset_id', ids)
            .not('journal_entry_id', 'is', null)
            .order('id', { ascending: true })
            .range(from, to),
        ),
      ),
    )
  ).flat()
  const depreciation = new Map<string, number>()
  for (const row of schedules) {
    depreciation.set(row.asset_id, roundOre((depreciation.get(row.asset_id) ?? 0) + (Number(row.planned_depreciation) || 0)))
  }
  // A förbättringsutgift på annans fastighet on a tax plan that left the
  // register this year: the book residual its disposal wrote off, its
  // carrying amount with the year's depreciation posted (IL 19 kap. 28 §,
  // building-tax.ts). No read when there is none.
  const residuals = await loadCarryingAmountsAt(
    supabase,
    companyId,
    assets.filter(
      (asset) =>
        asset.category === 'leasehold_improvement' &&
        asset.disposed_at &&
        asset.disposed_at <= period.period_end &&
        taxPlanForYear(asset, period.period_start) !== null,
    ),
    period.period_end,
  )
  // A plan stated after a closed year: the book charge that stood before it.
  const bookBeforePlans = await loadBookChargeBeforePlans(supabase, companyId, assets, period.period_start)

  return buildingTaxAdjustment(
    assets.map((asset) => {
      const writtenDown = effectiveAdjustments(asset)
        .filter((row) => row.adjustment_date >= period.period_start && row.adjustment_date <= period.period_end)
        .reduce((sum, row) => sum + (row.kind === 'impairment' ? 1 : -1) * (Number(row.amount) || 0), 0)
      const residual = residuals.get(asset.id)
      const bookBeforePlan = bookBeforePlans.get(asset.id)
      return {
        asset,
        book: roundOre((depreciation.get(asset.id) ?? 0) + writtenDown),
        ...(residual !== undefined ? { residual } : {}),
        ...(bookBeforePlan !== undefined ? { bookBeforePlan } : {}),
      }
    }),
    period,
  )
}

/** What a category of real property has had deducted for tax through a year end. */
export interface AccumulatedTaxDeductions {
  /** The deductions through the year end, öre. */
  amount: number
  /** The assets on a tax plan behind the amount, by name. */
  assets: string[]
  /** The assets held at the year end without a tax plan: their deductions are not known. */
  withoutPlan: string[]
}

/**
 * INK2S 4.17 (byggnader) and 4.18 (markanläggningar): "företagets
 * sammanlagda värdeminskningsavdrag som skett fram till beskattningsårets
 * utgång och som ska återföras när byggnaden säljs" (SKV 294). Per asset
 * still held at the year end, what its tax plan has deducted through that
 * day (taxDeductedBefore: the plan from its start, or for a plan stated
 * late the book charge that stood until then and the plan from there). An
 * asset that left the register in the year is out: its deductions were
 * återförda at the sale. Förbättringsutgifter på annans fastighet and mark
 * are in neither point.
 */
export async function loadAccumulatedTaxDeductions(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
): Promise<{ buildings: AccumulatedTaxDeductions; landImprovements: AccumulatedTaxDeductions }> {
  const held = (await listAssets(supabase, companyId)).filter(
    (asset) =>
      (asset.category === 'building' || asset.category === 'land_improvement') &&
      asset.acquisition_date <= period.period_end &&
      !(asset.disposed_at && asset.disposed_at <= period.period_end),
  )
  const buildings: AccumulatedTaxDeductions = { amount: 0, assets: [], withoutPlan: [] }
  const landImprovements: AccumulatedTaxDeductions = { amount: 0, assets: [], withoutPlan: [] }
  if (held.length === 0) return { buildings, landImprovements }

  const bookBeforePlans = await loadBookChargeBeforePlans(supabase, companyId, held, period.period_start)
  const dayAfter = addDaysIso(period.period_end, 1)
  for (const asset of held) {
    const target = asset.category === 'building' ? buildings : landImprovements
    const plan = taxPlanForYear(asset, period.period_start)
    if (!plan) {
      target.withoutPlan.push(asset.name)
      continue
    }
    const prior = deductedBeforePlanOf(asset, bookBeforePlans.get(asset.id))
    target.amount = roundOre(target.amount + taxDeductedBefore(plan, dayAfter, prior))
    target.assets.push(asset.name)
  }
  return { buildings, landImprovements }
}

/** A building's carrying amount and tax value at the balansdag (K3 29.14). */
export interface BuildingTemporaryDifference {
  assetId: string
  name: string
  carryingAmount: number
  taxValue: number
}

/**
 * The temporary differences of the buildings and markanläggningar with a
 * tax plan, for the K3 deferred tax: the carrying amount at the balansdag
 * (carryingAmountAt: per component for a component asset) against the tax
 * value (mark at cost, the rest on its tax plan). Assets without a tax plan
 * for the year are left out: with no plan stated their tax value is not
 * known (realPropertyWithoutTaxPlan names them), and a plan stated after the
 * year was closed does not reach it (taxPlanForYear).
 */
export async function loadBuildingTemporaryDifferences(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'>,
  options: {
    /** The first day of the fiscal year the figures belong to, for which plans reach it (default period_start). */
    yearStart?: string
    /** The register as the caller already read it (listAssets); read here when absent. */
    assets?: readonly Asset[]
  } = {},
): Promise<BuildingTemporaryDifference[]> {
  const yearStart = options.yearStart ?? period.period_start
  const assets = realPropertyOnTaxPlan(options.assets ?? (await listAssets(supabase, companyId)), period, yearStart)
  if (assets.length === 0) return []
  const [carrying, bookBeforePlans] = await Promise.all([
    loadCarryingAmountsAt(supabase, companyId, assets, period.period_end),
    loadBookChargeBeforePlans(supabase, companyId, assets, yearStart),
  ])
  return assets.map((asset) => {
    const plan = taxPlanForYear(asset, yearStart)!
    const cost = roundOre(Number(asset.acquisition_cost))
    return {
      assetId: asset.id,
      name: asset.name,
      carryingAmount: carrying.get(asset.id) ?? 0,
      // The mark part is held at cost for tax as in the books.
      taxValue: roundOre(
        cost - plan.basis + taxValueAt(plan, period.period_end, deductedBeforePlanOf(asset, bookBeforePlans.get(asset.id))),
      ),
    }
  })
}

export const TaxPlanSchema = z
  .object({
    tax_depreciation_rate: z.number().gt(0).max(100).nullable(),
    tax_depreciation_from: z.string().regex(ISO_DATE_RE).nullable().optional(),
    tax_primary_allowance: z.boolean().optional(),
  })
  .strict()

export type TaxPlanInput = z.infer<typeof TaxPlanSchema>

/** A tax plan the asset cannot carry (400 INVALID_TAX_PLAN), with the Swedish reason. */
export class AssetTaxPlanInvalidError extends Error {
  readonly code = 'INVALID_TAX_PLAN'
  constructor(message: string) {
    super(message)
    this.name = 'AssetTaxPlanInvalidError'
  }
}

/** A tax plan a closed or locked year was declared with (409 TAX_PLAN_USED_BY_CLOSED_YEAR). */
export class AssetTaxPlanLockedError extends Error {
  readonly code = 'TAX_PLAN_USED_BY_CLOSED_YEAR'
  constructor() {
    super(
      'Den skattemässiga avskrivningsplanen har använts för ett räkenskapsår som är stängt eller låst, och det årets deklaration (INK2S 4.9) får inte ändras i efterhand. Planen kan därför inte ändras eller tas bort här.',
    )
    this.name = 'AssetTaxPlanLockedError'
  }
}

/**
 * The first day a plan stated now reaches: the day after the last fiscal
 * year that is closed, locked or behind the company lock date, or null when
 * no year is. The database sets tax_plan_applies_from by the same rule
 * (set_asset_tax_plan_applies_from); read here for a dry run, which writes
 * nothing.
 */
async function taxPlanReachesFrom(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  const [{ data: periods, error }, { data: settings, error: settingsError }] = await Promise.all([
    supabase
      .from('fiscal_periods')
      .select('period_end, is_closed, locked_at, closing_entry_id')
      .eq('company_id', companyId),
    supabase.from('company_settings').select('bookkeeping_locked_through').eq('company_id', companyId).maybeSingle(),
  ])
  if (error) throw new Error(`Kunde inte läsa räkenskapsåren: ${error.message}`)
  if (settingsError) throw new Error(`Kunde inte läsa låsdatumet: ${settingsError.message}`)
  const lock = (settings as { bookkeeping_locked_through?: string | null } | null)?.bookkeeping_locked_through ?? null
  const done = ((periods ?? []) as Array<{ period_end: string; is_closed: boolean; locked_at: string | null; closing_entry_id: string | null }>)
    .filter((row) => row.is_closed || row.locked_at || row.closing_entry_id || (lock !== null && row.period_end <= lock))
    .map((row) => row.period_end)
    .sort()
  const last = done[done.length - 1]
  return last ? addDaysIso(last, 1) : null
}

/**
 * A plan stated now reaches the fiscal year (taxPlanReachesFrom): neither
 * the year nor a later one is closed, locked or behind the company lock
 * date. Such a year still takes the year-end's inputs and postings too.
 */
export async function taxPlanReachesYear(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'period_start'>,
): Promise<boolean> {
  const from = await taxPlanReachesFrom(supabase, companyId)
  return from === null || from <= period.period_start
}

/**
 * The real property the K3 deferred tax waits on a tax plan for: held on
 * the balansdag with no plan stated at all (realPropertyWithoutTaxPlan), in
 * a year a plan stated now reaches. The one definition for the year-end's
 * warning (buildDeferredTaxProposal) and the K3 årsredovisning
 * (k3-deferred-tax.ts). A year no plan can reach any more keeps the
 * declaration it was filed with: without a plan it had no INK2S 4.9
 * adjustment for the asset (loadBuildingTaxAdjustment), so the book
 * depreciation stood as the deduction and there is no plan left to wait
 * for. A plan stated after that does not reach the year either, also once
 * it is opened again (taxPlanForYear), so the asset waits on nothing there.
 */
export async function realPropertyAwaitingTaxPlan<A extends Asset>(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'period_start' | 'period_end'>,
  assets: readonly A[],
): Promise<A[]> {
  const planless = realPropertyWithoutTaxPlan(assets, period)
  if (planless.length === 0) return []
  return (await taxPlanReachesYear(supabase, companyId, period)) ? planless : []
}

/**
 * The real property whose stated tax plan applies from a later year
 * (realPropertyWithLaterTaxPlan), in a year a plan stated now reaches: the
 * one definition for the year-end's warning (buildDeferredTaxProposal) and
 * the K3 årsredovisning's (k3-deferred-tax.ts), both laterTaxPlanWarning.
 * The year was out of the plan's reach (closed, locked or behind the lock
 * date) when the plan was stated and is within reach again, so a plan meant
 * for it can be removed and stated again. A year still out of reach keeps
 * the declaration it was filed with, and nothing is said.
 */
export async function reachableRealPropertyWithLaterTaxPlan<A extends Asset>(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'period_start' | 'period_end'>,
  assets: readonly A[],
): Promise<A[]> {
  const later = realPropertyWithLaterTaxPlan(assets, period)
  if (later.length === 0) return []
  return (await taxPlanReachesYear(supabase, companyId, period)) ? later : []
}

/**
 * State the tax plan of a building, a förbättringsutgift på annans
 * fastighet or a markanläggning (IL 19 kap. 5-5 a §§ and 26 §, 20 kap.
 * 5 §). Not part of the book basis. It reaches only fiscal years
 * that are still open when it is stated (tax_plan_applies_from, set by the
 * database), so INK2S 4.9 and the deferred tax of a closed or locked year
 * never move; once a year it reached is closed or locked, the plan is
 * fixed (AssetTaxPlanLockedError).
 */
export async function setAssetTaxPlan(
  supabase: SupabaseClient,
  companyId: string,
  assetId: string,
  input: TaxPlanInput,
  /** dryRun: the same checks; answers the asset as it would read, nothing written. */
  options: { dryRun?: boolean } = {},
): Promise<Asset> {
  const asset = await getAsset(supabase, companyId, assetId)
  if (!asset) throw new AssetNotFoundError()
  if (!takesTaxPlan(asset.category)) {
    throw new AssetTaxPlanInvalidError(
      'En skattemässig avskrivningsplan anges för byggnader, förbättringsutgifter på annans fastighet och markanläggningar (IL 19 och 20 kap.).',
    )
  }
  const rate = input.tax_depreciation_rate
  if (asset.category === 'land_improvement' && rate !== null && rate > 10) {
    throw new AssetTaxPlanInvalidError('En markanläggning skrivs av med högst fem procent per år, tio för täckdiken och skogsvägar (IL 20 kap. 5 §).')
  }
  if (asset.category === 'leasehold_improvement' && rate !== null && rate > 10) {
    throw new AssetTaxPlanInvalidError(
      'En förbättringsutgift på annans fastighet skrivs av med högst fem procent per år, tio för täckdiken (IL 19 kap. 26 §).',
    )
  }
  const from = input.tax_depreciation_from ?? null
  if (from && from < asset.acquisition_date) {
    throw new AssetTaxPlanInvalidError('Den skattemässiga avskrivningen kan inte börja före anskaffningsdatum.')
  }
  const primary = input.tax_primary_allowance === true
  if (primary && asset.category !== 'building') {
    throw new AssetTaxPlanInvalidError('Primäravdrag görs bara för hyreshus (IL 19 kap. 5 a §).')
  }
  const plan = {
    tax_depreciation_rate: rate,
    tax_depreciation_from: rate === null ? null : from,
    tax_primary_allowance: rate === null ? false : primary,
  }
  const unchanged =
    (asset.tax_depreciation_rate === null || asset.tax_depreciation_rate === undefined
      ? null
      : Number(asset.tax_depreciation_rate)) === plan.tax_depreciation_rate &&
    (asset.tax_depreciation_from ?? null) === plan.tax_depreciation_from &&
    (asset.tax_primary_allowance === true) === plan.tax_primary_allowance
  if (unchanged) return asset
  const reachesFrom = await taxPlanReachesFrom(supabase, companyId)
  const appliedFrom = asset.tax_plan_applies_from ?? null
  if (appliedFrom && reachesFrom && appliedFrom < reachesFrom) throw new AssetTaxPlanLockedError()
  if (options.dryRun) {
    return {
      ...asset,
      ...plan,
      tax_plan_applies_from: plan.tax_depreciation_rate === null ? null : reachesFrom ?? appliedFrom ?? asset.acquisition_date,
    }
  }
  const { error } = await supabase
    .from('assets')
    .update({
      tax_depreciation_rate: plan.tax_depreciation_rate,
      tax_depreciation_from: plan.tax_depreciation_from,
      tax_primary_allowance: plan.tax_primary_allowance,
    })
    .eq('id', assetId)
    .eq('company_id', companyId)
  if (error) {
    if (error.message === 'TAX_PLAN_USED_BY_CLOSED_YEAR') throw new AssetTaxPlanLockedError()
    throw new Error(`Kunde inte spara den skattemässiga avskrivningsplanen: ${error.message}`)
  }
  return (await getAsset(supabase, companyId, assetId)) ?? asset
}

