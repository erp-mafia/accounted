/**
 * The löneunderlag for K10 from the payroll in Accounted: the kontant
 * bruttolön paid in a calendar year (IL 57:17 as amended: cash pay to the
 * employees the year before the inkomstår; benefits and expense
 * reimbursements are not cash pay).
 *
 * Per payslip the figure is salary_run_employees.gross_salary, the same
 * figure the AGI declares as kontant ersättning (FK011). A run counts when
 * its pay is authorised (approved, paid or booked, as the payslip's
 * year-to-date) and its betalningsdag is in the year; a corrected run is
 * replaced by its correction. Left out: payslips calculated with F-skatt
 * (pay to somebody who is no employee; isFSkattPayslip, so the pay from an
 * employment keeps counting when the person later invoices with F-skatt),
 * board members, and payslips taken out of the AGI. A board
 * member's pay is styrelsearvode (the payroll books it on 7240), which is no
 * löneunderlag (Skatteverket, Beräkna ditt gränsbelopp, Löneunderlaget: "Du
 * får däremot inte räkna med till exempel: förmåner, skattefri
 * bilersättning, skattefri kostnadsersättning, styrelsearvode, pension,
 * ersättningar som täcks av statligt bidrag") and so no own cash pay for the
 * 50 times cap either (IL 57:16 third paragraph counts the pay of 17 § first
 * paragraph); it is kept apart in `board_fees`. A cutover opening balance
 * (pay from an earlier program) dated in the year adds its year-to-date
 * gross. It has no payslip to read, so it is left out when the employee card
 * says F-skatt. The tax withheld from it could not say more: one sum can hold
 * pay from an employment and pay with F-skatt both.
 *
 * The pay is also kept per betalningsdag (`payments`), so the pay paid
 * from a day on can be read (payrollPaidFrom): IL 57:16 a counts only the
 * pay paid while a share was owned. An opening balance is spread evenly
 * over the days from 1 January to its cutover date.
 *
 * Read straight from the payroll tables, whether or not the payroll package
 * is on. The one thing taken from the payroll module is its own answer to
 * whether a payslip was calculated with F-skatt.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { daysBetweenIso } from '@/lib/dates/iso'
import { multiplyDivideOre, roundOre } from '@/lib/money'
import { isFSkattPayslip } from '@/lib/salary/declared-avgifter'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/** Run statuses whose pay counts (lib/salary/ytd.ts YTD_COUNTED_STATUSES). */
const COUNTED_RUN_STATUSES = ['approved', 'paid', 'booked'] as const

export interface PayrollEmployeePay {
  employee_id: string
  name: string
  amount: number
}

export interface PayrollPayment {
  /** The run's betalningsdag. */
  date: string
  amount: number
}

export interface PayrollYear {
  year: number
  total: number
  runs: number
  /** Year-to-date gross from cutover opening balances dated in the year. */
  opening_balance_amount: number
  employees: PayrollEmployeePay[]
  /** Pay to board members through the payroll: styrelsearvode, left out of everything above. */
  board_fees: PayrollEmployeePay[]
  /** The counted pay per run, by betalningsdag. */
  payments: PayrollPayment[]
  /** The counted year-to-date gross of each cutover opening balance, by its cutover date. */
  opening_balances: PayrollPayment[]
}

