import { truncateToWholeKronor } from '@/lib/money'

/**
 * Declared arbetsgivaravgifter: the whole-krona amount Skatteverket computes
 * from an AGI and draws from the skattekonto.
 *
 * Skatteverket does not use the filed FK487 for the beslut: it recomputes
 * the avgift (IK587, kontroll B_006 in Teknisk beskrivning §11.6.1) from the
 * declared per-IU underlag: per-IU underlag in whole kronor (öretal
 * bortfaller, SFF 2011:1261 22 kap. 1 §), summed per avgiftssats, the avgift
 * computed per sats on that sum with öretal dropped per sats, then summed.
 * An öre-exact per-employee sum truncated once at the end (or rounded, as
 * the old code did) drifts kronor away from that on any roster with
 * öre-bearing wages: 4 hourly employees at 30 000,99 kr give
 * 4 × roundOre(30 000,99 × 0,3142) = 37 705,24 → 37 705, while Skatteverket
 * computes trunc(4 × 30 000 × 0,3142) = 37 704 and draws 37 704.
 *
 * This module reproduces that computation so the AGI (FK487), the booked
 * 2731 liability, the stored declaration totals and the payment file all
 * carry the same number Skatteverket will draw.
 *
 * Two deliberate approximations, both öre/krona-scale and documented:
 *  - Per-IU underlag is truncateToWholeKronor(avgifter_basis) (one
 *    truncation of the summed basis) rather than the sum of the per-FIELD
 *    truncated FK011/FK012/… values Skatteverket sums. The two differ only
 *    when one employee has SEVERAL öre-bearing underlag components in the
 *    same month (e.g. örelön + bilförmån with öre), by at most k-1 kr for
 *    k öre-bearing components.
 *  - Cells are truncated per (category, sats) cell rather than per global
 *    sats. They differ by at most 1 kr, only when two categories share a
 *    sats with fractional products (e.g. växa-stöd reduced parts next to
 *    65+-reduced rows). In exchange the category breakdown always cross-foots
 *    exactly against the total.
 */

/** The stored columns that say whether a payslip was calculated with F-skatt. */
export interface PayslipFSkattColumns {
  avgifter_basis: number | null
  avgifter_category: string | null
}

/**
 * Whether a payslip was calculated for a payee with F-skatt: no skatteavdrag,
 * and no underlag for arbetsgivaravgifter. The single source for that check:
 * the booking, its preview, the AGI and every report read it here, so they
 * cannot disagree on whose pay carries avgifter.
 *
 * Read from the payslip, never from the employee card. The card says what
 * the person has today; an approved month is booked, declared and reported as
 * it was calculated, and somebody who quits and starts to invoice is switched
 * on the same card. A card changed while the run is a draft or in review
 * clears the calculation (invalidate-calculation.ts), so the run is calculated
 * again with it; one changed after the approval clears nothing. No avgift is
 * owed when the payee has F-skatt "antingen när ersättningen bestäms eller när
 * den betalas ut" (SAL 2 kap. 5 §), so F-skatt approved between the approval
 * and the payout needs the approval taken back and a new calculation.
 *
 * The engine stores F-skatt as category 'exempt' with no underlag
 * (calculation-engine.ts, step 8; before 2026-08-03 it gave F-skatt pay an
 * underlag, and such a payslip reads as it was calculated). A person exempt
 * for their age has the same category and keeps the pay as underlag: their
 * payslip reads as F-skatt only when pay and benefits add up to 0, and no
 * avgift is owed on either.
 *
 * Throws on a row read without the two columns: it would answer "no F-skatt"
 * and put avgifter on the pay.
 */
export function isFSkattPayslip({ avgifter_basis, avgifter_category }: PayslipFSkattColumns): boolean {
  if (avgifter_basis === undefined || avgifter_category === undefined) {
    throw new Error('isFSkattPayslip: the payslip was read without avgifter_basis or avgifter_category')
  }
  return avgifter_category === 'exempt' && Number(avgifter_basis) === 0
}

/** The stored columns that say whether a payslip's avgiftsunderlag is adjusted to 0 kr. */
export interface AvgiftUnderlagColumns extends PayslipFSkattColumns {
  avgifter_basis_override?: number | null
}

/**
 * Whether the review step adjusted the payslip's avgiftsunderlag to 0 kr: the
 * pay is no underlag for socialavgifter, so it carries no avgifter, on the
 * pay or on its semesteravsättning. An F-skatt payslip ignores the
 * adjustment, as it ignores every avgifter override (isFSkattPayslip).
 */
