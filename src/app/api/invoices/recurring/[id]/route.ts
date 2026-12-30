import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { UpdateRecurringScheduleSchema } from '@/lib/api/schemas'
import { periodPlaceholderProblem } from '@/lib/invoices/recurring-placeholders'
import { accrualPeriodProblem } from '@/lib/invoices/recurring-accrual'
import { isCompanyInvoiceDesign } from '@/lib/invoices/invoice-designs'
import { applyRecurringScheduleUpdate } from '@/lib/invoices/apply-recurring-schedule-update'
import {
  DRAFT_LINE_NEEDS_PERIOD_MESSAGE,
  RECURRING_ARTICLE_INVALID_MESSAGE,
  draftLineNeedsPeriod,
  findForeignRecurringArticleIds,
  oneOffPricesKeepCurrency,
  oneOffPricesNotBilled,
  splitScheduleLines,
  withTemplateItems,
} from '@/lib/invoices/recurring-schedule-items'
import {
  computeInitialRunDate,
  computeNextRunDate,
  rollNextRunDateForward,
  getStockholmDateHour,
} from '@/lib/invoices/recurring-schedule-service'
import { runDateAfterEnd, runDateMatchesDayOfMonth } from '@/lib/invoices/recurring-run-date'

export const GET = withRouteContext(
  'recurring_invoice.get',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log } = ctx
    const { data, error } = await supabase
      .from('recurring_invoice_schedules')
      .select('*, customer:customers(*), items:recurring_invoice_schedule_items(*)')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    if (error || !data) {
      log.warn('recurring schedule not found', { scheduleId: id })
      return NextResponse.json(
        { error: 'Schedule not found', type: 'not_found' },
        { status: 404 },
      )
    }
    return NextResponse.json({ data: withTemplateItems(data) })
  },
)

