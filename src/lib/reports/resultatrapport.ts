import type { SupabaseClient } from '@supabase/supabase-js'
import { generateTrialBalance, type TrialBalanceOptions } from './trial-balance'
import type { DimensionSelection } from './dimension-filter'
import { getLatestPostedVouchers } from './latest-vouchers'
import { resolvePreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import type {
  BudgetComparison,
  LatestVoucherPerSeries,
  ResultatrapportReport,
  ResultatrapportRow,
  ResultatrapportGroup,
  ResultatrapportSubgroup,
  TrialBalanceRow,
} from '@/types'
import { isZeroOre, roundOre } from '@/lib/money'
import { loadReportBudget, type LoadedReportBudget } from '@/lib/budgets/report-budget'
import { figures } from '@/lib/budgets/budget-vs-actual'
import { RESULT_CLASS_LABELS as CLASS_LABELS } from './result-class-labels'
import { RESULT_AFTER_FINANCIAL_LABEL, splitClass8 } from './class-8-groups'
import { internalAccountingNet } from './internal-accounting'
import { dbError } from '@/lib/errors/db-error'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'
import { fetchTimeLimitedDimensions } from '@/lib/bookkeeping/dimension-carry'

/**
 * Resultatrapport: operational P&L report.
 *
 * Lists every account in classes 3-8 with current-period and prior-period
 * values side by side. Unlike Resultaträkning (formal, ÅRL Bilaga 2), this
 * keeps account numbers and is meant for ongoing reconciliation, not for
 * årsbokslut/årsredovisning.
 *
 * Class 8 is split as the resultaträkning splits it (class-8-groups.ts):
 * finansiella poster, the line Resultat efter finansiella poster,
 * bokslutsdispositioner and skatter, each block with its own sum.
 *
 * Account 8999 is listed like any other class-8 account (#2455). It only
 * carries a balance when the user books or imports the omföring of årets
 * resultat by hand (our own bokslut verifikat zeroes each P&L account straight
 * against 2099 and never touches 8999). Listing it makes "Beräknat resultat"
 * read zero after that omföring, the Fortnox/Visma resultatrapport
 * convention, and keeps this report in agreement with huvudboken. The formal
 * Resultaträkning (generateIncomeStatement) still excludes 8999: ÅRL's
 * uppställningsform has no such line, årets resultat is always computed there.
 *
 * Class 9 (internredovisning) is no row and not in the net result. When it is
 * not zero its sum follows the net result (internal-accounting.ts).
 */
export async function generateResultatrapport(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  options?: {
    fromDate?: string
    toDate?: string
    /** SIE dim → code filter ({"6":"P001"}, or several codes summed). P&L-safe: see trial-balance.ts. */
    dimensions?: DimensionSelection
    /**
     * Compare with this budget (accounted#134): Budget and Avvikelse figures
     * on every row, and rows for accounts budgeted but not booked. Whole
     * months only (report-budget.ts); a budget line matches the dimension
     * filter by containment, as a journal line does.
     */
    budgetId?: string
  }
): Promise<ResultatrapportReport> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end, previous_period_id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  const effectiveFromDate = options?.fromDate ?? period.period_start
  const effectiveToDate = options?.toDate ?? period.period_end

  // Prior-period comparison. Full period: the previous fiscal period.
  // Narrowed range: the same window shifted one year back (#862), so
  // "Hittills i år" compares against the same dates last year.
  // Dimension filter: the comparison is filtered on the same codes, and only
  // where a code names the same thing every year (kostnadsställe). Project
  // codes are time-limited under K2/K3 (registry start/end dates), and so are
  // those of a dimension under projekt: "this code last year" may be a
  // different project entirely, so drop the column rather than compare
  // unrelated activity (#862 review).
  const hasRange = Boolean(options?.fromDate || options?.toDate)
  // Every account of the comparison, narrowed to the report's classes below.
  const readPrior = async (): Promise<{ rows: TrialBalanceRow[]; info: { start: string; end: string } | null }> => {
    if (options?.dimensions) {
      const timeLimited = await fetchTimeLimitedDimensions(supabase, companyId)
      if (Object.keys(options.dimensions).some((dimNo) => timeLimited.has(dimNo))) return { rows: [], info: null }
    }
    if (!hasRange) {
      // The year ending the day before this one starts: the continuity link
      // when it is adjacent, the date otherwise (multi-year SIE imports created
      // before the importer set previous_period_id), never a year across a gap.
      const prior = await resolvePreviousFiscalPeriod<{ id: string; period_start: string; period_end: string }>(
        supabase,
        companyId,
        period,
        'id, period_start, period_end',
      )
      if (!prior) return { rows: [], info: null }
      // Same exclusion as the current period: a prior year is almost always
      // closed, so without it the comparison column reads zero throughout.
      const priorTb = await generateTrialBalance(supabase, companyId, prior.id, {
        closingEntry: 'exclude-all-year-end',
        dimensions: options?.dimensions,
      })
      return { rows: priorTb.rows, info: { start: prior.period_start, end: prior.period_end } }
    }
    // Same window, prior year. Shift the window back one year (leap-day
    // clamped) and read activity from whichever fiscal period(s) cover the
    // shifted dates: brutet räkenskapsår can split a calendar window across
    // two periods, so merge per account. The current period itself is a
    // valid source (a long first fiscal year can contain both windows).
    const shiftedFrom = shiftDateOneYearBack(effectiveFromDate)
    const shiftedTo = shiftDateOneYearBack(effectiveToDate)
    // A window longer than a year would overlap itself when shifted back;
    // that comparison is meaningless, so leave the column empty.
    if (shiftedTo >= effectiveFromDate) return { rows: [], info: null }
    const { data: candidatePeriods, error: candidatesError } = await supabase
      .from('fiscal_periods')
      .select('id, period_start, period_end')
      .eq('company_id', companyId)
      .lte('period_start', shiftedTo)
      .gte('period_end', shiftedFrom)
      .order('period_start', { ascending: true })
    if (candidatesError) throw dbError(candidatesError, 'resultatrapport: comparison periods read failed')

    const parts = (candidatePeriods ?? [])
      .map((p) => ({
        id: p.id,
        from: shiftedFrom > p.period_start ? shiftedFrom : p.period_start,
        to: shiftedTo < p.period_end ? shiftedTo : p.period_end,
      }))
      .filter((part) => part.from <= part.to)
    if (parts.length === 0) return { rows: [], info: null }
    // Each covering period's slice is read at once, merged in period order.
    const tbParts = await Promise.all(
      parts.map((part) =>
        generateTrialBalance(supabase, companyId, part.id, {
          closingEntry: 'exclude-all-year-end',
          fromDate: part.from,
          toDate: part.to,
          dimensions: options?.dimensions,
        }),
      ),
    )
    const merged = new Map<string, TrialBalanceRow>()
    for (const tbPart of tbParts) {
      for (const row of tbPart.rows) {
        const existing = merged.get(row.account_number)
        if (!existing) {
          merged.set(row.account_number, { ...row })
        } else {
          existing.period_debit = roundOre(existing.period_debit + row.period_debit)
          existing.period_credit = roundOre(existing.period_credit + row.period_credit)
        }
      }
    }
    return { rows: [...merged.values()], info: { start: shiftedFrom, end: shiftedTo } }
  }

  // Reconciliation aid for the header: which vouchers are actually in here.
  // Scoped to the reported window, so a Q1 report says something true about Q1.
  // Dimension filter: skipped entirely. The report already discloses that it is
  // partial, and an unfiltered voucher range next to a filtered result invites
  // exactly the wrong conclusion during avstämning.
  // Best-effort: a header nicety never breaks the report.
  const readLatestVouchers = async (): Promise<LatestVoucherPerSeries[]> => {
    if (options?.dimensions) return []
    try {
      return await getLatestPostedVouchers(supabase, companyId, fiscalPeriodId, {
        fromDate: effectiveFromDate,
        toDate: effectiveToDate,
      })
    } catch {
      // Best-effort header line only.
      return []
    }
  }

  // Every read below depends only on the period: one round of reads, not
  // four in a row (the report page waits on all of them).
  const [windowRows, prior, budget, latestVouchers] = await Promise.all([
    resultatrapportWindowRows(supabase, companyId, fiscalPeriodId, {
      fromDate: options?.fromDate,
      toDate: options?.toDate,
      dimensions: options?.dimensions,
    }),
    readPrior(),
    options?.budgetId
      ? loadReportBudget(supabase, companyId, {
          budgetId: options.budgetId,
          fiscalPeriodId,
          period: { start: period.period_start, end: period.period_end },
          window: { from: effectiveFromDate, to: effectiveToDate },
          dimensions: options.dimensions,
        })
      : Promise.resolve(null),
    readLatestVouchers(),
  ])
  const currentRows = resultatrapportPnlRows(windowRows)
  const priorRows = resultatrapportPnlRows(prior.rows)
  const priorPeriodInfo = prior.info

  const priorByAccount = new Map<string, TrialBalanceRow>()
  for (const r of priorRows) priorByAccount.set(r.account_number, r)

  const appliedBudget = budget?.info.applied ? budget : null
  const groups = buildGroups(currentRows, priorByAccount, appliedBudget)
  const resultAfterFinancial = resultAfterFinancialLine(groups, appliedBudget !== null)

  const netResultCurrent = sumNet(currentRows)
  const netResultPrior = sumNet(priorRows)
  const internalCurrent = internalAccountingNet(windowRows, signedAmount)
  const internalPrior = internalAccountingNet(prior.rows, signedAmount)

  return {
    groups,
    ...(resultAfterFinancial ? { result_after_financial: resultAfterFinancial } : {}),
    net_result_current: roundOre(netResultCurrent),
    net_result_prior: roundOre(netResultPrior),
    ...(isZeroOre(internalCurrent) && isZeroOre(internalPrior) ? {} : {
      internal_accounting: {
        current: internalCurrent,
        prior: internalPrior,
        result_current: roundOre(netResultCurrent + internalCurrent),
        result_prior: roundOre(netResultPrior + internalPrior),
      },
    }),
    period: { start: effectiveFromDate, end: effectiveToDate },
    prior_period: priorPeriodInfo,
    ...(latestVouchers.length > 0 ? { latest_vouchers: latestVouchers } : {}),
    ...(budget ? { budget: budget.info } : {}),
    ...(budget?.info.applied
      ? { net_result_budget: comparison(sumBudget(budget), netResultCurrent) }
      : {}),
  }
}

