/**
 * Tax depreciation of buildings, förbättringsutgifter på annans fastighet
 * and markanläggningar (IL 19 kap. 4-5 a §§ and 26 §, 20 kap. 4-5 §§) and
 * the INK2S punkt 4.9 adjustment it gives. Pure.
 *
 * The tax plan is straight-line on the tax basis: a percentage a year (set
 * by the building's economic life, IL 19:5; at most five percent for a
 * förbättringsutgift på annans fastighet, ten for täckdiken, IL 19:26; at
 * most five percent for a markanläggning, ten for täckdiken and
 * skogsvägar, IL 20:5) from the day the building was completed or
 * acquired, pro rata for the part of a fiscal year it is held, scaled by
 * the year's length in months. A hyreshus newly built, extended or
 * rebuilt adds the primäravdrag (IL 19:5 a): two percentage points a year
 * for the six years from completion. The plan never deducts more than the
 * basis. A plan stated after a year was closed did not reach the years
 * before it: their book charge stood as the deduction and counts as
 * deducted (DeductedBeforePlan), so the total never passes the basis.
 *
 * The tax basis is the acquisition value: for a K3 component asset the
 * depreciable components, never the mark component (mark is never written
 * off, for tax either).
 *
 * INK2S 4.9 corrects the books to the tax plan: the year's book
 * depreciation and net write-down on buildings, förbättringsutgifter på
 * annans fastighet, markanläggningar and mark are added back (7666), the
 * year's tax depreciation deducted (7765), filed net in whichever field it
 * falls.
 *
 * A förbättringsutgift på annans fastighet that leaves the register (the
 * nyttjanderätt ends) has what is left of its tax basis deducted that year
 * (IL 19 kap. 28 § andra stycket), and the book residual the disposal wrote
 * off is added back in its place: over the asset's life 4.9 nets to zero.
 */
import { roundOre } from '@/lib/money'
import { activeComponentsOf, hasComponents } from './component-depreciation'
import { addDaysIso, addMonthsIso, earlierIso, laterIso, monthsBetween } from './plan-calendar'
import type { Asset, AssetCategory, FiscalPeriod } from '@/types'

type Period = Pick<FiscalPeriod, 'period_start' | 'period_end'>

/**
 * The categories IL 19 and 20 kap. cover in the register: buildings,
 * förbättringsutgifter på annans fastighet (19:26), markanläggningar and
 * mark. Byggnadsinventarier, also a tenant's (19:27), follow 18 kap. and
 * belong in an inventarier category.
 */
export function isTaxRealProperty(asset: Pick<Asset, 'category'>): boolean {
  return takesTaxPlan(asset.category) || asset.category === 'land'
}

/** The categories that carry a tax plan of their own: every one above but mark. */
export function takesTaxPlan(category: AssetCategory): boolean {
  return category === 'building' || category === 'leasehold_improvement' || category === 'land_improvement'
}

/** The paragraph a category's tax plan follows, for the messages that name it. */
function taxPlanParagraph(category: AssetCategory): string {
  if (category === 'leasehold_improvement') return 'IL 19 kap. 26 §'
  if (category === 'land_improvement') return 'IL 20 kap. 5 §'
  return 'IL 19 kap. 5 §'
}

/** The asset's tax plan, or null when none is stated (or it is mark). */
export interface TaxPlan {
  basis: number
  /** Percent a year. */
  rate: number
  from: string
  primaryAllowance: boolean
  /** Last day held: the disposal date, if any. */
  until: string | null
}

export function taxPlanOf(
  asset: Pick<
    Asset,
    | 'category'
    | 'acquisition_date'
    | 'acquisition_cost'
    | 'k3_components'
    | 'components'
    | 'disposed_at'
    | 'tax_depreciation_rate'
    | 'tax_depreciation_from'
    | 'tax_primary_allowance'
  >,
): TaxPlan | null {
  const rate = Number(asset.tax_depreciation_rate)
  if (asset.category === 'land' || !(rate > 0)) return null
  const basis = hasComponents(asset)
    ? roundOre(
        activeComponentsOf(asset)
          .filter((component) => component.usefulLifeMonths !== null)
          .reduce((sum, component) => sum + component.cost, 0),
      )
    : roundOre(Number(asset.acquisition_cost))
  return {
    basis,
    rate,
    from: asset.tax_depreciation_from && asset.tax_depreciation_from > asset.acquisition_date
      ? asset.tax_depreciation_from
      : asset.acquisition_date,
    primaryAllowance: asset.category === 'building' && asset.tax_primary_allowance === true,
    until: asset.disposed_at ?? null,
  }
}

