import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveCompanyEntityType, supportsCorporateTaxDispositions, usesInk2 } from '@/lib/company/entity-type'
import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { bokslutAvsattningVoucher, bokslutTaxVoucher } from './tax-provision/bokslut-tax-voucher'
import { calculateBolagsskatt, getBookedBolagsskatt } from './tax-provision/bolagsskatt-calculator'
import { readYearResult, type YearResult } from './tax-provision/result-before-tax'
import { loadBuildingTaxAdjustment, loadTaxAdjustmentSnapshot } from './tax-provision/tax-adjustment-service'
import { typedAndBookedWarnings } from '@/lib/reports/tax-adjustments'
import type { TaxAdjustmentSnapshot } from './types'
import { assessSarskildLoneskatt } from './tax-provision/sarskild-loneskatt-calculator'
import {
  listExistingPeriodiseringsfonder,
  proposeAvsattning,
  proposeAteforing,
  resolveSchablonintaktRate,
  type ExistingFond,
} from './reserves/periodiseringsfond-service'
import { exceededAvsattningCap, PFOND_AB_RATE_PCT, yearsAvsattning } from '@/lib/reports/ink2/avsattning-cap'
import { calculateOveravskrivningar } from './reserves/overavskrivningar-calculator'
import {
  buildDeferredTaxProposal,
  closingDeficitOf,
  DeferredTaxClosingRateMissingError,
  deferredTaxClosingRateWarning,
  deferredTaxWithoutTaxPlanWarning,
} from './tax-provision/deferred-tax-service'
import { buildDevelopmentFundProposal } from './development-fund'
import { pendingBalansdagRevaluation, type MissingClosingRate } from '@/lib/bookkeeping/currency-revaluation'
import { frameworkForYear } from '@/lib/bokslut/framework-for-year'
import { laterTaxPlanWarning } from '@/lib/bokslut/assets/building-tax'
import { explainZeroedTax } from './zeroed-tax'
import type {
  BolagsskattBasis,
  CompletedDisposition,
  DispositionChoices,
  DispositionsProposal,
  ProposedDisposition,
} from './types'
import { formatCurrency } from '@/lib/utils'
import { roundOre, sumOre, truncateToWholeKronor } from '@/lib/money'
import type { EntityType } from '@/types'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { loadShareSalesForTax, shareSaleContextFrom, type Ink2ShareSales } from '@/lib/reports/ink2/share-sales'
import { priorYearDeficit, priorYearDeficitWarning } from '@/lib/reports/ink2/prior-year-deficit'
import { schablonintaktForTaxYear } from '@/lib/reports/ink2/schablonintakt'
import { gavaCanFollowYearEnd, hasGavaField, loadGavaUnderlag } from '@/lib/reports/ink2/gava-underlag'
import { BOLAGSSKATT_RATE, bolagsskattAfterGava, bolagsskattOn, gavaSkattereduktion, isBolagsskattOn } from '@/lib/reports/ink2/corporate-tax'
import {
  computePeriodiseringsfondUppraekning,
  hasFondReversal,
  leftOfFond,
  movedBetweenFonder,
  returnedUnderNew,
  loadTaxYearSpans,
  NO_UPPRAEKNING,
  type FondYear,
  type PeriodiseringsfondUppraekning,
  type TaxYearSpan,
} from '@/lib/reports/ink2/periodiseringsfond-uppraekning'
import { loadFondMoves, type FondMove } from '@/lib/reports/ink2/periodiseringsfond-moves'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

/**
 * What every disposition's amount is computed from, read from the ledger.
 * The GET preview reads it once; the POST re-reads it before each item,
 * because each item it books moves the next one's base. No item moves the
 * share sales: the POST reads those once (loadDispositionShareSales).
 */
export interface DispositionState {
  fiscalPeriodId: string
  fiscalYear: number
  /** The year's result as the declaration reads it, posted dispositions in it. */
  result: YearResult
  taxAdjustments: TaxAdjustmentSnapshot
  /** Bolagsskatt already on the year's tax accounts, isYearTaxAccount (this flow's and any manual posting). */
  bookedTax: number
  existingFonder: ExistingFond[]
  /** INK2S 4.9: book depreciation on fast egendom against its tax plan. */
  buildingTaxAdjustment: number
  /**
   * INK2S 4.7 and 4.8 a/c: how the year's share sales move the taxable
   * result, as the declaration files them (lib/reports/ink2/share-sales).
   * Absent for a form that does not file INK2.
   */
  shareSaleTaxEffect?: number
  /** The share sales and their answers, for the step to ask the questions. */
  shareSales?: Ink2ShareSales
  /** Sales whose answer is missing: their booked result is taxed as it stands until answered. */
  shareSalesUnanswered?: number
  shareSaleWarnings?: string[]
  /** INK2 1.16: the underlag for skattereduktion för gåva entered for the year. Its reduction comes off the tax (taxGavaUnderlag). */
  gavaUnderlag?: number
  /** First day of the fiscal year: the 4.6d uppräkning rule reads it. */
  periodStart: string
  /** Last day of the fiscal year: with periodStart, the length the 4.6a schablonintäkt is adjusted for. */
  periodEnd: string
  /** The company's räkenskapsår, read only when fonder were held at the year's start (4.6d). */
  taxYears: TaxYearSpan[]
  /** The year's moves between fond accounts, read under the same condition (4.6d). */
  fondMoves: FondMove[]
}

/** What the year's share sales do to the taxable result; null for a form that does not file INK2. */
export type DispositionShareSales = Awaited<ReturnType<typeof loadShareSalesForTax>> | null

/** The share sales alone, for a booking that reads them before its first item posts. */
export async function loadDispositionShareSales(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_start: string; opening_balance_entry_id: string | null },
  form: EntityType,
): Promise<DispositionShareSales> {
  if (!usesInk2(form)) return null
  const [result, taxAdjustments] = await Promise.all([
    readYearResult(supabase, companyId, period.id),
    loadTaxAdjustmentSnapshot(supabase, companyId, period.id, form),
  ])
  return loadShareSalesForTax(supabase, companyId, period, result.rows ?? [], shareSaleContextFrom(taxAdjustments))
}

