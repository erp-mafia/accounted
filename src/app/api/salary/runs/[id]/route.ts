import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { companyRedovisare } from '@/lib/company/org-number'
import { maskEmployeeForResponse } from '@/lib/salary/personnummer'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { foreignKeyRefusal } from '@/lib/errors/foreign-key-refusal'
import { dbError } from '@/lib/errors/db-error'
import { updateDraftSalaryRun, type SalaryRunHeaderPatch } from '@/lib/salary/update-run'
import { deleteDraftSalaryRun } from '@/lib/salary/delete-run'
import { isPayslipSentStatus, isUnconfirmedPayslipDelivery } from '@/lib/salary/payslips/delivery-status'
import { readAgiFilingMark } from '@/lib/deadlines/agi-period-filed'
import { agiReportingPeriod } from '@/lib/deadlines/agi-reporting-period'

export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.runs.get',
  async (_request, { supabase, companyId, log }, { params }) => {
    const { id } = await params

    const { data: run, error } = await supabase
      .from('salary_runs')
      .select('*')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    if (error || !run) {
      return NextResponse.json({ error: 'Lönekörningen hittades inte' }, { status: 404 })
    }

    // These six reads only depend on `run` (already fetched) + companyId, so
    // fire them concurrently - the detail GET is on the hot path for every
    // status transition, and serial round-trips dominated its latency.
    type PreviousRun = {
      id: string
      period_year: number
      period_month: number
      by_employee: Record<string, { gross: number; tax: number; net: number }>
    }

    const [employeesResult, arbetsgivare, previousRun, correctedByRunId, deliveriesResult, filingMark] =
      await Promise.all([
        // Employees with line items. A failed embed here (e.g. a schema/column
        // mismatch on the joined tables) must surface - silently returning an
        // empty list makes the run look employee-less, which then lets the
        // client offer an already-added employee and get a confusing 409.
        supabase
          .from('salary_run_employees')
          .select('*, employee:employees(id, first_name, last_name, personnummer, employment_type, default_dimensions, salary_type, monthly_salary, hourly_rate, employment_degree, fora_fok_id, rd_deduction), line_items:salary_line_items(*)')
          .eq('salary_run_id', id)
          .order('created_at'),
        // Skatteverket arbetsgivare ID for AGI submission. A number that does
        // not convert leaves the page without one, logged: AGI answers that itself.
        companyRedovisare(supabase, companyId).catch((err: unknown) => {
          log.warn('arbetsgivare id unavailable', { error: err instanceof Error ? err.message : String(err) })
          return null
        }),
        // Latest booked run before this period - powers the Δ-vs-last-month
        // column. Effective values (overrides coalesced) so the diff matches
        // what was actually booked and AGI-reported.
        (async (): Promise<PreviousRun | null> => {
          // read-error-ignored: only the page's change-since-last-month column; an unread previous run shows no comparison, and nothing is decided or written
          const { data: prev } = await supabase
            .from('salary_runs')
            .select('id, period_year, period_month')
            .eq('company_id', companyId)
            .eq('status', 'booked')
            .or(
              `period_year.lt.${run.period_year},and(period_year.eq.${run.period_year},period_month.lt.${run.period_month})`,
            )
            .order('period_year', { ascending: false })
            .order('period_month', { ascending: false })
            .limit(1)
            .maybeSingle()

          if (!prev) return null

          // read-error-ignored: only the page's change-since-last-month column; an unread row shows no comparison, and nothing is decided or written
          const { data: prevEmployees } = await supabase
            .from('salary_run_employees')
            .select('employee_id, gross_salary, tax_withheld, tax_withheld_override, net_salary')
            .eq('salary_run_id', prev.id)
            .eq('company_id', companyId)

          const byEmployee: Record<string, { gross: number; tax: number; net: number }> = {}
          for (const row of prevEmployees || []) {
            const effTax = row.tax_withheld_override ?? row.tax_withheld
            byEmployee[row.employee_id] = {
              gross: row.gross_salary,
              tax: effTax,
              net: row.net_salary + (row.tax_withheld - effTax),
            }
          }
          return {
            id: prev.id,
            period_year: prev.period_year,
            period_month: prev.period_month,
            by_employee: byEmployee,
          }
        })(),
        // Reverse correction link so corrected originals can point forward. A
        // corrected run without one (its draft was deleted) is offered to be
        // corrected again, so an unread one is left out rather than null.
        (async (): Promise<string | null | undefined> => {
          if (run.status !== 'corrected') return null
          const { data: correction, error: correctionError } = await supabase
            .from('salary_runs')
            .select('id')
            .eq('company_id', companyId)
            .eq('corrects_run_id', id)
            .limit(1)
            .maybeSingle()
          if (correctionError) {
            log.warn('the correction of a corrected run was not read', { salaryRunId: id, reason: correctionError.message })
            return undefined
          }
          return correction?.id ?? null
        })(),
        // Latest payslip delivery per employee → counts for the Lönebesked step.
        supabase
          .from('salary_payslip_deliveries')
          .select('employee_id, status, sent_at, error_message')
          .eq('salary_run_id', id)
          .eq('company_id', companyId)
          .order('sent_at', { ascending: false }),
        // Whether the month's AGI is marked as filed outside Accounted, and the
        // deadline that carries the mark. A correction declares the month anew:
        // the mark is not about it (agiPeriodMarkedFiled).
        run.status === 'booked' && !run.is_correction
          ? readAgiFilingMark(supabase, companyId, agiReportingPeriod(run), run.paid_at ?? null)
          : { ok: true as const, mark: null },
      ])

    const { data: employees, error: employeesError } = employeesResult
    if (employeesError) {
      return NextResponse.json(
        { error: `Kunde inte läsa anställda för lönekörningen: ${getUserErrorMessage(employeesError)}` },
        { status: 500 },
      )
    }

    // The Lönebesked step and the unapprove warning count sent payslips: an
    // unread list would show none sent and invite sending them again.
    if (deliveriesResult.error) return errorResponse(dbError(deliveriesResult.error, 'salary_payslip_deliveries read failed'), log)
    // The AGI step says filed or not from it: an unread mark is not "not filed".
    if (!filingMark.ok) return errorResponse(dbError(filingMark.error, 'deadlines read failed'), log)
    const deliveries = deliveriesResult.data
    const latestByEmployee = new Map<string, NonNullable<typeof deliveries>[number]>()
    for (const d of deliveries || []) {
      if (!latestByEmployee.has(d.employee_id)) {
        latestByEmployee.set(d.employee_id, d)
      }
    }
    const deliveriesSummary = {
      sent: 0,
      failed: 0,
      // Of failed, the emails that may have arrived all the same.
      unconfirmed: 0,
      skipped: 0,
      // Whose payslip did not reach them: refused at the send, or bounced after it.
      not_reached: [] as string[],
      last_sent_at: deliveries?.[0]?.sent_at ?? null,
    }
    const nameById = new Map<string, string>(
      (employees || []).map((row) => [row.employee_id, [row.employee?.first_name, row.employee?.last_name].filter(Boolean).join(' ')]),
    )
    for (const latest of latestByEmployee.values()) {
      if (isPayslipSentStatus(latest.status)) deliveriesSummary.sent++
      else if (latest.status === 'skipped') deliveriesSummary.skipped++
      else {
        deliveriesSummary.failed++
        const name = nameById.get(latest.employee_id)
        if (isUnconfirmedPayslipDelivery(latest)) deliveriesSummary.unconfirmed++
        else if (name) deliveriesSummary.not_reached.push(name)
      }
    }

    return NextResponse.json({
      data: {
        ...run,
        arbetsgivare,
        previous_run: previousRun,
        corrected_by_run_id: correctedByRunId,
        payslip_deliveries_summary: deliveriesSummary,
        agi_filing_mark: filingMark.mark,
        // maskEmployeeForResponse drops the ciphertext and personnummer_last4
        // from every embedded employee, exposing only `personnummer_masked`.
        employees: (employees || []).map(emp => ({
          ...emp,
          employee: emp.employee ? maskEmployeeForResponse(emp.employee) : null,
        })),
      },
    })
  },
  { uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)