export function adjustedToNoAvgiftUnderlag(row: AvgiftUnderlagColumns): boolean {
  return !isFSkattPayslip(row) && row.avgifter_basis_override != null && Number(row.avgifter_basis_override) === 0
}

/** One roster row, as stored on salary_run_employees. */
export interface DeclaredAvgifterRow {
  /**
   * Effective avgiftsunderlag in SEK (öre-exact): override-coalesced where
   * overrides apply, 0 for F-skatt rows (the engine already stores 0).
   */
  basis: number
  /** Stored avgifter_rate: the employee's (possibly reduced) sats. */
  rate: number
  /**
   * DB avgifter_category ('standard' | 'reduced_65plus' | 'youth' |
   * 'vaxa_stod' | 'exempt' | 'sports_compensation' |
   * 'foreign_social_insurance'), or null for legacy rows calculated before the
   * column existed (resolved by the same rate heuristic the AGI uses).
   */
  category: string | null
}

export interface DeclaredAvgifterParams {
  /** Full arbetsgivaravgift sats for above-cap parts (avgifterTotal). */
  standardRate: number
  /** Youth reduced-rate monthly cap (avgifterYouthSalaryCap), null = no cap. */
  youthCap: number | null
  /** Växa-stöd reduced-rate monthly cap (avgifterVaxaStodCap), null = no cap. */
  vaxaCap: number | null
}

/** AGI reporting category (växa-stöd and above-cap parts fold into standard). */
export type DeclaredAvgifterCategory = 'standard' | 'reduced65plus' | 'youth'

export interface DeclaredAvgifterCell {
  category: DeclaredAvgifterCategory
  /** Sats in hundredths of a percent (31,42 % = 3142). */
  rateHundredths: number
  /** Whole-krona underlag summed into this cell. */
  underlag: number
  /** Whole-krona avgift: trunc(underlag × sats). */
  amount: number
}

export interface DeclaredAvgifter {
  cells: DeclaredAvgifterCell[]
  /** Whole kronor: sum of cell underlag. */
  totalUnderlag: number
  /** Whole kronor: sum of cell amounts. This is what Skatteverket draws. */
  totalAmount: number
}

/**
 * Resolve the sats/cap parameters from a salary run's frozen
 * calculation_params snapshot (serializePayrollConfig shape). The 31,42 %
 * fallback only matters for pre-snapshot legacy runs.
 */
export function resolveDeclaredAvgifterParams(
  calculationParams: Record<string, unknown> | null | undefined,
): DeclaredAvgifterParams {
  const p = calculationParams ?? {}
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    standardRate: num(p['avgifterTotal']) ?? 0.3142,
    youthCap: num(p['avgifterYouthSalaryCap']),
    vaxaCap: num(p['avgifterVaxaStodCap']),
  }
}

/**
 * AGI reporting category for a roster row. Legacy rows (category null)
 * resolve by rate: at/below the 10,21/10,22 band → 65+-reduced, at/below
 * the 20,81/20,82 band → youth, else standard. A legacy 'vaxa_stod' row
 * (the engine stopped writing them when växa-stöd became a refund, Lag
 * 2025:1334) reports under standard.
 */
export function reportingCategory(row: Pick<DeclaredAvgifterRow, 'rate' | 'category'>): DeclaredAvgifterCategory {
  switch (row.category) {
    case 'reduced_65plus':
      return 'reduced65plus'
    case 'youth':
      return 'youth'
    case 'vaxa_stod':
    case 'standard':
    // Exempt rows (born 1937 or earlier) carry rate 0 and never produce an
    // avgift; the explicit case only keeps the bucket label independent of
    // the rate heuristic.
    case 'exempt':
    // No underlag for avgifter (no-underlag-category.ts): basis and rate 0.
    case 'sports_compensation':
    case 'foreign_social_insurance':
      return 'standard'
    default:
      return row.rate <= 0.1022 ? 'reduced65plus' : row.rate <= 0.2082 ? 'youth' : 'standard'
  }
}

function toRateHundredths(rate: number): number {
  return Math.round(rate * 10000)
}

/**
 * trunc(underlag × sats) in exact integer arithmetic: whole-krona underlag ×
 * sats-hundredths stays far below 2^53, so no float can shave a krona
 * (1000 × 0.007-style noise) or grant one.
 */
function truncatedAvgift(underlag: number, rateHundredths: number): number {
  return Math.trunc((underlag * rateHundredths) / 10_000)
}