export async function loadDispositionState(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_start: string; period_end: string; opening_balance_entry_id: string | null },
  form: EntityType,
  /** The share sales when the caller has read them; read here when left out. */
  shareSales?: DispositionShareSales,
): Promise<DispositionState> {
  const [result, taxAdjustments, bookedTax, existingFonder, buildingTax, gavaUnderlag] = await Promise.all([
    readYearResult(supabase, companyId, period.id),
    loadTaxAdjustmentSnapshot(supabase, companyId, period.id, form),
    getBookedBolagsskatt(supabase, companyId, period.id),
    listExistingPeriodiseringsfonder(supabase, companyId, period),
    loadBuildingTaxAdjustment(supabase, companyId, period),
    usesInk2(form) ? loadGavaUnderlag(supabase, companyId, period) : 0,
  ])
  const heldFonder = existingFonder.some((fond) => fond.opening_balance > 0)
  // INK2S 4.7 and 4.8 a/c from the trial balance readYearResult read: journal
  // lines are read only when a share-sale account moved.
  const shares = shareSales !== undefined
    ? shareSales
    : usesInk2(form)
      ? await loadShareSalesForTax(supabase, companyId, period, result.rows ?? [], shareSaleContextFrom(taxAdjustments))
      : null
  return {
    fiscalPeriodId: period.id,
    fiscalYear: parseInt(period.period_end.slice(0, 4), 10),
    result,
    taxAdjustments,
    bookedTax,
    existingFonder,
    buildingTaxAdjustment: Math.trunc(buildingTax.net),
    ...(shares
      ? {
          shareSaleTaxEffect: shares.taxEffect,
          shareSales: shares.shareSales,
          shareSalesUnanswered: shares.unanswered,
          shareSaleWarnings: shares.warnings,
        }
      : {}),
    gavaUnderlag,
    periodStart: period.period_start,
    periodEnd: period.period_end,
    taxYears: heldFonder ? await loadTaxYearSpans(supabase, companyId) : [],
    fondMoves: heldFonder
      ? await loadFondMoves(supabase, companyId, period.id, parseInt(period.period_end.slice(0, 4), 10), result.rows ?? [])
      : [],
  }
}

/** The fonder as booked plus the återföringar proposed and not posted yet. */
function fondYearOf(state: DispositionState, pendingReturns: ReadonlyMap<string, number> = new Map()): FondYear {
  return {
    funds: state.existingFonder.map((fond) => ({
      accountNumber: fond.account_number,
      opening: fond.opening_balance,
      closing: fond.balance - (pendingReturns.get(fond.account_number) ?? 0),
    })),
    resultRows: state.result.rows ?? [],
    fiscalYear: state.fiscalYear,
    pendingReturns: sumOre([...pendingReturns.values()]),
  }
}

/**
 * INK2S 4.6d on the fonder as booked plus the återföringar proposed and not
 * posted yet, the same rule the declaration files (lib/reports/ink2/
 * periodiseringsfond-uppraekning). In the tax and in the 25 % cap base, like
 * the schablonintäkt.
 */
export function fondUppraekning(
  state: DispositionState,
  pendingReturns?: ReadonlyMap<string, number>,
): PeriodiseringsfondUppraekning {
  const fondYear = fondYearOf(state, pendingReturns)
  if (!hasFondReversal(fondYear)) return NO_UPPRAEKNING
  return computePeriodiseringsfondUppraekning({
    funds: fondYear.funds,
    periodStart: state.periodStart,
    fiscalYears: state.taxYears,
    moved: movedBetweenFonder(fondYear),
    underNew: returnedUnderNew(fondYear),
    moves: state.fondMoves,
  })
}

/**
 * INK2S 4.6a on the fonder held at the start of the year, computed as the
 * declaration computes it (schablonintaktForTaxYear in lib/reports/ink2/
 * schablonintakt): the closing year's rate times the fonder, adjusted for a
 * räkenskapsår that is not twelve months (IL 30 kap. 6 a § andra stycket).
 * A year whose length or start the rule does not settle gets none here
 * either, with a warning; a rate missing from the table still stops the
 * step. In the tax and in the 25 % cap base, like the uppräkning.
 */
export function fondSchablonintakt(
  state: DispositionState,
  rateOverride?: number,
): { amount: number; warnings: string[] } {
  // Without fonder at the start of the year the SLR table is never read; with
  // them a rate missing from it still fails closed (resolveSchablonintaktRate).
  const rate = resolveSchablonintaktRate(state.fiscalYear, state.existingFonder, rateOverride)
  const base = sumOre(state.existingFonder.map((fond) => Math.max(0, fond.opening_balance)))
  if (rate === 0 || base === 0) return { amount: 0, warnings: [] }
  const year = schablonintaktForTaxYear(base, state.periodStart, state.periodEnd, () => rate)
  if (!year.settled) {
    return {
      amount: 0,
      warnings: [
        year.reason === 'not_whole_months'
          ? 'Schablonintäkten på periodiseringsfonder räknas bara ut när räkenskapsåret börjar den första dagen i en månad, slutar den sista dagen i en månad och är högst 18 månader. Bolagsskatten här är beräknad utan den.'
          : 'Schablonintäkten på periodiseringsfonder räknas inte ut för räkenskapsår som började före 2019. Bolagsskatten här är beräknad utan den.',
      ],
    }
  }
  return {
    amount: year.amount,
    warnings: year.months === 12 || year.amount === 0
      ? []
      : [`Schablonintäkten på periodiseringsfonder är justerad för ett räkenskapsår på ${year.months} månader (${year.months}/12 av helårsbeloppet). Kontrollera beloppet.`],
  }
}

/** The återföringar, and the schablonintäkt on the fonder's opening balance. */
export function ateforingDispositions(
  state: DispositionState,
  options: { returns?: Record<string, number>; schablonintaktRate?: number } = {},
) {
  const schablonintakt = fondSchablonintakt(state, options.schablonintaktRate)
  const ateforing = proposeAteforing(state.existingFonder, { returns: options.returns })
  const pendingReturns = new Map<string, number>()
  for (const proposal of ateforing.proposals) {
    const fondLine = proposal.lines.find((line) => line.debit_amount > 0)
    if (!fondLine) continue
    pendingReturns.set(fondLine.account_number, proposal.amount)
    // A fond at its sexårsgräns goes back with all that its account holds.
    const own = proposal.required
      ? truncateToWholeKronor(sumOre([proposal.amount, -leftOfFond(fondLine.account_number, fondYearOf(state))]))
      : 0
    if (own > 0) {
      proposal.warnings.push(
        `Av beloppet kan ${own} kr vara årets avsättning, bokförd på samma konto. Boka i så fall om den till ett eget konto för årets fond först, annars återförs den också.`,
      )
    }
  }
  return {
    ...ateforing,
    schablonintaktAmount: schablonintakt.amount,
    schablonintaktWarnings: schablonintakt.warnings,
    uppraekning: fondUppraekning(state, pendingReturns),
  }
}