export const PATCH = withRouteContext(
  'recurring_invoice.update',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      // A body that cannot be read as JSON is the caller's error: answered as a 400.
      return NextResponse.json(
        { error: 'Invalid JSON in request body', type: 'validation_error' },
        { status: 400 },
      )
    }

    const parsed = UpdateRecurringScheduleSchema.safeParse(rawBody)
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: 'Validation failed',
          type: 'validation_error',
          errors: parsed.error.issues.map((i) => ({
            field: i.path.join('.'),
            message: i.message,
            code: i.code,
          })),
        },
        { status: 400 },
      )
    }
    const input = parsed.data
    const { items, ...scheduleFields } = input

    // Only forward fields the user actually supplied.
    const updateRow: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(scheduleFields)) {
      if (v !== undefined) updateRow[k] = v
    }

    // Turning auto_send on (or moving the schedule to another customer while
    // it is on) requires the customer to have an email address; otherwise
    // every cron run degrades to a draft + warning. Mirrors the create
    // route's guard.
    if (input.auto_send === true || input.customer_id !== undefined) {
      const { data: current, error: currentError } = await supabase
        .from('recurring_invoice_schedules')
        .select('auto_send, customer_id')
        .eq('id', id)
        .eq('company_id', companyId)
        .maybeSingle()

      if (currentError) return errorResponse(currentError, log, { requestId })
      if (!current) {
        return NextResponse.json(
          { error: 'Schedule not found', type: 'not_found' },
          { status: 404 },
        )
      }

      const effectiveAutoSend = input.auto_send ?? current.auto_send
      if (effectiveAutoSend) {
        const { data: customer, error: customerError } = await supabase
          .from('customers')
          .select('email')
          .eq('id', input.customer_id ?? current.customer_id)
          .eq('company_id', companyId)
          .maybeSingle()

        if (customerError) return errorResponse(customerError, log, { requestId })
        if (!customer?.email) {
          return NextResponse.json(
            {
              error: 'Customer has no email address: automatic sending requires one',
              type: 'validation_error',
            },
            { status: 400 },
          )
        }
      }
    }

    // The stored status, run date and end date, when this request read them:
    // the end-date rule below needs them.
    let stored: { status: string; next_run_date: string; end_date: string | null } | null = null

    // Recompute next_run_date when either the schedule is being reactivated
    // (from a stale date) or its day-of-month actually changed via an edit,
    // unless the caller re-phases the schedule with an explicit date.
    if (
      input.status === 'active' ||
      input.day_of_month !== undefined ||
      input.next_run_date !== undefined
    ) {
      const { data: existing, error: existingError } = await supabase
        .from('recurring_invoice_schedules')
        .select('next_run_date, day_of_month, interval_months, status, end_date')
        .eq('id', id)
        .eq('company_id', companyId)
        .maybeSingle()

      if (existingError) return errorResponse(existingError, log, { requestId })
      if (!existing) {
        return NextResponse.json(
          { error: 'Schedule not found', type: 'not_found' },
          { status: 404 },
        )
      }
      stored = existing

      const reactivating = input.status === 'active'
      const dayChanged =
        input.day_of_month !== undefined && input.day_of_month !== existing.day_of_month
      const effectiveDay = input.day_of_month ?? existing.day_of_month
      const effectiveInterval = input.interval_months ?? existing.interval_months ?? 1
      const { date: todayStockholm } = getStockholmDateHour(new Date())
      const stockholmToday = new Date(`${todayStockholm}T00:00:00Z`)

      // An explicit next_run_date is the user re-phasing the schedule (move a
      // yearly invoice from January to February). It must be on the grid for
      // the effective day and strictly in the future (same no-surprise-send
      // rule as the recompute below), and it wins over that recompute.
      if (input.next_run_date !== undefined) {
        if (!runDateMatchesDayOfMonth(input.next_run_date, effectiveDay)) {
          return NextResponse.json(
            {
              error: 'next_run_date must fall on day_of_month (clamped to the last day in shorter months)',
              type: 'validation_error',
            },
            { status: 400 },
          )
        }
        if (input.next_run_date <= todayStockholm) {
          return NextResponse.json(
            { error: 'next_run_date must be after today', type: 'validation_error' },
            { status: 400 },
          )
        }
      }

      // Recompute to the next STRICTLY-future occurrence (never today, so an
      // edit or reactivation can't trigger a same-hour surprise send; today's
      // invoice is the explicit run-now action instead) when either:
      //   - reactivating a schedule whose date already passed (e.g. the safety
      //     pause when the send-hour cron shipped), or
      //   - the day-of-month changed, so "Nästa körning" follows the new day.
      // Editing other fields (name, items, time, interval) leaves
      // next_run_date alone, so an unrelated edit never skips an imminent
      // send; a changed interval applies from the next run onward.
      const staleOnReactivate = reactivating && existing.next_run_date <= todayStockholm
      if (input.next_run_date === undefined && (staleOnReactivate || dayChanged)) {
        if (effectiveInterval === 1) {
          // Monthly keeps its long-standing semantics: re-anchor on today so
          // a day edit lands on the new day's nearest future occurrence.
          const rolled = computeInitialRunDate(stockholmToday, effectiveDay)
          updateRow.next_run_date =
            rolled === todayStockholm
              ? computeNextRunDate(stockholmToday, effectiveDay)
              : rolled
        } else {
          // Interval schedules roll on their own month grid so a day edit or
          // reactivation cannot shift a quarterly schedule off its
          // Jan/Apr/Jul/Oct phase (or bill a quarter early).
          updateRow.next_run_date = rollNextRunDateForward(
            existing.next_run_date,
            stockholmToday,
            effectiveDay,
            effectiveInterval,
          )
        }
      }

      // A conscious reactivation invalidates any lingering warning (the
      // safety-pause note, or a stale failure from months ago).
      if (reactivating) {
        updateRow.last_run_warning = null
      }
    }

    // An active schedule runs up to its end date and no further: a change
    // that leaves it active with its next run past the end (a new end date, a
    // reactivation, a moved run date) is refused, as the machine doors refuse
    // it (recurring-schedule-actions.ts).
    if (!stored && input.end_date !== undefined) {
      const { data, error: storedError } = await supabase
        .from('recurring_invoice_schedules')
        .select('status, next_run_date, end_date')
        .eq('id', id)
        .eq('company_id', companyId)
        .maybeSingle()
      if (storedError) return errorResponse(storedError, log, { requestId })
      if (!data) {
        return NextResponse.json(
          { error: 'Schedule not found', type: 'not_found' },
          { status: 404 },
        )
      }
      stored = data
    }
    if (stored) {
      const status = input.status ?? stored.status
      const nextRunDate = (updateRow.next_run_date as string | undefined) ?? stored.next_run_date
      const endDate = input.end_date !== undefined ? input.end_date : stored.end_date
      if (status === 'active' && runDateAfterEnd(nextRunDate, endDate)) {
        return NextResponse.json(
          {
            error: 'end_date cannot be before the next run date of an active schedule: pick a later end date, remove it, or pause the schedule',
            type: 'validation_error',
          },
          { status: 400 },
        )
      }
    }

    // Period placeholders ({periodstart} ...) and lines with
    // accrue_to_period need a period_start in effect after this update. A
    // partial update may only touch notes, so merge with the stored row
    // before deciding. So does another currency: the one-off lines, which
    // the editor does not show, have their prices in the stored one.
    if (items !== undefined || input.notes !== undefined || input.period_start !== undefined || input.currency !== undefined) {
      const { data: stored, error: storedError } = await supabase
        .from('recurring_invoice_schedules')
        .select('notes, period_start, currency, items:recurring_invoice_schedule_items(*)')
        .eq('id', id)
        .eq('company_id', companyId)
        .maybeSingle()
      if (storedError) return errorResponse(storedError, log, { requestId })
      if (!stored) {
        return NextResponse.json(
          { error: 'Schedule not found', type: 'not_found' },
          { status: 404 },
        )
      }
      const storedItems = stored.items as Array<{ description: string; accrue_to_period?: boolean; unit_price?: number }> | null
      const { template, oneOff } = splitScheduleLines(storedItems)
      const effectiveItems = [...(items ?? template), ...oneOff]
      const periodStart = input.period_start !== undefined ? input.period_start : stored.period_start
      let problem =
        periodPlaceholderProblem({
          notes: input.notes !== undefined ? input.notes : stored.notes,
          itemDescriptions: effectiveItems.map((item) => item.description),
          periodStart,
        }) ?? accrualPeriodProblem({ items: effectiveItems, periodStart })
      if (!problem && stored.period_start && !periodStart) {
        const draftLine = await draftLineNeedsPeriod(supabase, companyId, storedItems)
        if (draftLine.error) {
          log.error('failed to read the drafts of the schedule', draftLine.error)
          return errorResponse(draftLine.error, log, { requestId })
        }
        if (draftLine.needed) problem = DRAFT_LINE_NEEDS_PERIOD_MESSAGE
      }
      if (!problem && input.currency !== undefined && input.currency !== stored.currency) {
        const notBilled = await oneOffPricesNotBilled(supabase, companyId, storedItems)
        if (notBilled.error) {
          log.error('failed to read the drafts of the schedule', notBilled.error)
          return errorResponse(notBilled.error, log, { requestId })
        }
        if (notBilled.descriptions.length > 0) {
          const { messageSv, messageEn } = oneOffPricesKeepCurrency(notBilled.descriptions, stored.currency)
          return errorResponseFromCode('VALIDATION_ERROR', log, {
            requestId,
            messageSv,
            messageEn,
            details: { issues: [{ field: 'currency', message_sv: messageSv, message_en: messageEn }] },
          })
        }
      }
      if (problem) {
        return NextResponse.json(
          {
            error: 'Validation failed',
            type: 'validation_error',
            errors: [{ field: 'period_start', message: problem, code: 'custom' }],
          },
          { status: 400 },
        )
      }
    }

    // Existence check BEFORE any write: with items in the payload the request
    // writes two tables, so a 404 must not leave a header update behind.
    if (items) {
      const { data: existing, error: existingError } = await supabase
        .from('recurring_invoice_schedules')
        .select('id')
        .eq('id', id)
        .eq('company_id', companyId)
        .maybeSingle()

      if (existingError) return errorResponse(existingError, log, { requestId })
      if (!existing) {
        return NextResponse.json(
          { error: 'Schedule not found', type: 'not_found' },
          { status: 404 },
        )
      }

      const articleCheck = await findForeignRecurringArticleIds(supabase, companyId, items)
      if (articleCheck.error) {
        log.error('failed to verify schedule articles', articleCheck.error)
        return errorResponse(articleCheck.error, log, { requestId })
      }
      if (articleCheck.invalidArticleIds.length > 0) {
        return NextResponse.json(
          { error: RECURRING_ARTICLE_INVALID_MESSAGE, type: 'validation_error' },
          { status: 400 },
        )
      }
    }

    if (!(await isCompanyInvoiceDesign(supabase, companyId, input.invoice_design_id))) {
      return errorResponseFromCode('INVOICE_DESIGN_NOT_FOUND', log, { requestId })
    }

    // Items are replaced wholesale. Cheaper than diffing for a small list and
    // matches how the UI form sends the full list back on every save. Both
    // writes are compensated on failure inside the shared helper.
    const result = await applyRecurringScheduleUpdate(supabase, {
      scheduleId: id,
      companyId,
      fields: updateRow,
      items,
      log,
    })

    if (!result.ok) {
      if (result.stage === 'header') {
        log.error('failed to update recurring schedule', result.error)
        return errorResponse(result.error, log, { requestId })
      }
      if (!result.itemsRestored || !result.headerRestored) {
        // A compensation did not apply, so the schedule may be half-saved: say
        // so instead of reporting a clean failure. Logged here with the repair
        // context (errorResponseFromCode only records the code itself), which
        // the clean-rollback path below does not need.
        log.error('recurring schedule update left a partial state', result.error, {
          scheduleId: id,
          stage: result.stage,
          itemsRestored: result.itemsRestored,
          headerRestored: result.headerRestored,
        })
        return errorResponseFromCode('INVOICE_RECURRING_UPDATE_PARTIAL', log, {
          requestId,
          // camelCase throughout, matching the pgCode key errorResponse itself
          // merges into details for Postgres failures.
          details: {
            pgCode: result.error.code,
            stage: result.stage,
            itemsRestored: result.itemsRestored,
            headerRestored: result.headerRestored,
          },
        })
      }
      // Clean rollback: keep the PG-mapped error so a CHECK violation still
      // surfaces its specific Swedish message. errorResponse logs it, so no
      // second log line here.
      return errorResponse(result.error, log, { requestId })
    }

    // read-error-ignored: the update is saved by now; the body only echoes the schedule, and the list and the dialog reload it instead
    const { data: complete } = await supabase
      .from('recurring_invoice_schedules')
      .select('*, customer:customers(*), items:recurring_invoice_schedule_items(*)')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    return NextResponse.json({ data: complete ? withTemplateItems(complete) : complete })
  },
  { requireWrite: true },
)

export const DELETE = withRouteContext(
  'recurring_invoice.delete',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx

    // Items cascade-delete via FK ON DELETE CASCADE.
    const { error } = await supabase
      .from('recurring_invoice_schedules')
      .delete()
      .eq('id', id)
      .eq('company_id', companyId)

    if (error) {
      log.error('failed to delete recurring schedule', error)
      return errorResponse(error, log, { requestId })
    }
    return NextResponse.json({ success: true })
  },
  { requireWrite: true },
)
