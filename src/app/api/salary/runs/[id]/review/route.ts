import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { dbError } from '@/lib/errors/db-error'
import { rosterRowsWithoutCalculation, runCalculationState } from '@/lib/salary/calculation-state'
import { BEING_CALCULATED_SV } from '@/lib/salary/approve-run'

function notDraftResponse() {
  return NextResponse.json({ error: 'Lönekörningen måste vara i utkaststatus' }, { status: 400 })
}

/**
 * draft → review (freeze calculations)
 *
 * Only a run whose calculation is current is frozen: the rule the run page
 * shows and the approve step enforces (lib/salary/calculation-state.ts). A
 * payment date, salary or roster change after the calculation used to pass
 * straight through here, and the run then stuck in review: approval refused
 * it as "Beräkning saknas", and a run in review cannot be calculated
 * (crm#1001).
 *
 * Per f-skatt.md: Employer must verify F-skatt status before first payment.
 * If any employee has f_skatt_status = 'not_verified', return a warning.
 * The user can still proceed but the warning is logged for audit trail.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.run.review',
  async (_request, ctx, { params }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx

    const { data: draft, error: draftError } = await supabase
      .from('salary_runs')
      .select('id, status, calculation_params, total_gross, total_net')
      .eq('id', id)
      .eq('company_id', companyId)
      .eq('status', 'draft')
      .maybeSingle()

    if (draftError) return errorResponse(dbError(draftError, 'Salary run'), log, { requestId })
    if (!draft) return notDraftResponse()

    // An unread roster is not an empty one: it would judge the calculation
    // current and freeze a run whose rows were never calculated.
    const { data: runEmployees, error: rosterError } = await supabase
      .from('salary_run_employees')
      .select('employee_id, calculation_breakdown, employee:employees(first_name, last_name, f_skatt_status)')
      .eq('salary_run_id', id)
      .eq('company_id', companyId)
    if (rosterError) return errorResponse(dbError(rosterError, 'Salary run roster'), log, { requestId })

    const roster = (runEmployees || []) as unknown as Array<{
      employee_id: string
      calculation_breakdown: unknown
      employee: { first_name: string; last_name: string; f_skatt_status: string } | null
    }>

    const calculationState = runCalculationState(draft, roster)
    if (calculationState === 'not_calculated') {
      return errorResponseFromCode('SALARY_RUN_NOT_CALCULATED', log, {
        requestId,
        messageSv: 'Lönekörningen är inte beräknad: beräkna den innan den skickas till granskning.',
        messageEn: 'The run has not been calculated: calculate it before sending it for review.',
      })
    }
    if (calculationState === 'stale') {
      const names = rosterRowsWithoutCalculation(roster).map(
        (sre) => `${sre.employee?.first_name ?? ''} ${sre.employee?.last_name ?? ''}`.trim() || sre.employee_id,
      )
      return errorResponseFromCode('SALARY_RUN_NOT_CALCULATED', log, {
        requestId,
        messageSv: names.length > 0
          ? `Beräkningen är inte aktuell för ${names.join(', ')}: beräkna om lönekörningen innan den skickas till granskning.`
          : 'Beräkningen är inte aktuell: lönekörningen har inga anställda kvar men sina gamla belopp. Beräkna om den innan den skickas till granskning.',
        messageEn: names.length > 0
          ? `The calculation is out of date for ${names.join(', ')}: recalculate the run before sending it for review.`
          : 'The calculation is out of date: the run has no employees left but still holds their amounts. Recalculate it before sending it for review.',
        details: { employees: names },
      })
    }

    // Check for F-skatt verification warnings
    const warnings: string[] = []
    for (const sre of roster) {
      const emp = sre.employee
      if (emp?.f_skatt_status === 'not_verified') {
        warnings.push(
          `${emp.first_name} ${emp.last_name}: F-skatt ej verifierad: 30% skatteavdrag och fulla avgifter tillämpas (f-skatt.md)`
        )
      }
    }

    // Optimistic lock on status='draft': a concurrent step that advanced the
    // run since the read above fails this write instead of repeating it. Not
    // while a calculation's save holds the run (save_token): its rows may be
    // half written.
    const { data: run, error } = await supabase
      .from('salary_runs')
      .update({ status: 'review' })
      .eq('id', id)
      .eq('company_id', companyId)
      .eq('status', 'draft')
      .is('save_token', null)
      .select()
      .single()

    if (error || !run) {
      // Still a draft, held by a calculation's save: in flight, or stopped
      // half-way. Not a status the user has to change.
      // read-error-ignored: the update was already refused and nothing is written; the read only picks the 409 or 400 text
      const { data: now } = await supabase
        .from('salary_runs')
        .select('status, save_token')
        .eq('id', id)
        .eq('company_id', companyId)
        .maybeSingle()
      const held = now as { status?: string; save_token?: string | null } | null
      if (held?.status === 'draft' && held.save_token) {
        return NextResponse.json({ error: BEING_CALCULATED_SV }, { status: 409 })
      }
      return notDraftResponse()
    }

    return NextResponse.json({
      data: run,
      warnings: warnings.length > 0 ? warnings : undefined,
    })
  },
  { requireWrite: true },
)