/** This year's avsättning already booked (it consumes the 25 % cap). */
export function alreadyProvisionedAvsattning(state: DispositionState): number {
  return yearsAvsattning(state.result.rows ?? [], state.fiscalYear).booked
}

/** What the överskott the 25 % cap is taken on holds besides the ledger. */
interface AvsattningCapBase {
  /** The result effect of what is proposed before the avsättning and not posted yet. */
  pendingResultEffect: number
  schablonintaktAmount: number
  /** INK2S 4.6d, from ateforingDispositions: part of the överskott the cap is 25 % of. */
  uppraekningAmount?: number
}

/**
 * Skattemässigt resultat före avsättning: resultat före skatt, with every
 * posted disposition in it (a posted avsättning added back), plus
 * `pendingResultEffect` (återföring, överavskrivningar, SLP), plus
 * schablonintäkt and the tax adjustments.
 */
function resultBeforeAvsattning(state: DispositionState, options: AvsattningCapBase): number {
  const { taxAdjustments } = state
  return state.result.beforeTax + alreadyProvisionedAvsattning(state) + options.pendingResultEffect
    + options.schablonintaktAmount
    + (options.uppraekningAmount ?? 0)
    + taxAdjustments.nonDeductibleExpenses - taxAdjustments.nonTaxableIncome
    + state.buildingTaxAdjustment
    + (state.shareSaleTaxEffect ?? 0)
    - (taxAdjustments.deficitCarryforward ?? 0)
}

/**
 * The avsättning to periodiseringsfond, or null when this year's avsättning
 * is already booked (a completed decision, never topped up on reload).
 */
export function avsattningDisposition(
  state: DispositionState,
  options: AvsattningCapBase & { desiredAmount?: number },
): ProposedDisposition | null {
  const alreadyProvisioned = alreadyProvisionedAvsattning(state)
  if (alreadyProvisioned > 0) return null
  return proposeAvsattning({
    skattemassigtResultatBeforeAvsattning: resultBeforeAvsattning(state, options),
    desiredAmount: options.desiredAmount,
    fiscalYear: state.fiscalYear,
    alreadyProvisioned,
  })
}

export interface AvsattningAboveCap {
  booked: number
  max: number
  /**
   * The manual "Ytterligare ej avdragsgilla kostnader" (4.3c) in the
   * överskott. They can be the very part of the avsättning that is not
   * deducted: nothing says which, so the text asks.
   */
  addedBack: number
}

/**
 * This year's booked avsättning when more of it is deducted than the year's
 * överskott allows (exceededAvsattningCap), null when it is within the cap.
 */
export function avsattningAboveCap(state: DispositionState, options: AvsattningCapBase): AvsattningAboveCap | null {
  const booked = yearsAvsattning(state.result.rows ?? [], state.fiscalYear).deducted
  const max = exceededAvsattningCap(booked, resultBeforeAvsattning(state, options))
  if (max === null) return null
  const typed = state.taxAdjustments.items.find((item) => item.sourceKey === 'manual:non_deductible_expenses')
  return { booked, max, addedBack: typed?.amount ?? 0 }
}

/** The underlag for gåvor the year's tax is lowered on: none when a gåva in it can have been paid after the balansdag. */
function taxGavaUnderlag(state: Pick<DispositionState, 'gavaUnderlag' | 'periodEnd'>): number {
  return gavaCanFollowYearEnd(state.periodEnd) ? 0 : state.gavaUnderlag ?? 0
}

/**
 * Bolagsskatt on the result AFTER every disposition: the posted ones are in
 * state.result, `pendingResultEffect` carries those proposed but not yet
 * posted (+ återföring, + överavskrivningar effect, − avsättning, − SLP).
 */
export function bolagsskattDisposition(
  state: DispositionState,
  options: {
    pendingResultEffect: number
    schablonintaktAmount: number
    /** INK2S 4.6d, from ateforingDispositions. */
    uppraekningAmount?: number
  },
): ProposedDisposition {
  return calculateBolagsskatt({
    resultBeforeTax: state.result.beforeTax + options.pendingResultEffect,
    manualAdjustments: {
      nonDeductibleExpenses: state.taxAdjustments.nonDeductibleExpenses,
      nonTaxableIncome: state.taxAdjustments.nonTaxableIncome,
      deficitCarryforward: state.taxAdjustments.deficitCarryforward ?? 0,
      schablonintaktPeriodiseringsfond: options.schablonintaktAmount,
      uppraekningPeriodiseringsfond: options.uppraekningAmount ?? 0,
      // INK2S 4.9, the same figure the declaration files.
      other: state.buildingTaxAdjustment,
      // INK2S 4.7 and 4.8 a/c, the same figure the declaration files.
      shareSales: state.shareSaleTaxEffect ?? 0,
    },
    gavaUnderlag: taxGavaUnderlag(state),
  })
}

/**
 * Bolagsskatt on the ledger as it stands, no proposal pending: the real-state
 * tax behind the year-end preview's "no tax booked" line (accounted#180). A
 * profit year whose tax computes to 0 kr here (underskottsavdrag, ej
 * skattepliktiga intäkter) has nothing to book.
 */
