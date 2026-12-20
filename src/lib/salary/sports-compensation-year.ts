/**
 * What an employee has been paid in a calendar year, for the limit of
 * idrottsersättning (sports-compensation.ts), and who is paid it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { SPORTS_COMPENSATION_CATEGORY } from './sports-compensation'
import { YTD_COUNTED_STATUSES, loadOpeningBalances, type OpeningBalanceRow } from './ytd'

interface PaidRow {
  employee_id: string
  taxable_income: number | null
  avgifter_category: string | null
  avgifter_basis_override: number | null
  salary_run_id: string
  salary_run: { period_year: number; period_month: number }
}

export interface SportsCompensationYear {
  /** Everything paid in the year outside this run. */
  paid: number
  /** The part of it that was paid without avgifter (paidWithoutAvgifter). */
  exempt: number
}

/**
 * A payslip declared as not avgiftspliktig: calculated as idrottsersättning,
 * or its avgiftsunderlag adjusted to 0 kr by hand, which is how
 * idrottsersättning was paid before the tick existed. F-skatt ('exempt') is
 * another rule.
 */
function paidWithoutAvgifter(row: PaidRow): boolean {
  if (row.avgifter_category === SPORTS_COMPENSATION_CATEGORY) return true
  return row.avgifter_category !== 'exempt' && row.avgifter_basis_override != null && Number(row.avgifter_basis_override) === 0
}

/**
 * What an employee has been paid in the calendar year outside this run: every
 * approved, paid or booked run with its payment date in the year, plus the
 * opening balance (its gross pay) of a company that changed payroll system
 * during it. Counted on the payment date, the day the pay is income (not the
 * pay period): the December salary paid in January belongs to the new year.
 * Pay and taxable benefits, so a benefit counts toward the limit too (SAL 2
 * kap. 10 §: löner, arvoden, förmåner och andra ersättningar för arbete).
 *
 * Answers only for those it can matter to: the employees paid
 * idrottsersättning in this run (`currentIds`), and those who were paid without
 * avgifter earlier in the year (paidWithoutAvgifter). The avgifter on the earlier pay fall due when
 * the year reaches the limit, whatever the tick says by then (SAL 2 kap. 24 §).
 */
export async function sportsCompensationYearPay(
  supabase: SupabaseClient,
  args: {
    companyId: string
    /** Everyone in the run, or only `currentIds` where the legal form never pays idrottsersättning. */
    employeeIds: string[]
    /** Those whose payslip in this run is idrottsersättning. */
    currentIds: string[]
    paymentDate: string
    /** The run being calculated or reviewed, and the run it corrects. */
    excludeRunIds: string[]
    openingRows?: OpeningBalanceRow[]
  },
): Promise<Map<string, SportsCompensationYear>> {
  const years = new Map<string, SportsCompensationYear>()
  if (args.employeeIds.length === 0) return years
  const year = Number(args.paymentDate.slice(0, 4))
  const excluded = new Set(args.excludeRunIds)

  const paidRows = async (employeeIds: string[], onlyWithoutAvgifter = false) => {
    const rows = (await fetchAllRows(({ from, to }) => {
      const query = supabase
        .from('salary_run_employees')
        .select(
          'employee_id, taxable_income, avgifter_category, avgifter_basis_override, salary_run_id, salary_run:salary_runs!inner(period_year, period_month, payment_date, status)',
        )
        .eq('company_id', args.companyId)
        .in('employee_id', employeeIds)
        .in('salary_run.status', YTD_COUNTED_STATUSES)
        .gte('salary_run.payment_date', `${year}-01-01`)
        .lte('salary_run.payment_date', `${year}-12-31`)
      return (
        onlyWithoutAvgifter
          ? query.or(`avgifter_category.eq.${SPORTS_COMPENSATION_CATEGORY},avgifter_basis_override.eq.0`)
          : query
      )
        .order('id')
        .range(from, to)
    })) as unknown as PaidRow[]
    return rows.filter((row) => !excluded.has(row.salary_run_id))
  }

  const earlier = (await paidRows(args.employeeIds, true)).filter(paidWithoutAvgifter)
  const ids = [...new Set([...args.currentIds, ...earlier.map((row) => row.employee_id)])]
  if (ids.length === 0) return years

  const openings = args.openingRows ?? (await loadOpeningBalances(supabase, args.companyId, ids))
  const opening = new Map(
    openings.filter((row) => Number(row.cutover_date.slice(0, 4)) === year).map((row) => [row.employee_id, row]),
  )
  for (const id of ids) years.set(id, { paid: roundOre(Number(opening.get(id)?.ytd_gross) || 0), exempt: 0 })

  for (const row of await paidRows(ids)) {
    // The opening balance already holds the months before the cutover (ytd.ts).
    const cutover = opening.get(row.employee_id)?.cutover_date
    const { period_year, period_month } = row.salary_run
    if (cutover && `${period_year}-${String(period_month).padStart(2, '0')}` < cutover.slice(0, 7)) continue
    const sum = years.get(row.employee_id)!
    const amount = Number(row.taxable_income) || 0
    sum.paid = roundOre(sum.paid + amount)
    if (paidWithoutAvgifter(row)) sum.exempt = roundOre(sum.exempt + amount)
  }
  return years
}

/**
 * The company's employees paid idrottsersättning today, for the avgifter on
 * their semesterlöneskuld. Empty in the minutes between a deploy and its
 * migration (42703), when nobody can be ticked yet.
 */
export async function sportsCompensationEmployeeIds(supabase: SupabaseClient, companyId: string): Promise<Set<string>> {
  try {
    const rows = await fetchAllRows<{ id: string; sports_compensation: boolean }>(({ from, to }) =>
      supabase
        .from('employees')
        .select('id, sports_compensation')
        .eq('company_id', companyId)
        .eq('sports_compensation', true)
        .order('id')
        .range(from, to),
    )
    return new Set(rows.filter((row) => row.sports_compensation === true).map((row) => row.id))
  } catch (err) {
    if ((err as { code?: string }).code === '42703') return new Set()
    throw err
  }
}