/** Budget, deviation and deviation % for one figure (both in the report's sign). */
function comparison(budget: number, actual: number): BudgetComparison {
  const f = figures(budget, actual)
  return { budget: f.budget, deviation: f.deviation, deviation_percent: f.deviation_percent }
}

function sumBudget(budget: LoadedReportBudget): number {
  return [...budget.byAccount.values()].reduce((s, v) => s + v, 0)
}

/**
 * The report's current-window rows: the trial-balance row of every class 3-8
 * account for [fromDate, toDate] (default: the whole period), read with
 * signedAmount below. Exported for the dimension P&L (dimension-pnl.ts),
 * whose Totalt column must be exactly this report for the same window. The
 * two used to restate these choices separately and drifted apart when this
 * report moved from closing to window amounts; now there is one definition.
 */
export async function resultatrapportRows(
  ...args: Parameters<typeof resultatrapportWindowRows>
): Promise<TrialBalanceRow[]> {
  return resultatrapportPnlRows(await resultatrapportWindowRows(...args))
}

/**
 * The trial balance of the report's window, every account of it: class 9 sits
 * outside the report's rows (resultatrapportPnlRows) and is read beside them.
 */
export async function resultatrapportWindowRows(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  options?: {
    fromDate?: string
    toDate?: string
    dimensions?: DimensionSelection
    /** The company's chart, already read: several windows of one report share one read. */
    chart?: TrialBalanceOptions['chart']
  }
): Promise<TrialBalanceRow[]> {
  // Exclude year-end closing entries. Without this a closed year reads ZERO on
  // every line: the resultatavslut posts the mirror image of each P&L account
  // into 2099 inside the same period, so the period movements this report sums
  // net out exactly.
  //
  // 'exclude-all-year-end', NOT 'exclude-final', so this report keeps showing
  // the same profit as the formal Resultaträkning. Moving
  // generateIncomeStatement to 'exclude-final' is Stage 2 of #1051 and
  // deliberately deferred: see DECISIONS.md archive 2026-07-29. When that lands, this call
  // site moves with it.
  const tb = await generateTrialBalance(supabase, companyId, fiscalPeriodId, {
    closingEntry: 'exclude-all-year-end',
    fromDate: options?.fromDate,
    toDate: options?.toDate,
    dimensions: options?.dimensions,
    ...(options?.chart ? { chart: options.chart } : {}),
  })
  return tb.rows
}