export async function bolagsskattOnLedger(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<number> {
  const { state } = await dispositionStateOnLedger(supabase, companyId, fiscalPeriodId)
  return bolagsskattDisposition(state, { pendingResultEffect: 0, ...reserveTaxEffects(state) }).amount
}

/**
 * Whether the tax on the books is the tax this bolagsskatt proposal computes
 * (isBolagsskattOn: the öre dropped, or the nearest krona the bokslut booked
 * before). The card's verdict and the POST's refusal both read it.
 *
 * Where a gåva in 1.16 can have been paid after the balansdag
 * (gavaCanFollowYearEnd) the proposal is without the reduction, and a tax
 * lowered by hand for the gåvor paid by then is right too: anything down to
 * the tax less the whole reduction.
 *
 * A closed year keeps the tax before the reduction: 1.16 is often filled in
 * after the close, and the slutskattebesked settles the difference, as the
 * INK2 warning reads it.
 */
export function bookedTaxIsProposed(
  state: Pick<DispositionState, 'bookedTax' | 'gavaUnderlag' | 'periodEnd'>,
  proposal: ProposedDisposition,
  yearIsClosed = false,
): boolean {
  const { bookedTax } = state
  const taxableResult = proposal.computation?.taxableResult
  if (typeof taxableResult !== 'number') return bookedTax === proposal.amount
  if (isBolagsskattOn(bookedTax, taxableResult, taxGavaUnderlag(state))) return true
  if (yearIsClosed && isBolagsskattOn(bookedTax, taxableResult)) return true
  return gavaCanFollowYearEnd(state.periodEnd)
    && bookedTax < bolagsskattOn(taxableResult)
    && bookedTax >= bolagsskattAfterGava(taxableResult, state.gavaUnderlag ?? 0) - 1
}

/**
 * Said before the tax is booked: 1.16 holds a reduction the proposed tax does
 * not count, because a gåva in it can have been paid after the balansdag.
 */
function gavaAfterYearEndWarning(state: DispositionState, tax: number): string | null {
  const underlag = state.gavaUnderlag ?? 0
  const reduction = gavaSkattereduktion(underlag, tax)
  if (state.bookedTax > 0 || !gavaCanFollowYearEnd(state.periodEnd) || reduction === 0) return null
  return `Underlaget för skattereduktion för gåva i punkt 1.16 (${kr(underlag)}) gäller gåvor under hela kalenderåret ${state.periodEnd.slice(0, 4)}, också efter balansdagen. Bolagsskatten här är därför räknad utan skattereduktionen. `
    + `Är gåvor betalda senast ${state.periodEnd} sänker de årets skatt med 20,6 % av gåvan: bokför då den lägre skatten med ett eget verifikat, så godtas den här.`
    + (reduction === tax ? ' Blir skatten 0 kr hoppar du över förslaget i stället.' : '')
}

/**
 * Said on a tax taken as booked below the tax without the reduction, where a
 * gåva in 1.16 can have been paid after the balansdag: the step cannot tell
 * which were, so it says the gåvor the booked tax rests on.
 */
function gavaBookedTaxWarning(state: DispositionState, proposal: ProposedDisposition): string | null {
  const taxableResult = proposal.computation?.taxableResult
  if (typeof taxableResult !== 'number' || !gavaCanFollowYearEnd(state.periodEnd)) return null
  if (isBolagsskattOn(state.bookedTax, taxableResult)) return null
  const lowered = bolagsskattOn(taxableResult) - state.bookedTax
  return `Den bokförda skatten är ${kr(lowered)} lägre än skatten utan skattereduktion för gåva. `
    + `Det motsvarar gåvor på ungefär ${kr(lowered / BOLAGSSKATT_RATE)} betalda senast ${state.periodEnd}. Kontrollera att det stämmer.`
}

/**
 * The year's closing underskott as the year-end close leaves it, with no
 * proposal pending (closingDeficitAfterClose): the loss carried forward the
 * deferred tax step posts with (the dispositions route) and the one the K3
 * årsredovisning holds the balance sheet against, before the close and
 * after it. Read without the year's own bokslutsverifikation
 * (readYearResult).
 */
export async function closingDeficitOnLedger(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<number> {
  const { period, state } = await dispositionStateOnLedger(supabase, companyId, fiscalPeriodId)
  return closingDeficitAfterClose(supabase, companyId, period, state, {
    pendingResultEffect: 0,
    ...reserveTaxEffects(state),
  })
}

/**
 * The year's closing underskott as the year-end close leaves it
 * (closingDeficitOf): the bolagsskatt computation with `pendingResultEffect`
 * (dispositions proposed and not posted yet) and the balansdag revaluation
 * the close posts on the year's result after this step, while it is pending
 * (pendingBalansdagRevaluation: the preview the close posts from, and the
 * result effect of the stornoes it posts before it for the halves of month
 * end pairs left standing alone). The
 * revaluation is part of the taxable result the declaration reads, so the
 * underskott the deferred tax step proposes and posts is the one the K3
 * årsredovisning reads once the year is closed. After the close the ledger
 * holds the revaluation, and a reopen's storno makes it pending again: the
 * same figure throughout. A currency without a closing rate is left out of
 * the preview, so the deferred tax is not posted until it has one
 * (closingRatesMissingForDeferredTax).
 */
export async function closingDeficitAfterClose(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string },
  state: DispositionState,
  options: { pendingResultEffect: number; schablonintaktAmount: number; uppraekningAmount?: number },
): Promise<number> {
  const revaluation = await pendingBalansdagRevaluation(supabase, companyId, period)
  return closingDeficitOf(
    bolagsskattDisposition(state, {
      ...options,
      pendingResultEffect:
        options.pendingResultEffect + (revaluation?.netEffect ?? 0) + (revaluation?.monthEndRepairResultEffect ?? 0),
    }),
  )
}

/**
 * The closing rates a K3 year's deferred tax waits for: those missing from
 * the pending balansdag revaluation closingDeficitAfterClose reads. The close
 * refuses to run without them (executeCurrencyRevaluation): monetary items in
 * foreign currency are valued at the balansdag rate (K3 30.3) and the
 * difference is the year's result (K3 30.6), so the revaluation it posts
 * once the rates are published moves the underskott, and a deferred tax
 * posted before it would not match the computation the K3 årsredovisning
 * holds it against after the close. None once the revaluation is posted, and
 * none in a K2 year, which has no deferred tax (the step answers that itself,
 * DeferredTaxNotApplicableError). The proposal warns of them and the posting
 * refuses (requireClosingRatesForDeferredTax).
 */
export async function closingRatesMissingForDeferredTax(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string },
): Promise<readonly MissingClosingRate[]> {
  const revaluation = await pendingBalansdagRevaluation(supabase, companyId, period)
  if (!revaluation || revaluation.missingClosingRates.length === 0) return []
  if ((await frameworkForYear(supabase, companyId, period.id)) !== 'k3') return []
  return revaluation.missingClosingRates
}