export function computeDeclaredAvgifter(
  rows: DeclaredAvgifterRow[],
  params: DeclaredAvgifterParams,
): DeclaredAvgifter {
  // (category, sats) → underlag sum, in whole kronor.
  const cellUnderlag = new Map<string, { category: DeclaredAvgifterCategory; rateHundredths: number; underlag: number }>()
  const add = (category: DeclaredAvgifterCategory, rateHundredths: number, underlag: number) => {
    if (underlag <= 0 || rateHundredths <= 0) return
    const key = `${category}:${rateHundredths}`
    const cell = cellUnderlag.get(key) ?? { category, rateHundredths, underlag: 0 }
    cell.underlag += underlag
    cellUnderlag.set(key, cell)
  }

  const standardHundredths = toRateHundredths(params.standardRate)
  for (const row of rows) {
    const underlag = truncateToWholeKronor(row.basis)
    if (underlag <= 0) continue
    const rateHundredths = toRateHundredths(row.rate)
    if (rateHundredths <= 0) continue

    // Salary caps: the reduced sats applies up to the monthly cap, the
    // remainder is charged at the full sats: mirrors the engine's youth cap
    // (calculation-engine.ts step 8), applied on the declared whole-krona
    // underlag the way Skatteverket applies it. The växa cap only serves
    // legacy 'vaxa_stod' rows stored before växa-stöd became a refund (Lag
    // 2025:1334); the engine no longer writes them.
    // The youth cap keys on the RESOLVED category so a legacy null-category
    // row classified as youth by the rate heuristic still gets capped; växa
    // keys on the raw category (it resolves to 'standard' for reporting).
    const category = reportingCategory(row)
    const cap =
      category === 'youth' && params.youthCap !== null
        ? Math.trunc(params.youthCap)
        : row.category === 'vaxa_stod' && params.vaxaCap !== null
          ? Math.trunc(params.vaxaCap)
          : null
    if (cap !== null && underlag > cap) {
      add(category, rateHundredths, cap)
      add('standard', standardHundredths, underlag - cap)
    } else {
      add(category, rateHundredths, underlag)
    }
  }

  const cells: DeclaredAvgifterCell[] = [...cellUnderlag.values()].map((c) => ({
    category: c.category,
    rateHundredths: c.rateHundredths,
    underlag: c.underlag,
    amount: truncatedAvgift(c.underlag, c.rateHundredths),
  }))

  return {
    cells,
    totalUnderlag: cells.reduce((s, c) => s + c.underlag, 0),
    totalAmount: cells.reduce((s, c) => s + c.amount, 0),
  }
}

/**
 * Fold cells into the AGITotals.avgifterByCategory shape. Whole-krona values
 * that cross-foot exactly: sum of category amounts === totalAmount.
 */
export function declaredAvgifterByCategory(declared: DeclaredAvgifter): Partial<
  Record<DeclaredAvgifterCategory, { basis: number; amount: number }>
> {
  const byCategory: Partial<Record<DeclaredAvgifterCategory, { basis: number; amount: number }>> = {}
  for (const cell of declared.cells) {
    const entry = byCategory[cell.category] ?? { basis: 0, amount: 0 }
    entry.basis += cell.underlag
    entry.amount += cell.amount
    byCategory[cell.category] = entry
  }
  return byCategory
}

export interface DeclaredAvgifterHybridRow extends DeclaredAvgifterRow {
  /**
   * Öre-exact manual avgifter amount (avgifter_amount_override). When set,
   * this row bypasses the underlag computation entirely: the operator's
   * number is declared, booked and paid. Rows without it compute from
   * `basis` (the FILED underlag) like computeDeclaredAvgifter.
   */
  overrideAmount?: number | null
}

export interface DeclaredAvgifterWithOverrides {
  /** Whole kronor. What is filed as FK487, booked on 2731, and paid. */
  totalAmount: number
  /** Whole kronor. */
  totalUnderlag: number
  byCategory: Partial<Record<DeclaredAvgifterCategory, { basis: number; amount: number }>>
}

/**
 * The single declared-avgifter computation both the AGI generator and the
 * salary booking use, so the filed FK487, the stored declaration totals, the
 * booked 2731 liability and the payment are ONE number by construction.
 *
 * Rows without an override run Skatteverket's underlag computation
 * (computeDeclaredAvgifter): a manual adjustment on one employee must not
 * cost the rest of the roster its SKV-exact declared amount. Overridden rows
 * contribute their manual amounts summed per reporting category and
 * truncated per category. The category breakdown cross-foots exactly against
 * the total on every path.
 */