/**
 * The report's result for the window as the balance side reads it: Beräknat
 * resultat, and what class 9 holds.
 */
export async function resultatrapportResultWithInternalAccounting(
  ...args: Parameters<typeof resultatrapportWindowRows>
): Promise<number> {
  const rows = await resultatrapportWindowRows(...args)
  return roundOre(resultatrapportNetResult(resultatrapportPnlRows(rows)) + internalAccountingNet(rows, signedAmount))
}

/** The accounts the report lists, classes 3-8. */
export function resultatrapportPnlRows(rows: TrialBalanceRow[]): TrialBalanceRow[] {
  return rows.filter((r) => r.account_class >= 3 && r.account_class <= 8)
}

/**
 * Sign convention: revenue (class 3) has credit normal balance, expenses
 * (class 4-7) have debit. We render every line as `credit - debit` so that
 * revenue is positive, expenses are negative, and a positive net result
 * means profit. This matches how Fortnox and Visma present a Resultatrapport.
 *
 * Window activity (`period_*`), not `closing_*`: when fromDate > period_start
 * the trial balance rolls pre-window activity into the opening columns, so
 * `closing_*` on a P&L account would silently report year-to-date amounts in
 * a month/quarter window. In the full-period case P&L accounts carry no
 * opening balance, so period_* equals closing_* and nothing changes there.
 */