/**
 * Refuse a K3 year's deferred tax while the close lacks a closing rate
 * (closingRatesMissingForDeferredTax). The dispositions route asks before
 * anything in its batch posts.
 */
export async function requireClosingRatesForDeferredTax(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string },
): Promise<void> {
  const missing = await closingRatesMissingForDeferredTax(supabase, companyId, period)
  if (missing.length > 0) throw new DeferredTaxClosingRateMissingError(missing)
}

/** The schablonintäkt and the 4.6d uppräkning of the fonder as booked, nothing proposed. */
function reserveTaxEffects(state: DispositionState): { schablonintaktAmount: number; uppraekningAmount: number } {
  return {
    schablonintaktAmount: ateforingDispositions(state).schablonintaktAmount,
    uppraekningAmount: fondUppraekning(state).amount,
  }
}

async function dispositionStateOnLedger(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<{ period: { id: string; period_start: string; period_end: string; opening_balance_entry_id: string | null }; state: DispositionState }> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end, opening_balance_entry_id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)
  const form = await resolveCompanyEntityType(supabase, companyId)
  return { period, state: await loadDispositionState(supabase, companyId, period, form) }
}

/**
 * What is booked and has to be corrected before the close: a bolagsskatt that
 * is not the tax this step computes on the ledger and the proposals, and an
 * avsättning to periodiseringsfond above the cap. The same
 * `needs_correction` verdict and words as the Dispositioner card, for a
 * caller that closes the year without the wizard (the MCP year-end
 * readiness). Empty when all matches, nothing is booked, or the form books no
 * corporate tax.
 */
