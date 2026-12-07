import { DimensionsBagSchema } from '@/lib/bookkeeping/dimension-resolver'
import { slugifyCompanyName } from './xlsx-export'

/**
 * A report's dimension filter: SIE dimension number to one object code
 * ({"6":"P001"}), or to several codes of that dimension, read as their union
 * ({"1":["F1","F2"]}: the lines on F1 or on F2). Keys AND together, as on
 * one line's bag. A line carries one code per dimension, so the codes of one
 * dimension select disjoint sets of lines, and a report over several codes
 * is the sum of the reports over each (dimensionFilterBags).
 */
export type DimensionSelection = Readonly<Record<string, string | readonly string[]>>

/**
 * The most codes one report filter takes. Each code is read on its own
 * (dimensionFilterBags), and the per-month resultatrapport reads a trial
 * balance per month, so the cap bounds the reads behind one report. The
 * whole company is the unfiltered report.
 */
export const MAX_DIMENSION_FILTER_CODES = 10

/**
 * The single-code bags a selection is the union of, one per combination of
 * codes ({"1":["F1","F2"]} gives {"1":"F1"} and {"1":"F2"}); a repeated code
 * counts once, so no line is read twice. Empty for no filter. Each bag is a
 * filter the database's containment (`dimensions @> bag`) answers, and the
 * bags' line sets are disjoint, so their sums add up to the selection's.
 * A key with no codes selects nothing, and is refused rather than read as
 * no filter (the whole company under a "Filtrerad" label).
 */
export function dimensionFilterBags(selection?: DimensionSelection | null): Record<string, string>[] {
  if (!selection) return []
  const keys = Object.keys(selection).sort((a, b) => Number(a) - Number(b))
  if (keys.length === 0) return []
  let bags: Record<string, string>[] = [{}]
  for (const dimNo of keys) {
    const raw = selection[dimNo]
    const codes = [...new Set(typeof raw === 'string' ? [raw] : raw)]
    if (codes.length === 0) throw new Error(`dimension filter: no code for dimension ${dimNo}`)
    bags = bags.flatMap((bag) => codes.map((code) => ({ ...bag, [dimNo]: code })))
  }
  return bags
}

type ParsedDimensionFilter<T> = { ok: true; dimensions?: T } | { ok: false; error: string }

/**
 * Parse the report-route dimension filter pair (?dim_no=6&dim_code=P001)
 * into the `dimensions` option the report generators accept.
 *
 * Absent params are fine (unfiltered report). A half-provided pair, a second
 * dim_no or dim_code, or a value that fails DimensionsBagSchema (SIE framing
 * charset, length) is a 400: never silently ignored, or the user would read
 * an unfiltered report as a filtered one. The reports that take several
 * codes parse with parseDimensionSelectionParams.
 *
 * IMPORTANT: only the P&L-safe report routes may import this helper
 * (resultatrapport, income-statement, general-ledger, kpi, dimension-pnl,
 * monthly-breakdown). Statutory outputs (balance sheet, balansrapport,
 * kassaflöde, årsredovisning, INK2, NE-bilaga, VAT declaration, SIE export)
 * must never accept a dimension filter: a filtered filing is a wrong
 * filing. The whitelist is pinned by lib/reports/__tests__/
 * dimension-statutory-guard.test.ts, which fails if this import shows up in
 * a statutory route.
 */
export function parseDimensionFilterParams(
  searchParams: URLSearchParams,
): ParsedDimensionFilter<Record<string, string>> {
  const parsed = parseDimensionSelectionParams(searchParams, 1)
  if (!parsed.ok) return parsed
  if (!parsed.dimensions) return { ok: true }
  const [bag] = dimensionFilterBags(parsed.dimensions)
  return { ok: true, dimensions: bag }
}

/**
 * The same filter on a report that sums several codes of one dimension:
 * ?dim_no=1&dim_code=F1&dim_code=F2 is the lines on F1 or F2. One code
 * comes back as the plain bag ({"1":"F1"}), so a one-code report reads
 * exactly as before; several as {"1":["F1","F2"]}, a repeated code once.
 * More than `maxCodes` codes is a 400.
 */