export function computeDeclaredAvgifterWithOverrides(
  rows: DeclaredAvgifterHybridRow[],
  params: DeclaredAvgifterParams,
): DeclaredAvgifterWithOverrides {
  const declared = computeDeclaredAvgifter(
    rows.filter((r) => r.overrideAmount == null),
    params,
  )
  const byCategory = declaredAvgifterByCategory(declared)
  let totalAmount = declared.totalAmount
  let totalUnderlag = declared.totalUnderlag

  const oreAmount = new Map<DeclaredAvgifterCategory, number>()
  const oreBasis = new Map<DeclaredAvgifterCategory, number>()
  for (const row of rows) {
    if (row.overrideAmount == null) continue
    const category = reportingCategory(row)
    oreAmount.set(category, (oreAmount.get(category) ?? 0) + row.overrideAmount)
    oreBasis.set(category, (oreBasis.get(category) ?? 0) + row.basis)
  }
  for (const [category, amountSum] of oreAmount) {
    const amount = truncateToWholeKronor(amountSum)
    const basis = truncateToWholeKronor(oreBasis.get(category) ?? 0)
    const entry = byCategory[category] ?? { basis: 0, amount: 0 }
    entry.amount += amount
    entry.basis += basis
    byCategory[category] = entry
    totalAmount += amount
    totalUnderlag += basis
  }

  return { totalAmount, totalUnderlag, byCategory }
}

/** One salary_run_employees row as stored. */
export interface DeclaredAvgifterRunRow extends PayslipFSkattColumns {
  avgifter_basis: number
  avgifter_basis_override?: number | null
  avgifter_amount_override?: number | null
  avgifter_rate: number
  removed_from_agi?: boolean | null
}

/**
 * The arbetsgivaravgifter a run's AGI declares (FK487) and Skatteverket
 * draws, computed from the stored roster rows. The AGI generator files
 * exactly this number, and every screen or PDF that shows the declared
 * figure next to the öre-exact computed avgift calls it too, so the two can
 * never disagree (crm#1149: the run page showed the öre-exact avgift with
 * nothing explaining the lower whole-krona amount the AGI declared).
 *
 * Row rules, the AGI's own:
 *  - removed_from_agi rows (FK205 borttag tombstones) contribute nothing:
 *    the earlier submission's amounts stay on file at Skatteverket;
 *  - F-skatt rows contribute nothing, overrides included (isFSkattPayslip);
 *  - a row with an avgifter_amount_override contributes that manual amount
 *    (with its override-coalesced basis);
 *  - every other row computes from the FILED basis. A basis override of 0
 *    reaches the IU, as pay that is no underlag for socialavgifter,
 *    FK131-FK134, and is only saved or filed together with an amount
 *    override of 0 (crm#1372). A partial basis override above 0 is refused
 *    at save and at AGI generation (#91): no IU field can carry it, so a
 *    legacy row stored with one stays inert here.
 */
export function declaredAvgifterForRun(
  rows: DeclaredAvgifterRunRow[],
  calculationParams: Record<string, unknown> | null | undefined,
): DeclaredAvgifterWithOverrides {
  return computeDeclaredAvgifterWithOverrides(
    declaredAvgifterRowsForRun(rows),
    resolveDeclaredAvgifterParams(calculationParams),
  )
}

/**
 * The stored roster rows as the AGI declares them (the row rules above):
 * borttag tombstones dropped, F-skatt rows at basis 0, amount overrides
 * carried with their override-coalesced basis. Shared with the regionalt
 * stöd underlag (regional-support.ts) so FK471 reads the rows FK487 reads.
 */
export function declaredAvgifterRowsForRun(rows: DeclaredAvgifterRunRow[]): DeclaredAvgifterHybridRow[] {
  return rows
    .filter((sre) => !sre.removed_from_agi)
    .map((sre) => {
      const fSkatt = isFSkattPayslip(sre)
      const overridden = !fSkatt && sre.avgifter_amount_override != null
      return {
        basis: fSkatt
          ? 0
          : overridden
            ? (sre.avgifter_basis_override ?? sre.avgifter_basis) || 0
            : sre.avgifter_basis || 0,
        rate: sre.avgifter_rate,
        category: sre.avgifter_category,
        overrideAmount: overridden ? sre.avgifter_amount_override : null,
      }
    })
}
