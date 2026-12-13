import type { SupabaseClient } from '@supabase/supabase-js'
import { baseSalaryLineType, payslipLineFlags } from '@/lib/salary/line-item-roles'
import { calculationClearedColumn } from '@/lib/salary/invalidate-calculation'
import { whileRunOpen, type HoldWrite } from '@/lib/salary/open-run'

const BASE_LINE_TYPES = ['monthly_salary', 'hourly_salary'] as const

/**
 * The monthly salary a run row starts from: the employee's for monthly pay,
 * none for hourly pay. Hourly gross is timlön x hours, so a monthly figure
 * still stored on an hourly employee (left from before a switch to timlön)
 * is never priced; copied onto the run row it only showed up as this run's
 * "Månadslön" next to colleagues paid the same timlön (crm#1337).
 */
export function runMonthlySalaryFor(employee: { salary_type: string; monthly_salary: number | null }): number {
  return employee.salary_type === 'monthly' ? employee.monthly_salary || 0 : 0
}

/**
 * Bring a DRAFT run row in line with the employee's current pay type.
 *
 * salary_run_employees.salary_type is a snapshot taken when the employee
 * joined the run. The calculation prices the employee's live salary_type, so
 * after an employee moved between hourly and monthly pay the snapshot (and
 * the Grundlön/Timlön display line seeded with it) went stale, and the
 * per-run salary command refused the field that matched the employee's real
 * pay type (agent feedback seq 869949). This swaps the base display line and
 * then rewrites the snapshot; the caller prices the new line (the engine
 * never reads it: gross comes from monthly_salary or rate x hours).
 *
 * The row's monthly salary is rewritten with the pay type (crm#1337): a row
 * that was hourly never had a monthly salary of its own (the per-run salary
 * command refreshes the pay type before it writes one), so a switch to
 * monthly pay takes the employee's, and a switch to hourly pay clears it.
 * Kept, the old figure priced a 0 kr Grundlön (or a salary from before the
 * last switch) without a word.
 *
 * Order is chosen so a failure part-way leaves a state the next call
 * repairs: the new line is inserted only if the row has none of that type,
 * the old line is deleted only after the new one exists, and the snapshot
 * is written last, so a row whose snapshot still differs is retried in
 * full and never ends up with no base line or with two.
 *
 * Draft runs only: an approved or booked run keeps the pay type it was
 * calculated and posted with.
 */
export async function refreshRunEmployeeSalaryType(
  supabase: SupabaseClient,
  args: SwapBaseSalaryLineArgs & {
    /** The row's monthly salary under the new pay type (runMonthlySalaryFor). */
    monthlySalary: number
  },
): Promise<{ error: { message: string; code?: string } | null }> {
  const swapped = await swapBaseSalaryLine(supabase, args)
  if (swapped.error) return swapped

  const { error: snapError } = await whileRunOpen(
    supabase
      .from('salary_run_employees')
      // The row's calculation goes with its pay type, in the same statement.
      .update({ salary_type: args.salaryType, monthly_salary: args.monthlySalary, ...calculationClearedColumn() })
      .eq('id', args.salaryRunEmployeeId)
      .eq('company_id', args.companyId),
  )
  return { error: snapError }
}

interface SwapBaseSalaryLineArgs {
  companyId: string
  salaryRunEmployeeId: string
  salaryType: string
  /** Initial figures for the new display line. */
  amount: number
  quantity: number | null
  unitPrice: number | null
}

/**
 * The line half of refreshRunEmployeeSalaryType: the Grundlön/Timlön display
 * line swapped to the new pay type, the snapshot left to the caller. The
 * calculation writes the snapshot itself, in the one write that holds to the
 * row as the calculation read it (run-calculation.ts, step 9e): a write of
 * its own before that would move the row and refuse its own save.
 */
export async function swapBaseSalaryLine(
  supabase: SupabaseClient,
  args: SwapBaseSalaryLineArgs,
  /** A door's writes are held to the run being before approval; the calculation's to its own save. */
  holdWrite: HoldWrite = whileRunOpen,
): Promise<{ error: { message: string; code?: string } | null }> {
  const lineType = baseSalaryLineType(args.salaryType)

  const { data: existing, error: readError } = await supabase
    .from('salary_line_items')
    .select('id, item_type')
    .eq('salary_run_employee_id', args.salaryRunEmployeeId)
    .eq('company_id', args.companyId)
    .in('item_type', BASE_LINE_TYPES)
  if (readError) return { error: readError }

  const hasNewLine = ((existing ?? []) as Array<{ item_type: string }>).some((l) => l.item_type === lineType)
  if (!hasNewLine) {
    const { error: insError } = await holdWrite(
      supabase.from('salary_line_items').insert({
        salary_run_employee_id: args.salaryRunEmployeeId,
        company_id: args.companyId,
        item_type: lineType,
        description: args.salaryType === 'monthly' ? 'Grundlön' : 'Timlön',
        quantity: args.quantity,
        unit_price: args.unitPrice,
        amount: args.amount,
        ...payslipLineFlags(lineType),
        account_number: null,
        sort_order: 0,
      }),
    )
    if (insError) return { error: insError }
  }

  const { error: delError } = await holdWrite(
    supabase
      .from('salary_line_items')
      .delete()
      .eq('salary_run_employee_id', args.salaryRunEmployeeId)
      .eq('company_id', args.companyId)
      .in('item_type', BASE_LINE_TYPES.filter((t) => t !== lineType)),
  )
  return { error: delError }
}