export function signedAmount(row: TrialBalanceRow): number {
  return row.period_credit - row.period_debit
}

/**
 * `2026-03-15` -> `2025-03-15`; leap day clamps to the target month's last
 * day (`2028-02-29` -> `2027-02-28`). String math on the ISO parts: no Date
 * object, no timezone edge.
 */
export function shiftDateOneYearBack(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const year = y - 1
  const daysInMonth = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  const day = Math.min(d, daysInMonth[m - 1])
  return `${year}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function sumNet(rows: TrialBalanceRow[]): number {
  return rows.reduce((sum, r) => sum + signedAmount(r), 0)
}

/** Beräknat resultat of a set of the report's rows (resultatrapportRows): the sum of every row, in the report's sign. */
export function resultatrapportNetResult(rows: TrialBalanceRow[]): number {
  return roundOre(sumNet(rows))
}

/** One window of the report laid out by alignedResultatrapportWindows. */
export interface AlignedResultatrapportWindow {
  groups: ResultatrapportGroup[]
  result_after_financial: NonNullable<ResultatrapportReport['result_after_financial']> | null
  net_result: number
}

/**
 * The report's groups, sums and result lines for several windows at once
 * (each window's rows from resultatrapportRows), laid out alike: an account
 * with an amount in any window is a row in every window, 0 where it has none,
 * so the windows line up row by row and sum by sum. The per-month view reads
 * its month columns and its year column here, so each column is built by this
 * report's own grouping, class-8 blocks and Resultat efter finansiella poster,
 * and an account whose months net to zero over the year still shows the
 * months it moved in.
 */
export function alignedResultatrapportWindows(windows: TrialBalanceRow[][]): AlignedResultatrapportWindow[] {
  // The accounts the report lists in at least one window, by its own rule.
  const listed = new Map<string, { name: string; class: number }>()
  for (const rows of windows) {
    for (const group of buildGroups(rows, new Map(), null)) {
      for (const row of group.rows) listed.set(row.account_number, { name: row.account_name, class: group.class })
    }
  }
  return windows.map((rows) => {
    const groups = buildGroups(rows, new Map(), null, listed)
    return {
      groups,
      result_after_financial: resultAfterFinancialLine(groups, false) ?? null,
      net_result: resultatrapportNetResult(rows),
    }
  })
}

function buildGroups(
  currentRows: TrialBalanceRow[],
  priorByAccount: Map<string, TrialBalanceRow>,
  budget: LoadedReportBudget | null,
  /** Accounts listed even where every figure is 0 (alignedResultatrapportWindows). */
  alwaysListed?: ReadonlyMap<string, { name: string; class: number }>,
): ResultatrapportGroup[] {
  const accountIndex = new Map<string, { name: string; class: number }>()
  for (const r of currentRows) {
    accountIndex.set(r.account_number, { name: r.account_name, class: r.account_class })
  }
  for (const [account, info] of alwaysListed ?? []) {
    if (!accountIndex.has(account)) accountIndex.set(account, info)
  }
  for (const r of priorByAccount.values()) {
    if (!accountIndex.has(r.account_number)) {
      accountIndex.set(r.account_number, { name: r.account_name, class: r.account_class })
    }
  }
  // An account budgeted but not booked is a row too: its whole budget is the
  // deviation, and leaving it out would hide exactly the shortfall.
  for (const account of budget?.byAccount.keys() ?? []) {
    if (!accountIndex.has(account)) {
      accountIndex.set(account, { name: budget!.accountNames.get(account) ?? '', class: Number(account[0]) })
    }
  }

  const currentByAccount = new Map<string, TrialBalanceRow>()
  for (const r of currentRows) currentByAccount.set(r.account_number, r)

  const groups: ResultatrapportGroup[] = []
  for (const klass of [3, 4, 5, 6, 7, 8] as const) {
    const accountsInClass = [...accountIndex.entries()]
      .filter(([, info]) => info.class === klass)
      .map(([account_number, info]) => ({ account_number, name: info.name }))
      .sort((a, b) => a.account_number.localeCompare(b.account_number))

    const rows: ResultatrapportRow[] = []
    let subtotalCurrent = 0
    let subtotalPrior = 0
    let subtotalBudget = 0
    for (const { account_number, name } of accountsInClass) {
      const cur = currentByAccount.get(account_number)
      const pr = priorByAccount.get(account_number)
      const currentAmount = cur ? signedAmount(cur) : 0
      const priorAmount = pr ? signedAmount(pr) : 0
      const budgetAmount = budget?.byAccount.get(account_number) ?? 0
      if (
        !alwaysListed?.has(account_number) &&
        Math.abs(currentAmount) < 0.005 && Math.abs(priorAmount) < 0.005 && Math.abs(budgetAmount) < 0.005
      ) continue
      rows.push({
        account_number,
        account_name: name,
        current_period: roundOre(currentAmount),
        prior_period: roundOre(priorAmount),
        ...(budget ? { budget: comparison(budgetAmount, currentAmount) } : {}),
      })
      subtotalCurrent += currentAmount
      subtotalPrior += priorAmount
      subtotalBudget += budgetAmount
    }

    if (rows.length === 0) continue

    groups.push({
      class: klass,
      class_label: CLASS_LABELS[klass],
      rows,
      subtotal_current: roundOre(subtotalCurrent),
      subtotal_prior: roundOre(subtotalPrior),
      ...(budget ? { subtotal_budget: comparison(subtotalBudget, subtotalCurrent) } : {}),
      ...(klass === 8 ? { subgroups: class8Subgroups(rows, budget !== null) } : {}),
    })
  }

  return groups
}

/** Class 8's rows in the resultaträkning's blocks, each summed as the class is. */
function class8Subgroups(rows: ResultatrapportRow[], withBudget: boolean): ResultatrapportSubgroup[] {
  return splitClass8(rows, (row) => row.account_number).map(({ group, items }) => {
    const current = items.reduce((sum, row) => sum + row.current_period, 0)
    return {
      key: group.key,
      label: group.heading,
      total_label: group.totalLabel,
      above_result_after_financial: group.aboveResultAfterFinancial,
      rows: items,
      subtotal_current: roundOre(current),
      subtotal_prior: roundOre(items.reduce((sum, row) => sum + row.prior_period, 0)),
      ...(withBudget
        ? { subtotal_budget: comparison(items.reduce((sum, row) => sum + (row.budget?.budget ?? 0), 0), current) }
        : {}),
    }
  })
}

/**
 * Resultat efter finansiella poster: classes 3-7 and the class-8 blocks above
 * that line. Null when class 8 has none, as the resultaträkning prints no such
 * line then.
 */
function resultAfterFinancialLine(
  groups: ResultatrapportGroup[],
  withBudget: boolean,
): ResultatrapportReport['result_after_financial'] | null {
  const above = groups.find((g) => g.class === 8)?.subgroups?.filter((s) => s.above_result_after_financial) ?? []
  if (above.length === 0) return null
  const parts = [...groups.filter((g) => g.class < 8), ...above]
  const current = parts.reduce((sum, part) => sum + part.subtotal_current, 0)
  return {
    label: RESULT_AFTER_FINANCIAL_LABEL,
    current: roundOre(current),
    prior: roundOre(parts.reduce((sum, part) => sum + part.subtotal_prior, 0)),
    ...(withBudget
      ? { budget: comparison(parts.reduce((sum, part) => sum + (part.subtotal_budget?.budget ?? 0), 0), current) }
      : {}),
  }
}