export const PATCH = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.runs.update',
  async (request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params

    const body = await request.json().catch(() => null)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: 'Ogiltig förfrågan' }, { status: 400 })
    }
    // Only these three fields ever reach the service; the value rules, the
    // draft-only guard, the optimistic lock and the calculation clear on a
    // supplied payment_date are lib/salary/update-run.ts, shared with the v1
    // PATCH and the MCP update tool.
    const patch: SalaryRunHeaderPatch = {}
    if (body.payment_date !== undefined) patch.payment_date = body.payment_date
    if (body.voucher_series !== undefined) patch.voucher_series = body.voucher_series
    if (body.notes !== undefined) patch.notes = body.notes

    const result = await updateDraftSalaryRun(supabase, {
      companyId: companyId!,
      salaryRunId: id,
      patch,
      columns: '*',
    })
    if (!result.ok) {
      if (result.code === 'INTERNAL_ERROR') {
        log.error('salary run update failed', new Error(String(result.details?.message)), { salaryRunId: id })
        return NextResponse.json({ error: 'Lönekörningen kunde inte uppdateras' }, { status: 500 })
      }
      const messageSv = result.details?.message_sv as string | undefined
      return errorResponseFromCode(result.code, log, {
        requestId,
        details: result.details,
        ...(messageSv ? { messageSv, messageEn: result.details?.message as string } : {}),
      })
    }

    return NextResponse.json({ data: result.data.row })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)

export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.runs.delete',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params

    // Only draft runs can be deleted: past draft the run carries compliance
    // weight and storno is the only way back. The guarded write (status lock
    // plus null journal-entry FKs) lives in lib/salary/delete-run.ts, shared
    // with the v1 DELETE.
    const result = await deleteDraftSalaryRun(supabase, { companyId, salaryRunId: id })

    if (!result.ok) {
      switch (result.code) {
        case 'SALARY_RUN_NOT_FOUND':
          return NextResponse.json({ error: 'Lönekörningen hittades inte' }, { status: 404 })
        case 'DB_ERROR':
          // A delete the database refuses on purpose (late days carried to the
          // run, a payment file, a bank payment or an AGI kept): a 409 with the
          // registry's code and sentence, as the v1 DELETE answers, not a 500.
          if (foreignKeyRefusal(result.error)) {
            return errorResponse(result.error, log, { requestId, details: { salary_run_id: id } })
          }
          return NextResponse.json({ error: getUserErrorMessage(result.error) }, { status: 500 })
        default:
          // Not a draft, or it left draft (or got a verifikat) after the check.
          return NextResponse.json(
            { error: 'Bara utkast kan raderas. En bokförd lönekörning måste återföras (storno).' },
            { status: 400 }
          )
      }
    }

    return NextResponse.json({ data: { id, deleted: true } })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)