export async function bookedDispositionCorrections(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<string[]> {
  const proposal = await buildDispositionsProposal(supabase, companyId, fiscalPeriodId)
  return (proposal.completedDispositions ?? [])
    .filter((disposition) => disposition.status === 'needs_correction')
    .flatMap((disposition) => disposition.warnings)
}

/**
 * Shared core of the GET /bokslutsdispositioner endpoint, lifted out so the
 * MCP tool can call the same builder without duplicating the proposal logic.
 * The API route and the MCP tool both hand its output to the caller, who
 * picks which proposals to commit via the POST endpoint.
 *
 * `choices` moves only what rests on them: the bolagsskatt, its basis and the
 * verdict on a booked tax. The proposals themselves stay as proposed, so the
 * cards and their defaults do not move while the user edits them.
 */
export async function buildDispositionsProposal(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  choices: DispositionChoices = {},
): Promise<DispositionsProposal> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed, opening_balance_entry_id, previous_period_id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  // read-error-ignored: the settings row is only a hint; unread, resolveCompanyEntityType reads companies and throws on its own failure
  const { data: settings } = await supabase
    .from('company_settings')
    .select('entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  const form = await resolveCompanyEntityType(supabase, companyId, settings?.entity_type)
  const entityType: DispositionsProposal['entityType'] = form

  if (!supportsCorporateTaxDispositions(form)) {
    // A form without corporate tax dispositions (enskild firma, ideell
    // förening) produces no bookable bokslutsdispositioner: bolagsskatt,
    // periodiseringsfond and SLP are mechanisms of the forms whose profile
    // says so. EF tax mechanisms (egenavgifter, räntefördelning,
    // periodiseringsfond-EF, expansionsfond) are declaration-only and
    // surface through the EfDeclarationSection in the wizard: they never
    // produce journal entries, so they have no place in this list.
    const incomeStatement = await generateIncomeStatement(supabase, companyId, fiscalPeriodId)
    return {
      entityType,
      fiscalPeriod: period,
      netResultBefore: incomeStatement.net_result,
      proposals: [],
    }
  }

  const proposals: ProposedDisposition[] = []
  const completedDispositions: CompletedDisposition[] = []
  const warnings: string[] = []

  // Dispositions already POSTED in this period (a partially completed
  // bokslut run) are in the year's result, and the effect of the ones proposed
  // here but not posted yet goes in as pendingResultEffect, so a re-visit
  // previews the same amounts the POST books (it calls the same functions
  // after posting each item).
  const state = await loadDispositionState(supabase, companyId, period, form)
  const { taxAdjustments, bookedTax } = state
  const dividendQuestion = dividendConfirmationWarning(taxAdjustments)
  if (dividendQuestion) warnings.push(dividendQuestion)
  warnings.push(...typedAndBookedWarnings(taxAdjustments.items, period.is_closed))
  if (state.shareSalesUnanswered) {
    warnings.push(
      'Bokföringen visar försäljningar av aktier eller andelar där det inte är angivet vad som såldes (punkt 4.7). Bolagsskatten räknar med det bokförda resultatet för dem tills varje försäljning är besvarad under Försäljning av aktier och andelar: Skatteverket tar inte upp en vinst på näringsbetingade aktier, och en förlust på kapitalplaceringsaktier dras bara av mot vinster på delägarrätter (SKV 294).',
    )
  }
  warnings.push(...(state.shareSaleWarnings ?? []))
  // The tax this step books rests on 4.14 a too: the same reminder as the
  // declaration's when it is empty, the register has no row for the year,
  // and last year ended in an underskott.
  if (!(taxAdjustments.deficitCarryforward > 0) && !taxAdjustments.lossRegister?.row && usesInk2(form)) {
    const hint = await priorYearDeficit(supabase, companyId, period, (id) =>
      generateINK2Declaration(supabase, companyId, id, { priorYearCheck: false }),
    )
    if (hint) warnings.push(priorYearDeficitWarning(hint))
  }

  // Rate resolves lazily: a company without opening fonder never touches
  // the SLR table, so an unmapped year cannot break its bokslut.
  const ateforing = ateforingDispositions(state)
  proposals.push(...ateforing.proposals)
  const undatedFondAccounts = state.existingFonder
    .filter((fond) => fond.cohort_year === null && fond.balance > 0)
    .map((fond) => fond.account_number)
  if (undatedFondAccounts.length > 0) {
    // The account names no avsättningsår, so the six-year limit (IL 30 kap
    // 7 §) cannot be checked here: say so instead of staying silent.
    warnings.push(
      `Periodiseringsfond på konto ${undatedFondAccounts.join(', ')} saknar avsättningsår i kontoplanen. Schablonintäkten är medräknad, men kontrollera själv om fonden har nått sexårsgränsen och ska återföras.`,
    )
  }
  const ateforingTotal = ateforing.proposals.reduce((sum, p) => sum + p.amount, 0)
  warnings.push(...ateforing.schablonintaktWarnings)
  warnings.push(...ateforing.uppraekning.warnings)

  const overavskrivningar = await calculateOveravskrivningar({
    supabase,
    companyId,
    fiscalPeriod: period,
    entityType,
  })
  if (overavskrivningar.warning) warnings.push(overavskrivningar.warning)
  if (overavskrivningar.proposal) proposals.push(overavskrivningar.proposal)
  if (
    !overavskrivningar.proposal
    && overavskrivningar.status === 'ready'
    && Math.abs(overavskrivningar.currentPeriodChange) >= 0.01
  ) {
    completedDispositions.push({
      kind: 'overavskrivningar',
      label: 'Förändring av överavskrivningar',
      amount: Math.abs(overavskrivningar.currentPeriodChange),
      status: 'booked',
      warnings: [],
    })
  }
  const overavskrivningarResultEffect = -(
    overavskrivningar.proposal?.signedAmount ?? 0
  )

  // SLP already booked during the year is the calculator's: it proposes the
  // remainder only, and when nothing is left it says what it counted.
  const slpAssessment = await assessSarskildLoneskatt(supabase, companyId, fiscalPeriodId)
  const slp = slpAssessment.proposal

  // What the POST books for the proposals above with the user's choices:
  // a skipped one nothing, a typed amount within what the POST accepts, and
  // the avsättning capped on the result the chosen ones leave.
  const skipped = new Set(choices.skip ?? [])
  const chosenOveravskrivningarEffect = skipped.has('overavskrivningar')
    ? 0
    : -chosenOveravskrivning(overavskrivningar.proposal, choices.overavskrivningarAmount)
  const chosenSlp = skipped.has('sarskild_loneskatt') ? null : slp
  const chosenCapBase = {
    pendingResultEffect: ateforingTotal + chosenOveravskrivningarEffect - (chosenSlp?.amount ?? 0),
    schablonintaktAmount: ateforing.schablonintaktAmount,
    uppraekningAmount: ateforing.uppraekning.amount,
  }

  // An avsättning already booked in this bokslut eats into the 25 % cap;
  // without this, revisiting the page after committing re-proposes the full
  // avsättning and lets the user book it twice.
  const alreadyProvisioned = alreadyProvisionedAvsattning(state)
  const avsattning = avsattningDisposition(state, {
    ...chosenCapBase,
    pendingResultEffect: ateforingTotal + overavskrivningarResultEffect - (slp?.amount ?? 0),
  })
  if (avsattning) proposals.push(avsattning)
  if (alreadyProvisioned > 0) {
    // The result can have fallen since it was booked, and one booked by hand
    // was never held to the cap: the tax waits until it is corrected.
    const aboveCap = avsattningAboveCap(state, chosenCapBase)
    const proposed = {
      pending: pendingTaxBaseDispositions({
        ateforing: ateforing.proposals,
        overavskrivningar: overavskrivningar.proposal,
        overavskrivningarResultEffect: chosenOveravskrivningarEffect,
        slp: chosenSlp,
        avsattning: null,
      }),
      // Överavskrivningar are the company's choice. Särskild löneskatt is owed, and a returned fond raises the cap.
      fitsWithoutOveravskrivning: avsattningAboveCap(state, {
        ...chosenCapBase,
        pendingResultEffect: chosenCapBase.pendingResultEffect - chosenOveravskrivningarEffect,
      }) === null,
    }
    const reversibleVoucher = aboveCap
      ? await bokslutAvsattningVoucher(supabase, companyId, period.id, alreadyProvisioned)
      : null
    completedDispositions.push({
      kind: 'periodiseringsfond_avsattning',
      label: 'Avsättning till periodiseringsfond',
      amount: alreadyProvisioned,
      status: aboveCap ? 'needs_correction' : 'booked',
      warnings: aboveCap ? [avsattningAboveCapWarning(aboveCap, proposed)] : [],
      ...(reversibleVoucher ? { reversibleVoucher } : {}),
    })
  }

  if (slp) proposals.push(slp)
  if (slpAssessment.completed) completedDispositions.push(slpAssessment.completed)

  const chosenAvsattning = !avsattning || skipped.has('periodiseringsfond_avsattning')
    ? null
    : avsattningDisposition(state, {
      ...chosenCapBase,
      desiredAmount: choices.avsattningAmount ?? avsattning.amount,
    })

  // Bolagsskatt must be computed on the result AFTER the dispositions above.
  // In preview mode nothing is posted yet, so each chosen proposal's effect on
  // resultat före skatt goes in as pending:
  //   + återföring (8819, intäkt)
  //   − avsättning (8811, kostnad)
  //   − SLP        (7533, kostnad)
  // Without this, the previewed tax ignores the avsättning (tax too high) and
  // diverges from what the sequential commit books and from ÅR/INK2.
  const bolagsskattOptions = {
    pendingResultEffect:
      ateforingTotal + chosenOveravskrivningarEffect - (chosenAvsattning?.amount ?? 0) - (chosenSlp?.amount ?? 0),
    schablonintaktAmount: ateforing.schablonintaktAmount,
    uppraekningAmount: ateforing.uppraekning.amount,
  }
  const bolagsskatt = bolagsskattDisposition(state, bolagsskattOptions)
  const gavaWarning = gavaAfterYearEndWarning(state, bolagsskatt.amount)
  if (gavaWarning) warnings.push(gavaWarning)
  const pending = pendingTaxBaseDispositions({
    ateforing: ateforing.proposals,
    overavskrivningar: overavskrivningar.proposal,
    overavskrivningarResultEffect: chosenOveravskrivningarEffect,
    slp: chosenSlp,
    avsattning: chosenAvsattning,
  })
  // The same computation on the ledger as it stands (nothing pending): what
  // the POST books for bolagsskatt when the user skips every proposal above.
  const taxAsBooked = bolagsskattDisposition(state, {
    pendingResultEffect: 0,
    schablonintaktAmount: ateforing.schablonintaktAmount,
    uppraekningAmount: fondUppraekning(state).amount,
  }).amount
  const taxBasis: BolagsskattBasis = {
    bookedResultBeforeTax: state.result.beforeTax,
    pending,
    taxWithProposals: bolagsskatt.amount,
    taxAsBooked,
    zeroedBy: zeroingDispositions(pending, bolagsskatt.amount, taxAsBooked),
  }
  if (bookedTax > 0) {
    const matches = bookedTaxIsProposed(state, bolagsskatt, period.is_closed)
    const gavaBooked = matches ? gavaBookedTaxWarning(state, bolagsskatt) : null
    // The result changed after this step booked the tax (a rättelse, a year
    // opened again): its own verifikat is offered for storno on the card.
    const reversibleVoucher = matches ? null : await bokslutTaxVoucher(supabase, companyId, period.id, bookedTax)
    completedDispositions.push({
      kind: 'bolagsskatt',
      label: 'Bolagsskatt 20,6 %',
      amount: bookedTax,
      status: matches ? 'booked' : 'needs_correction',
      warnings: matches
        ? gavaBooked ? [gavaBooked] : []
        : [bookedTaxMismatchWarning(bookedTax, taxBasis, {
            reduction: numberOr0(bolagsskatt.computation?.gavaReduction),
            canBeEntered: usesInk2(form) && hasGavaField(period.period_end) && !state.gavaUnderlag,
          })],
      ...(reversibleVoucher ? { reversibleVoucher } : {}),
    })
  } else if (bolagsskatt.amount > 0) {
    proposals.push(bolagsskatt)
  } else if (taxBasis.zeroedBy.length > 0) {
    // 0 kr only because of proposals the user may still skip. Without this
    // card, skipping them left no way to book the tax in this step (the
    // preview never offered it), and booking it by hand tripped the mismatch
    // above (crm#1688). The POST recomputes it on the ledger after the
    // dispositions actually booked, and books nothing when that is 0 kr.
    proposals.push({ ...bolagsskatt, description: zeroedByProposalsDescription(taxBasis) ?? bolagsskatt.description })
  }

  // Uppskjuten skatt last, in a K3 year: it is not part of the tax base
  // (8940 is income tax: added back with 8900-8989 when booked by hand, and
  // this flow's own posting is year_end, outside the result), and the loss
  // carried forward it may recognise is the bolagsskatt computation's
  // closing underskott as the close leaves it, its balansdag revaluation in
  // it (closingDeficitAfterClose), read only for a K3 year.
  const deferred = await buildDeferredTaxProposal(supabase, companyId, fiscalPeriodId, {
    closingDeficit: () => closingDeficitAfterClose(supabase, companyId, period, state, bolagsskattOptions),
  })
  if (deferred?.proposal) proposals.push(deferred.proposal)
  if (deferred?.snapshot.needsInputs) {
    warnings.push(
      `Bokföringen har uppskjuten skatt (netto ${deferred.snapshot.opening} kr på 2240 och 1370) men inget underlag för uppskjuten skatt är sparat för året. Ingen uppskjuten skatt föreslås förrän underlaget är sparat, så att saldot inte återförs mot 8940 av misstag (K3 kap. 29).`,
    )
  }
  if (deferred && deferred.snapshot.withoutTaxPlan.length > 0) {
    warnings.push(deferredTaxWithoutTaxPlanWarning(deferred.snapshot.withoutTaxPlan))
  }
  if (deferred && deferred.snapshot.laterTaxPlan.length > 0) {
    warnings.push(laterTaxPlanWarning(deferred.snapshot.laterTaxPlan))
  }
  // Said before the posting refuses it, from the same check.
  if (deferred) {
    const missingRates = await closingRatesMissingForDeferredTax(supabase, companyId, period)
    if (missingRates.length > 0) warnings.push(deferredTaxClosingRateWarning(missingRates))
  }

  // The fond för utvecklingsutgifter (K3, ÅRL 4 kap. 2 §): an equity
  // transfer, no effect on any figure above.
  const fund = await buildDevelopmentFundProposal(supabase, companyId, fiscalPeriodId, form)
  if (fund?.warning) warnings.push(fund.warning)
  if (fund?.proposal) proposals.push(fund.proposal)

  return {
    entityType,
    fiscalPeriod: period,
    netResultBefore: state.result.beforeDispositions,
    proposals,
    taxAdjustments,
    completedDispositions,
    warnings,
    ...(deferred ? { deferredTax: deferred.snapshot } : {}),
    taxBasis,
    ...(state.shareSales && state.shareSales.sales.length > 0 ? { shareSales: state.shareSales } : {}),
  }
}

/** The proposed, unposted dispositions that move the bolagsskatt base, in booking order. */
function pendingTaxBaseDispositions(input: {
  ateforing: ProposedDisposition[]
  overavskrivningar: ProposedDisposition | null
  overavskrivningarResultEffect: number
  slp: ProposedDisposition | null
  avsattning: ProposedDisposition | null
}): BolagsskattBasis['pending'] {
  const pending: BolagsskattBasis['pending'] = [
    ...input.ateforing.map((p) => ({ kind: p.kind, label: p.label, resultEffect: p.amount })),
  ]
  if (input.overavskrivningar && input.overavskrivningarResultEffect !== 0) {
    pending.push({
      kind: 'overavskrivningar',
      label: input.overavskrivningar.label,
      resultEffect: input.overavskrivningarResultEffect,
    })
  }
  if (input.slp) pending.push({ kind: input.slp.kind, label: input.slp.label, resultEffect: -input.slp.amount })
  if (input.avsattning) {
    pending.push({ kind: input.avsattning.kind, label: input.avsattning.label, resultEffect: -input.avsattning.amount })
  }
  return pending.filter((p) => p.resultEffect !== 0)
}

/**
 * The signed överavskrivning the POST books for a typed amount: an increase
 * between 0 and the proposed maximum, a release only as proposed.
 */
function chosenOveravskrivning(proposal: ProposedDisposition | null, typed: number | undefined): number {
  const proposed = proposal?.signedAmount ?? 0
  if (proposed <= 0 || typed === undefined) return proposed
  return Math.min(Math.max(0, roundOre(typed)), proposed)
}

/**
 * The pending proposals that take a tax the ledger carries to 0 kr: only the
 * ones that lower the result (an återföring raises it, and may be mandatory).
 */
function zeroingDispositions(
  pending: BolagsskattBasis['pending'],
  taxWithProposals: number,
  taxAsBooked: number,
): BolagsskattBasis['zeroedBy'] {
  if (taxWithProposals !== 0 || taxAsBooked <= 0) return []
  return pending.filter((p) => p.resultEffect < 0)
}

function numberOr0(value: unknown): number {
  return typeof value === 'number' ? value : 0
}

function kr(amount: number): string {
  return formatCurrency(amount, 'SEK', { maximumFractionDigits: 0 })
}

/**
 * The question behind an unticked dividend account (crm#1726): the proposal
 * taxes the dividend until the user confirms the shares are näringsbetingade.
 * Silent when the user already typed at least that much into the manual
 * "Ej skattepliktiga intäkter" field.
 */
export function dividendConfirmationWarning(taxAdjustments: TaxAdjustmentSnapshot): string | null {
  const unconfirmed = taxAdjustments.items.filter(
    (item) => item.needsConfirmation === true && !item.included && item.amount > 0,
  )
  const unconfirmedTotal = unconfirmed.reduce((sum, item) => sum + item.amount, 0)
  if (unconfirmedTotal <= 0) return null
  const manualNonTaxable = taxAdjustments.items.find(
    (item) => item.sourceKey === 'manual:non_taxable_income' && item.included,
  )?.amount ?? 0
  if (manualNonTaxable >= unconfirmedTotal) return null
  const accounts = unconfirmed.map((item) => `konto ${item.accountNumber}: ${kr(item.amount)}`).join(', ')
  return `Utdelning på andelar är bokförd (${accounts}) och räknas som skattepliktig i förslaget. `
    + 'Utdelning på näringsbetingade andelar är skattefri (IL 24 kap. 35 §): onoterade andelar som bolaget äger som kapitaltillgång, '
    + 'och marknadsnoterade andelar med minst 10 % av rösterna som ägts i minst ett år. '
    + 'Är andelarna näringsbetingade, markera kontot under Skattemässiga justeringar så räknas bolagsskatten och periodiseringsfonden om.'
}

/** "Förändring av överavskrivningar (-10 959 kr)": each disposition and its result effect. */
function dispositionList(items: BolagsskattBasis['pending']): string {
  return items
    .map((p) => `${p.label} (${p.resultEffect > 0 ? '+' : '-'}${kr(Math.abs(p.resultEffect))})`)
    .join(', ')
}

/**
 * A booked avsättning above the cap: what may be deducted, with the proposals
 * the cap is taken with, and the way to line them up.
 */
export function avsattningAboveCapWarning(
  { booked, max, addedBack }: AvsattningAboveCap,
  proposed: { pending: BolagsskattBasis['pending']; fitsWithoutOveravskrivning: boolean } = { pending: [], fitsWithoutOveravskrivning: false },
): string {
  return `Avsättningen till periodiseringsfond är ${kr(booked)}, men högst ${kr(max)} får dras av`
    + (proposed.pending.length > 0 ? ` om de föreslagna dispositionerna bokförs (${dispositionList(proposed.pending)})` : '')
    + `: ${PFOND_AB_RATE_PCT} av överskottet före avdraget (IL 30 kap. 5 §). `
    + 'Saknas en skattemässig justering, fyll i den. '
    + (proposed.fitsWithoutOveravskrivning
      ? 'Hoppa annars över överavskrivningarna, så ryms avsättningen, eller återför den med ett storno'
      : 'Återför annars avsättningen med ett storno')
    + (max > 0 ? ', så föreslås en ny i steget Dispositioner.' : '.')
    + (addedBack > 0
      ? ` I överskottet ingår ${kr(addedBack)} som ytterligare ej avdragsgilla kostnader: är det den för höga delen av avsättningen, ta bort beloppet innan avsättningen bokförs på nytt.`
      : '')
}

/**
 * A booked bolagsskatt that differs from the preview: which proposals the
 * preview counts on, what the ledger as it stands gives, and the one way to
 * line them up (the POST refuses to book bolagsskatt on top of a booked one).
 * A tax booked below the preview can be one with a skattereduktion for gåvor
 * taken off by hand: the text says where its underlag is entered.
 */
function bookedTaxMismatchWarning(
  bookedTax: number,
  basis: BolagsskattBasis,
  gava: { reduction: number; canBeEntered: boolean },
): string {
  // "Without them" is only a choice when every pending proposal can be skipped:
  // an återföring may be mandatory (the 6th year), and it raises the tax.
  const skippable = !basis.pending.some((p) => p.kind === 'periodiseringsfond_ateforing')
  const basisText = basis.pending.length === 0
    ? `bokföringen som den ser ut nu ger ${kr(basis.taxWithProposals)}`
    : `skatten blir ${kr(basis.taxWithProposals)} om de föreslagna dispositionerna bokförs: ${dispositionList(basis.pending)}`
      + (skippable ? `. Utan dem blir skatten ${kr(basis.taxAsBooked)}` : '')
  const gavaText = gava.reduction > 0
    ? `Skattereduktionen för gåva (punkt 1.16) på ${kr(gava.reduction)} är avdragen. `
    : gava.canBeEntered && bookedTax < basis.taxWithProposals
      ? 'Är skatten lägre för att företaget får skattereduktion för gåva fyller du i underlaget i punkt 1.16 på sidan Inkomstdeklaration, så räknas den med här. '
      : ''
  return `Bokförd skatt är ${kr(bookedTax)}, men ${basisText}. ${gavaText}`
    + 'Storna verifikationen med den bokförda skatten och bokför skatten här i stället, så räknas den på de dispositioner du väljer.'
}

/** The 0 kr bolagsskatt card: which proposals zero it, the tax without them, and how to pay tax this year instead. */
function zeroedByProposalsDescription(basis: BolagsskattBasis): string | null {
  const zeroed = explainZeroedTax(basis)
  if (!zeroed) return null
  return `0 kr om de föreslagna dispositionerna bokförs: ${dispositionList(zeroed.zeroedBy)}.`
    + (zeroed.taxWithout !== null ? ` Utan dem blir skatten ${kr(zeroed.taxWithout)}.` : '')
    + (zeroed.canSkip
      ? ' Överavskrivning och avsättning till periodiseringsfond är frivilliga. Vill du hellre betala skatt i år, '
        + 'avmarkera dem (Hoppa över), så räknas skatten om på det som bokförs.'
      : '')
}