export async function loadPayrollCashPay(supabase: SupabaseClient, companyId: string, year: number): Promise<PayrollYear> {
  const from = `${year}-01-01`
  const to = `${year}-12-31`
  const runs = (await fetchAllRows(({ from: start, to: end }) =>
    supabase
      .from('salary_runs')
      .select('id, payment_date, status')
      .eq('company_id', companyId)
      .in('status', [...COUNTED_RUN_STATUSES])
      .gte('payment_date', from)
      .lte('payment_date', to)
      .order('id')
      .range(start, end),
  )) as Array<{ id: string; payment_date: string; status: string }>

  const byEmployee = new Map<string, number>()
  const runDate = new Map(runs.map((r) => [r.id, r.payment_date]))
  const slipsByRun: Array<{ date: string; employee_id: string; amount: number }> = []
  if (runs.length > 0) {
    const slips = (await fetchAllRows(({ from: start, to: end }) =>
      supabase
        .from('salary_run_employees')
        .select('id, salary_run_id, employee_id, gross_salary, avgifter_basis, avgifter_category, removed_from_agi')
        .eq('company_id', companyId)
        .in('salary_run_id', runs.map((r) => r.id))
        .order('id')
        .range(start, end),
    )) as Array<{
      id: string
      salary_run_id: string
      employee_id: string
      gross_salary: number | string
      avgifter_basis: number | null
      avgifter_category: string | null
      removed_from_agi: boolean | null
    }>
    for (const s of slips) {
      if (s.removed_from_agi || isFSkattPayslip(s)) continue
      byEmployee.set(s.employee_id, roundOre((byEmployee.get(s.employee_id) ?? 0) + Number(s.gross_salary || 0)))
      slipsByRun.push({ date: runDate.get(s.salary_run_id) ?? from, employee_id: s.employee_id, amount: Number(s.gross_salary || 0) })
    }
  }

  const opening = (await fetchAllRows(({ from: start, to: end }) =>
    supabase
      .from('employee_opening_balances')
      .select('id, employee_id, cutover_date, ytd_gross')
      .eq('company_id', companyId)
      .gte('cutover_date', from)
      .lte('cutover_date', to)
      .order('id')
      .range(start, end),
  )) as Array<{ id: string; employee_id: string; cutover_date: string; ytd_gross: number | string }>

  const ids = [...new Set([...byEmployee.keys(), ...opening.map((o) => o.employee_id)])]
  type Person = { first_name: string; last_name: string; f_skatt_status: string | null; employment_type: string | null }
  const people = new Map<string, Person>()
  if (ids.length > 0) {
    const { data, error } = await supabase.from('employees').select('id, first_name, last_name, f_skatt_status, employment_type').eq('company_id', companyId).in('id', ids)
    if (error) throw new Error(`employees read failed: ${error.message}`)
    for (const e of (data ?? []) as Array<Person & { id: string }>) people.set(e.id, e)
  }

  let openingAmount = 0
  const openingRows: Array<{ date: string; employee_id: string; amount: number }> = []
  for (const o of opening) {
    const gross = Number(o.ytd_gross || 0)
    if (gross <= 0 || people.get(o.employee_id)?.f_skatt_status === 'f_skatt') continue
    openingAmount = roundOre(openingAmount + gross)
    byEmployee.set(o.employee_id, roundOre((byEmployee.get(o.employee_id) ?? 0) + gross))
    openingRows.push({ date: o.cutover_date, employee_id: o.employee_id, amount: gross })
  }

  const employees: PayrollEmployeePay[] = []
  const boardFees: PayrollEmployeePay[] = []
  for (const [employeeId, amount] of byEmployee) {
    const person = people.get(employeeId)
    if (amount <= 0) continue
    const pay = { employee_id: employeeId, name: person ? `${person.first_name} ${person.last_name}`.trim() : '', amount }
    if (person?.employment_type === 'board_member') boardFees.push(pay)
    else employees.push(pay)
  }
  const byPay = (a: PayrollEmployeePay, b: PayrollEmployeePay) => b.amount - a.amount || a.name.localeCompare(b.name, 'sv')
  employees.sort(byPay)
  boardFees.sort(byPay)
  const counted = new Set(employees.map((e) => e.employee_id))
  const perDay = (rows: ReadonlyArray<{ date: string; employee_id: string; amount: number }>): PayrollPayment[] => {
    const byDay = new Map<string, number>()
    for (const r of rows) if (counted.has(r.employee_id)) byDay.set(r.date, roundOre((byDay.get(r.date) ?? 0) + r.amount))
    return [...byDay.entries()].map(([date, amount]) => ({ date, amount })).sort((a, b) => a.date.localeCompare(b.date))
  }
  return {
    year,
    total: roundOre(employees.reduce((n, e) => n + e.amount, 0)),
    runs: runs.length,
    opening_balance_amount: openingAmount,
    employees,
    board_fees: boardFees,
    payments: perDay(slipsByRun),
    opening_balances: perDay(openingRows),
  }
}

/**
 * The pay of the year paid on or after `from` (IL 57:16 a): the runs with a
 * betalningsdag from that day, and the part of each opening balance that
 * falls from that day to its cutover date, spread evenly over its days.
 * The whole year's pay when `from` is 1 January or earlier.
 */
export function payrollPaidFrom(payroll: Pick<PayrollYear, 'year' | 'total' | 'payments' | 'opening_balances'>, from: string): number {
  const yearStart = `${payroll.year}-01-01`
  if (from <= yearStart) return payroll.total
  let sum = 0
  for (const p of payroll.payments) if (p.date >= from) sum += p.amount
  for (const o of payroll.opening_balances) {
    if (o.date < from) continue
    sum += (o.amount * (daysBetweenIso(from, o.date) + 1)) / (daysBetweenIso(yearStart, o.date) + 1)
  }
  return roundOre(Math.min(payroll.total, Math.max(0, sum)))
}

/** An amount paid evenly over the year, from `from` to 31 December: for a löneunderlag entered by hand. */
export function evenlyPaidFrom(amount: number, year: number, from: string): number {
  const yearStart = `${year}-01-01`
  if (from <= yearStart) return roundOre(amount)
  const yearEnd = `${year}-12-31`
  if (from > yearEnd) return 0
  return multiplyDivideOre(amount, daysBetweenIso(from, yearEnd) + 1, daysBetweenIso(yearStart, yearEnd) + 1)
}

/** Case- and space-insensitive name key for matching an employee to a register person. */
export function nameKey(name: string): string {
  return name.normalize('NFC').toLocaleLowerCase('sv-SE').replace(/\s+/g, ' ').trim()
}

/** The payroll pay of the employees whose name is the person's: the owner's own cash pay. */
export function ownPayFromPayroll(payroll: PayrollYear, personName: string): { amount: number; employees: PayrollEmployeePay[] } {
  const key = nameKey(personName)
  const matched = key ? payroll.employees.filter((e) => nameKey(e.name) === key) : []
  return { amount: roundOre(matched.reduce((n, e) => n + e.amount, 0)), employees: matched }
}

/** The styrelsearvode paid through the payroll to the board members whose name is the person's. */
export function boardFeesFromPayroll(payroll: Pick<PayrollYear, 'board_fees'>, personName: string): number {
  const key = nameKey(personName)
  return key ? roundOre(payroll.board_fees.filter((e) => nameKey(e.name) === key).reduce((n, e) => n + e.amount, 0)) : 0
}