/**
 * The asset's tax plan for the fiscal year starting yearStart, or null when
 * the plan does not reach that year: it was stated after the year was
 * closed, locked or put behind the lock date (tax_plan_applies_from, set by
 * the database). Such a year keeps the declaration it was filed with, so
 * INK2S 4.9 and its taxable result never move.
 */
export function taxPlanForYear(
  asset: Parameters<typeof taxPlanOf>[0] & Pick<Asset, 'tax_plan_applies_from'>,
  yearStart: string,
): TaxPlan | null {
  const plan = taxPlanOf(asset)
  if (!plan) return null
  const appliesFrom = asset.tax_plan_applies_from ?? null
  return appliesFrom && yearStart < appliesFrom ? null : plan
}

type TaxPlanAsset = Parameters<typeof taxPlanForYear>[0] & Pick<Asset, 'acquisition_date' | 'disposed_at'>

/** Held on the balansdag: acquired by then and not disposed of by then. */
function heldOn(asset: Pick<Asset, 'acquisition_date' | 'disposed_at'>, balansdag: string): boolean {
  return asset.acquisition_date <= balansdag && !(asset.disposed_at && asset.disposed_at <= balansdag)
}

/**
 * The real property the K3 deferred tax is computed on: held on the
 * balansdag, with a tax plan that reaches the fiscal year starting
 * yearStart, so its tax value (K3 29.15, 29.17) and its temporary
 * difference (29.14) are known. Mark takes no plan of its own (taxPlanOf)
 * and is never here.
 */
export function realPropertyOnTaxPlan<A extends TaxPlanAsset>(
  assets: readonly A[],
  period: Period,
  yearStart: string = period.period_start,
): A[] {
  return assets.filter(
    (asset) => isTaxRealProperty(asset) && heldOn(asset, period.period_end) && taxPlanForYear(asset, yearStart) !== null,
  )
}

/**
 * The assets that take a tax plan of their own, held on the balansdag, with
 * no plan stated at all (taxPlanOf). Their tax value is not known (K3 29.15,
 * 29.17), so the temporary difference the deferred tax is computed on is
 * not either (29.14, 29.19). A plan stated after a year was closed, locked or
 * put behind the lock date does not reach that year (taxPlanForYear): the
 * year was declared without it, with the book depreciation as the deduction
 * and no INK2S 4.9 adjustment, so the asset has no temporary difference
 * there and is not waiting on a plan, also once the year is opened again.
 */
export function realPropertyWithoutTaxPlan<A extends TaxPlanAsset>(assets: readonly A[], period: Period): A[] {
  return assets.filter((asset) => takesTaxPlan(asset.category) && heldOn(asset, period.period_end) && taxPlanOf(asset) === null)
}

/**
 * The assets that take a tax plan of their own, held on the balansdag, with
 * a plan stated that does not reach the fiscal year (taxPlanForYear): it was
 * stated while the year, or a later one, was closed, locked or behind the
 * lock date, and applies from a later year. The year is computed without
 * it: no INK2S 4.9 adjustment for the asset (buildingTaxAdjustment) and no
 * temporary difference on it (realPropertyOnTaxPlan).
 */
export function realPropertyWithLaterTaxPlan<A extends TaxPlanAsset>(assets: readonly A[], period: Period): A[] {
  return assets.filter(
    (asset) =>
      takesTaxPlan(asset.category)
      && heldOn(asset, period.period_end)
      && taxPlanOf(asset) !== null
      && taxPlanForYear(asset, period.period_start) === null,
  )
}

/**
 * What the year-end's deferred tax step and the K3 årsredovisning say of
 * the assets realPropertyWithLaterTaxPlan names, in a year a plan stated now
 * reaches (reachableRealPropertyWithLaterTaxPlan): a warning, never a block.
 * A plan removed and stated again takes the reach of the day it is stated
 * (set_asset_tax_plan_applies_from), so it reaches the year again.
 */
