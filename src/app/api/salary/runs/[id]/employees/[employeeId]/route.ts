import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { SalaryEmployeeOverrideSchema } from '@/lib/api/schemas'
import { maskEmployeeForResponse } from '@/lib/salary/personnummer'
import { removeEmployeeFromRun, setRunEmployeeSalary } from '@/lib/salary/run-employees'
import { setPayslipAdjustment } from '@/lib/salary/payslip-adjustment'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'

/** Fetch one employee's pay spec within a salary run, with employee + line items. */
export const GET = withRouteContext<{ params: Promise<{ id: string; employeeId: string }> }>(
  'salary.run.employee.get',
  async (_request, ctx, { params }) => {
    const { id, employeeId } = await params
    const { supabase, companyId } = ctx

    const { data, error } = await supabase
      .from('salary_run_employees')
      .select('*, employee:employees(*), line_items:salary_line_items(*)')
      .eq('salary_run_id', id)
      .eq('employee_id', employeeId)
      .eq('company_id', companyId)
      .maybeSingle()

    if (error) {
      return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
    }
    if (!data) {
      return NextResponse.json({ error: 'Anställd hittades inte i lönekörningen' }, { status: 404 })
    }

    // Strip the encrypted personnummer ciphertext AND personnummer_last4
    // before sending to the browser (the embed is employees(*), so the last4
    // column rides along otherwise, and mask + last4 reassembles the full
    // personnummer). The shared helper replaces both with the YYYYMMDD-XXXX
    // masked form under `personnummer_masked`, never under the writable
    // `personnummer` key: this payload is an employee object, and a mask under
    // the write key could be read here and posted straight back into the
    // encrypt path.
    const masked = {
      ...data,
      employee: data.employee ? maskEmployeeForResponse(data.employee) : data.employee,
    }

    return NextResponse.json({ data: masked })
  },
  { uuidParams: { id: 'SALARY_RUN_NOT_FOUND', employeeId: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' } },
)

/**
 * Per-employee edits within a salary run. Two operations, gated to different
 * statuses (never combined in one request):
 *
 *  • monthly_salary: set this month's base salary for the employee. Allowed
 *    only in `draft`. 0 is valid (an intentional nollkörning). The engine reads
 *    this per-run value (not the employee master) when the run is calculated, so
 *    each month's gross can differ without touching the employee's standard pay.
 *    hours_worked is the hourly counterpart (accounted#1): the period's worked
 *    hours as one total, for a period kept without calendar days. Same draft
 *    gate and the same service (setRunEmployeeSalary) as the MCP tool.
 *
 *  • tax_withheld_override / avgifter_*_override: manual tax/avgifter
 *    adjustment (advanced mode). Allowed only in `review`: the engine has run
 *    but the run isn't approved/booked. After approval, vouchers and AGI lock in
 *    the effective values; further changes require correction flows. Pass `null`
 *    for any override field to clear it.
 */
export const PATCH = withRouteContext<{ params: Promise<{ id: string; employeeId: string }> }>(
  'salary.run.employee.update',
  async (request, ctx, { params }) => {
    const { id, employeeId } = await params
    const { supabase, companyId } = ctx

    const parsed = await validateBody(request, SalaryEmployeeOverrideSchema)
    if (!parsed.success) return parsed.response

    // Two distinct operations share this endpoint, gated to different statuses:
    //   • monthly_salary / hours_worked → this month's base pay (draft only)
    //   • *_override                    → manual tax/avgifter adjustment (review only)
    // They must not be mixed in one request.
    const wantsHours = parsed.data.hours_worked !== undefined
    const wantsSalaryEdit = parsed.data.monthly_salary !== undefined || wantsHours
    const wantsOverride =
      parsed.data.tax_withheld_override !== undefined ||
      parsed.data.avgifter_amount_override !== undefined ||
      parsed.data.avgifter_basis_override !== undefined ||
      parsed.data.reason !== undefined

    if (wantsSalaryEdit && wantsOverride) {
      return NextResponse.json(
        { error: 'Kan inte ändra månadslön och skatte-/avgiftsjustering i samma anrop.' },
        { status: 400 },
      )
    }

    // ── Draft-stage edit of this month's base salary ──
    // The shared service owns the run lookup + draft gate for this branch.
    if (wantsSalaryEdit) {
      // Both fields go through: the service refuses a request carrying both.
      const result = await setRunEmployeeSalary(supabase, {
        companyId,
        salaryRunId: id,
        employeeId,
        monthlySalary: parsed.data.monthly_salary,
        hoursWorked: parsed.data.hours_worked,
      })

      if (!result.ok) {
        if (result.code === 'SALARY_RUN_NOT_FOUND') {
          return NextResponse.json({ error: 'Lönekörningen hittades inte' }, { status: 404 })
        }
        if (result.code === 'SALARY_RUN_EMPLOYEES_NOT_DRAFT') {
          return NextResponse.json(
            { error: 'Månadslönen kan bara redigeras medan lönekörningen är ett utkast.' },
            { status: 400 },
          )
        }
        if (result.code === 'SALARY_RUN_EMPLOYEE_NOT_FOUND') {
          return NextResponse.json({ error: 'Anställd hittades inte i lönekörningen' }, { status: 404 })
        }
        if (result.code === 'SALARY_RUN_SALARY_FIELD_MISMATCH' && !wantsHours) {
          return NextResponse.json(
            { error: 'Månadslön kan bara sättas för månadsavlönade. Timavlönade får sin lön från arbetade timmar.' },
            { status: 400 },
          )
        }
        // These refusals carry their own Swedish reason and status: days
        // already in the calendar (409), no timlön on the employee, a pay
        // type that is not hourly, a run whose pay lines are given (409).
        if (
          result.code === 'SALARY_RUN_HOURS_FROM_CALENDAR' ||
          result.code === 'SALARY_RUN_HOURLY_RATE_MISSING' ||
          result.code === 'SALARY_RUN_SALARY_FIELD_MISMATCH' ||
          result.code === 'SALARY_RUN_PAY_LINES_GIVEN'
        ) {
          const entry = getErrorEntry(result.code)
          return NextResponse.json(
            { error: entry?.message_sv ?? 'Något gick fel', code: result.code },
            { status: entry?.httpStatus ?? 400 },
          )
        }
        return NextResponse.json({ error: getUserErrorMessage(result.details) }, { status: 400 })
      }

      // Same response shape as before the lift into lib/salary/run-employees.
      return NextResponse.json({
        data: {
          id: result.data.salary_run_employee_id,
          employment_degree: result.data.employment_degree,
          salary_type: result.data.salary_type,
          monthly_salary: result.data.monthly_salary,
          hours_worked: result.data.hours_worked,
        },
      })
    }

    // ── Review-stage adjustment of tax/avgifter ──
    // The shared service (lib/salary/payslip-adjustment.ts) owns the rules,
    // the review gate, the write and the run totals refresh, as it does for
    // the agent's staged gnubok_set_payslip_adjustment.
    const result = await setPayslipAdjustment(supabase, {
      companyId,
      salaryRunId: id,
      employeeId,
      fields: {
        tax_withheld_override: parsed.data.tax_withheld_override,
        avgifter_amount_override: parsed.data.avgifter_amount_override,
        avgifter_basis_override: parsed.data.avgifter_basis_override,
        reason: parsed.data.reason,
      },
      log: ctx.log,
    })

    if (!result.ok) {
      if (result.code === 'SALARY_RUN_NOT_FOUND') {
        return NextResponse.json({ error: 'Lönekörningen hittades inte' }, { status: 404 })
      }
      if (result.code === 'SALARY_RUN_ADJUSTMENT_NOT_REVIEW') {
        return NextResponse.json(
          { error: 'Justering av skatt/avgifter går bara att göra medan lönekörningen granskas.' },
          { status: 400 },
        )
      }
      if (result.code === 'SALARY_RUN_EMPLOYEE_NOT_FOUND') {
        return NextResponse.json({ error: 'Anställd hittades inte i lönekörningen' }, { status: 404 })
      }
      if (result.code === 'SALARY_RUN_NOT_CALCULATED') {
        return NextResponse.json({ error: getErrorEntry(result.code)?.message_sv, code: result.code }, { status: 400 })
      }
      if (result.code === 'VALIDATION_ERROR') {
        return NextResponse.json({ error: String(result.details?.message ?? 'Ogiltig justering') }, { status: 400 })
      }
      if (result.code === 'SALARY_RUN_ADJUSTMENT_STALE') {
        return NextResponse.json(
          { error: 'Lönebeskedet ändrades medan justeringen sparades, så den sparades inte. Ladda om sidan och försök igen.', code: result.code },
          { status: 409 },
        )
      }
      return NextResponse.json({ error: getUserErrorMessage(result.details) }, { status: 400 })
    }

    return NextResponse.json({ data: { ...result.data.row, run_totals: result.data.run_totals } })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND', employeeId: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' } },
)

/** Remove employee from a draft salary run. Cascades to delete their line items. */
export const DELETE = withRouteContext<{ params: Promise<{ id: string; employeeId: string }> }>(
  'salary.run.employee.delete',
  async (_request, ctx, { params }) => {
    const { id, employeeId } = await params
    const { supabase, companyId } = ctx

    const result = await removeEmployeeFromRun(supabase, {
      companyId,
      salaryRunId: id,
      employeeId,
    })

    if (!result.ok) {
      const entry = getErrorEntry(result.code)
      return NextResponse.json(
        { error: entry?.message_sv ?? 'Något gick fel', code: result.code },
        { status: entry?.httpStatus ?? 500 },
      )
    }

    return NextResponse.json({ data: { deleted: true } })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND', employeeId: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' } },
)
