import type { SupabaseClient } from '@supabase/supabase-js'
import { isCalculatedLine } from '@/lib/salary/calculated-line-items'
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
 * repairs: the old line is deleted first, the new line is inserted only if
 * the row has none of that type, and the snapshot is written last, so a row
 * whose snapshot still differs is retried in full. A failure between the two
 * line writes leaves no base line, which the next call fills, and never the
 * new type's line beside the old one: that pair is how a row typed as pay on
 * top under the old pay type looks (rowsTheSwapTakesOver).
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

  // The row's calculation goes with its pay type, in the same statement.
  const { error: snapError } = await whileRunOpen(
    supabase
      .from('salary_run_employees')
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

  const { error: delError } = await holdWrite(
    supabase
      .from('salary_line_items')
      .delete()
      .eq('salary_run_employee_id', args.salaryRunEmployeeId)
      .eq('company_id', args.companyId)
      .in('item_type', BASE_LINE_TYPES.filter((t) => t !== lineType)),
  )
  if (delError) return { error: delError }

  const hasNewLine = ((existing ?? []) as Array<{ item_type: string }>).some((l) => l.item_type === lineType)
  if (hasNewLine) return { error: null }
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
  return { error: insError }
}

/** A payslip row as the pay-type swap judges it: its type and provenance. */
export interface SwappedPayslipRow {
  item_type?: unknown
  description?: unknown
  calculation_source?: unknown
  source_benefit_id?: unknown
  source_recurring_line_id?: unknown
  source_pay_input_id?: unknown
}

/**
 * The rows the swap would take over as the payslip's new Grundlön or Timlön
 * display: typed by hand as pay on top while the payslip had the other pay
 * type (a Timlön row, mertid, on a monthly payslip; a Grundlön row on an
 * hourly one). After the swap the calculation reads such a row as the
 * display of Step 1 and never pays it (line-item-roles.ts
 * isBaseSalaryDisplayLine): it would be dropped, written over with the base
 * pay, or printed and never paid. So the two doors that swap a payslip, the
 * calculation and the per-run salary command, refuse while one is there, as
 * a pay input of that kind stops the calculation (pay-inputs.ts).
 *
 * Empty when the run row already has the employee's pay type, and once the
 * old display row is gone: the swap has begun, and a row of the new type is
 * the display it inserted. The doors that add a row refuse the display's
 * type from the moment the employee's pay type changes (payslip-lines.ts),
 * so a row of the new type beside the old display was typed before it.
 */
export function rowsTheSwapTakesOver<T extends SwappedPayslipRow>(
  lines: readonly T[],
  runSalaryType: string | null | undefined,
  employeeSalaryType: string | null | undefined,
): T[] {
  if (!runSalaryType || !employeeSalaryType || runSalaryType === employeeSalaryType) return []
  const typedRows = lines.filter((li) => !isCalculatedLine(li))
  const oldDisplay = baseSalaryLineType(runSalaryType)
  if (!typedRows.some((li) => li.item_type === oldDisplay)) return []
  const newDisplay = baseSalaryLineType(employeeSalaryType)
  return typedRows.filter((li) => li.item_type === newDisplay)
}

/** Why the swap is refused while the row is there (rowsTheSwapTakesOver), in Swedish and English. */
export function rowTheSwapTakesOverMessage(row: SwappedPayslipRow): { sv: string; en: string } {
  const text = String(row.description ?? '')
  if (row.item_type === 'hourly_salary') {
    return {
      sv:
        `Raden ${text} är Timlön, inlagd som tillägg till månadslönen. Med timlön räknar lönekörningen fram timlönen ` +
        'från de arbetade timmarna och betalar ingen egen Timlön-rad, så raden skulle tas bort eller stå kvar utan att ' +
        'betalas. Ta bort raden och registrera timmarna som arbetade timmar. Ersättning med ett annat timpris läggs som Övrigt.',
      en:
        `The row ${text} is Timlön (hourly_salary), added as pay on top of the monthly salary. On hourly pay the run ` +
        'prices the timlön from the hours worked and pays no Timlön row of its own, so the row would be removed or left ' +
        'unpaid. Delete the row and register the hours as worked hours. Pay at another hourly price goes on Övrigt (other).',
    }
  }
  return {
    sv:
      `Raden ${text} är Grundlön, inlagd som tillägg till timlönen. Med månadslön räknar lönekörningen fram grundlönen ` +
      'från månadslönen och betalar ingen egen Grundlön-rad, så raden skulle skrivas över med grundlönen. Ta bort raden ' +
      'och lägg tillägget som Övrigt.',
    en:
      `The row ${text} is Grundlön (monthly_salary), added as pay on top of the hourly pay. On monthly pay the run prices ` +
      'the base salary from the monthly salary and pays no Grundlön row of its own, so the row would be written over with ' +
      'the base salary. Delete the row and add the pay on top as Övrigt (other).',
  }
}