export function laterTaxPlanWarning(names: readonly string[]): string {
  const one = names.length === 1
  const plan = one ? 'planen' : 'planerna'
  return `${one ? 'Den skattemässiga avskrivningsplanen' : 'De skattemässiga avskrivningsplanerna'} för ${names.join(', ')} gäller först från ett senare räkenskapsår: ${one ? 'den' : 'de'} angavs när det här räkenskapsåret, eller ett senare, var stängt, låst eller låg bakom låsdatumet. Året räknas därför utan ${plan}, utan justering av avskrivningen i INK2S 4.9 och utan uppskjuten skatt på ${one ? 'tillgången' : 'tillgångarna'}. Ska ${one ? 'planen' : 'en plan'} gälla redan för det här räkenskapsåret tar du bort den under Skattemässig avskrivning på tillgången i Anläggningstillgångar (töm Procent per år och spara) och anger den sedan igen, men bara om årets inkomstdeklaration inte är inlämnad.`
}

/** Months the plan runs within [start, endInclusive], as a share of 12 a year. */
function planYears(plan: TaxPlan, start: string, endInclusive: string, cap?: string): number {
  const from = laterIso(start, plan.from)
  let to = endInclusive
  if (plan.until) to = earlierIso(to, plan.until)
  if (cap) to = earlierIso(to, cap)
  if (to < from) return 0
  return monthsBetween(from, addDaysIso(to, 1)) / 12
}

/**
 * The tax depreciation of [start, endInclusive] before the cap: the base
 * rate, and the primäravdrag inside its six years.
 */
function planned(plan: TaxPlan, start: string, endInclusive: string): number {
  const base = plan.basis * (plan.rate / 100) * planYears(plan, start, endInclusive)
  if (!plan.primaryAllowance) return base
  const sixYearsEnd = addDaysIso(addMonthsIso(plan.from, 72), -1)
  return base + plan.basis * 0.02 * planYears(plan, start, endInclusive, sixYearsEnd)
}

/** The tax depreciation deducted before a day (the plan from its start). */
export function taxDepreciationBefore(plan: TaxPlan, day: string): number {
  if (day <= plan.from) return 0
  return roundOre(Math.min(plan.basis, planned(plan, plan.from, addDaysIso(day, -1))))
}

/**
 * The deduction taken before a plan reached its asset. A plan stated after a
 * year was closed (tax_plan_applies_from later than the plan's start) never
 * reached the years before: they were declared without a 4.9 adjustment, so
 * their book charge stood as the deduction. bookBeforePlan is that charge:
 * the opening accumulated depreciation, the depreciation posted and the net
 * write-down before appliesFrom.
 */
export interface DeductedBeforePlan {
  appliesFrom: string
  bookBeforePlan: number
}

/** The asset's DeductedBeforePlan, given the book charge before its plan; none without one. */
export function deductedBeforePlanOf(
  asset: Pick<Asset, 'tax_plan_applies_from'>,
  bookBeforePlan: number | undefined,
): DeductedBeforePlan | undefined {
  return bookBeforePlan !== undefined && asset.tax_plan_applies_from
    ? { appliesFrom: asset.tax_plan_applies_from, bookBeforePlan }
    : undefined
}

/**
 * What has been deducted for tax before a day the plan reaches: the plan
 * from its start, or, for a plan that reached the asset late, the book
 * charge that stood until then and the plan from there. Never past the
 * basis: nothing is deducted twice (IL 19 kap. 28 §: the part "som inte har
 * dragits av tidigare").
 */
export function taxDeductedBefore(plan: TaxPlan, day: string, prior?: DeductedBeforePlan): number {
  if (!prior || prior.appliesFrom <= plan.from) return taxDepreciationBefore(plan, day)
  const sincePlan = Math.max(0, taxDepreciationBefore(plan, day) - taxDepreciationBefore(plan, prior.appliesFrom))
  return roundOre(Math.min(plan.basis, Math.max(0, prior.bookBeforePlan) + sincePlan))
}

/** The year's tax depreciation (whole kronor), never past what is left of the basis. */
export function taxDepreciationForYear(plan: TaxPlan, period: Period, prior?: DeductedBeforePlan): number {
  const before = taxDeductedBefore(plan, period.period_start, prior)
  const left = roundOre(plan.basis - before)
  if (left <= 0) return 0
  const amount = Math.round(planned(plan, period.period_start, period.period_end))
  return roundOre(Math.min(amount, left))
}

/** The tax value at the end of a day: the basis less what was deducted through it. */
export function taxValueAt(plan: TaxPlan, day: string, prior?: DeductedBeforePlan): number {
  return roundOre(Math.max(0, plan.basis - taxDeductedBefore(plan, addDaysIso(day, 1), prior)))
}