export function parseDimensionSelectionParams(
  searchParams: URLSearchParams,
  maxCodes: number = MAX_DIMENSION_FILTER_CODES,
): ParsedDimensionFilter<DimensionSelection> {
  const dimNos = searchParams.getAll('dim_no')
  const codes = [...new Set(searchParams.getAll('dim_code'))]

  if (dimNos.length === 0 && codes.length === 0) {
    return { ok: true }
  }
  const [dimNo] = dimNos
  if (!dimNo || codes.length === 0 || codes.some((code) => !code)) {
    return { ok: false, error: 'dim_no and dim_code must be provided together' }
  }
  if (dimNos.length > 1) {
    return { ok: false, error: 'dim_no may be given once' }
  }
  if (codes.length > maxCodes) {
    return {
      ok: false,
      error: maxCodes === 1 ? 'dim_code may be given once' : `dim_code may be given at most ${maxCodes} times`,
    }
  }
  for (const code of codes) {
    if (!DimensionsBagSchema.safeParse({ [dimNo]: code }).success) {
      return { ok: false, error: 'Invalid dimension filter' }
    }
  }
  return { ok: true, dimensions: { [dimNo]: codes.length === 1 ? codes[0] : codes } }
}

/** The codes a selection names per dimension, in key order. */
function selectionEntries(dimensions: DimensionSelection): [string, string[]][] {
  return Object.entries(dimensions)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([dimNo, raw]) => [dimNo, [...new Set(typeof raw === 'string' ? [raw] : raw)]])
}

/**
 * Filename suffix for a dimension-filtered export ('' when unfiltered).
 * A filtered file must not share its name with the authoritative report,
 * BFL 5 kap / BFNAR 2013:2: what a report covers must be identifiable.
 * Example: { "6": "P001" } → "-dim6-p001"; { "1": ["F1", "F2"] } →
 * "-dim1-f1-f2"; four codes or more → "-dim1-4-objekt".
 */
export function dimensionFilterFileSuffix(dimensions?: DimensionSelection): string {
  if (!dimensions || Object.keys(dimensions).length === 0) return ''
  return selectionEntries(dimensions)
    .map(([dimNo, codes]) => {
      // Up to three codes by name; more by their count (the file lists them).
      if (codes.length > 3) return `-dim${dimNo}-${codes.length}-objekt`
      const slugs = codes.map(slugifyCompanyName).filter((slug) => slug !== 'foretag')
      return slugs.length === 0 ? `-dim${dimNo}` : `-dim${dimNo}-${slugs.join('-')}`
    })
    .join('')
}

/**
 * Human-readable partial-view disclosure for inside exported files, or null
 * when unfiltered. Swedish only, report surface. Several codes of one
 * dimension read "dimension 1: F1 eller F2".
 */
export function dimensionFilterDisclosure(dimensions?: DimensionSelection): string | null {
  if (!dimensions || Object.keys(dimensions).length === 0) return null
  const parts = selectionEntries(dimensions).map(([dimNo, codes]) => `dimension ${dimNo}: ${codes.join(' eller ')}`)
  return `Filtrerad (${parts.join(', ')}), ej fullständig rapport`
}

export interface DimensionFilterPartialView {
  /** Always false: the figures cover the tagged lines only. */
  complete: false
  /** The text the filtered exports print (dimensionFilterDisclosure). */
  disclosure: string
  /**
   * On reports that carry opening balances: the IB is scoped to the filter
   * as well, i.e. the IB lines tagged with the object (issue #3313). The
   * year-end close and the SIE import put a project's opening balance on its
   * own tagged IB line (a year without an IB entry derives it from the
   * object's prior tagged history); a dimension that resets annually
   * (kostnadsställe) and the VAT accounts (26xx) open at 0.
   */
  opening_balances?: 'dimension_scoped'
  /**
   * The pre-#3313 flag (was `false`: IB left out under a filter), kept next
   * to `opening_balances` so a reader that tests it does not conclude the IB
   * is still excluded. Always true where `opening_balances` is set.
   */
  opening_balances_included?: true
  /** On reports with a debit = credit check: it says nothing under a filter. */
  is_balanced_meaningful?: false
}

/**
 * Partial-view disclosure for a dimension-filtered report answered as JSON
 * (v1 REST, MCP). The dashboard marks a filtered report with its chip and the
 * exports print dimensionFilterDisclosure(); a machine reader has neither,
 * so the body must say that the figures are not the complete report.
 * `scopedOpeningBalances`: the report carries IB, scoped to the filter (the
 * object's tagged IB lines, see DimensionFilterPartialView.opening_balances).
 * `balanceCheck`: the report's is_balanced is meaningless under a filter,
 * because tagged lines need not balance (a project's costs carry the tag,
 * the bank line that paid them does not).
 */
export function dimensionFilterPartialView(
  dimensions: Record<string, string>,
  options: { scopedOpeningBalances?: boolean; balanceCheck?: boolean } = {},
): DimensionFilterPartialView {
  return {
    complete: false,
    disclosure: dimensionFilterDisclosure(dimensions) ?? '',
    ...(options.scopedOpeningBalances
      ? { opening_balances: 'dimension_scoped' as const, opening_balances_included: true as const }
      : {}),
    ...(options.balanceCheck ? { is_balanced_meaningful: false as const } : {}),
  }
}