/** One asset's part of INK2S 4.9. */
export interface BuildingTaxLine {
  assetId: string
  name: string
  /**
   * The year's book depreciation and net write-down (added back); for a
   * förbättringsutgift på annans fastighet disposed of in the year, with
   * the book residual the disposal wrote off.
   */
  book: number
  /**
   * The year's tax depreciation (deducted); null without a tax plan. For a
   * förbättringsutgift på annans fastighet disposed of in the year, with
   * what was left of its tax basis (IL 19 kap. 28 §).
   */
  tax: number | null
}

export interface BuildingTaxAdjustment {
  /** Net 4.9: positive files on 7666 (+), negative on 7765 (-). */
  net: number
  lines: BuildingTaxLine[]
  warnings: string[]
}

/**
 * INK2S 4.9 for the year from each asset's book charge and tax plan. An
 * asset without a tax plan (and not mark) makes no adjustment and a warning:
 * its book depreciation stands as the deduction, as before this existed.
 * `residual` is the book residual a disposal in the year wrote off (its
 * carrying amount as it left the books), read only for a förbättringsutgift
 * på annans fastighet. `bookBeforePlan` is the book charge before a plan
 * stated late reached the asset (DeductedBeforePlan); without it the plan
 * is taken to have run from its start.
 */
export function buildingTaxAdjustment(
  inputs: ReadonlyArray<{ asset: Asset; book: number; residual?: number; bookBeforePlan?: number }>,
  period: Period,
): BuildingTaxAdjustment {
  const lines: BuildingTaxLine[] = []
  const warnings: string[] = []
  let net = 0
  for (const { asset, book, residual, bookBeforePlan } of inputs) {
    if (!isTaxRealProperty(asset)) continue
    if (asset.disposed_at && asset.disposed_at < period.period_start) continue
    const plan = taxPlanForYear(asset, period.period_start)
    if (asset.category === 'land') {
      // Mark is never written off for tax: a book write-down is added back.
      if (Math.abs(book) >= 0.005) {
        lines.push({ assetId: asset.id, name: asset.name, book, tax: 0 })
        net = roundOre(net + book)
      }
      continue
    }
    if (!plan) {
      if (Math.abs(book) >= 0.005) {
        warnings.push(
          `${asset.name}: ange skattemässig avskrivning (procent per år, ${taxPlanParagraph(asset.category)}) i anläggningsregistret. Utan den görs ingen justering i INK2S 4.9 och den bokförda avskrivningen står som avdrag.`,
        )
      }
      lines.push({ assetId: asset.id, name: asset.name, book, tax: null })
      continue
    }
    const prior = deductedBeforePlanOf(asset, bookBeforePlan)
    const tax = taxDepreciationForYear(plan, period, prior)
    const disposed = Boolean(asset.disposed_at && asset.disposed_at <= period.period_end)
    if (disposed && asset.category === 'leasehold_improvement') {
      // IL 19 kap. 28 § andra stycket: the year the nyttjanderätt ends, what
      // has not been deducted of the cost is. The book residual written off
      // (7972 or netted in the gain) is added back, as the book charge is.
      const remaining = roundOre(Math.max(0, plan.basis - taxDeductedBefore(plan, period.period_start, prior) - tax))
      const writtenOff = roundOre(residual ?? 0)
      lines.push({ assetId: asset.id, name: asset.name, book: roundOre(book + writtenOff), tax: roundOre(tax + remaining) })
      net = roundOre(net + book + writtenOff - tax - remaining)
      warnings.push(
        `${asset.name} har avyttrats under året: det som inte har dragits av skattemässigt dras av och det bokförda restvärdet återförs i INK2S 4.9, eftersom nyttjanderätten upphör (IL 19 kap. 28 § andra stycket). Löper nyttjanderätten vidare får restvärdet bara dras av upp till en ersättning från fastighetsägaren (28 § första stycket): justera då INK2S 4.9.`,
      )
      continue
    }
    lines.push({ assetId: asset.id, name: asset.name, book, tax })
    net = roundOre(net + book - tax)
    if (disposed) {
      warnings.push(
        `${asset.name} har avyttrats under året: fyll i den skattemässiga vinsten eller förlusten (INK2S 4.10, fastighetsförsäljning) separat.`,
      )
    }
  }
  return { net, lines, warnings }
}
