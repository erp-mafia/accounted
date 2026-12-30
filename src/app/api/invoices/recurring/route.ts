import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isCompanyInvoiceDesign } from '@/lib/invoices/invoice-designs'
import { CreateRecurringScheduleSchema } from '@/lib/api/schemas'
import {
  RECURRING_ARTICLE_INVALID_MESSAGE,
  findForeignRecurringArticleIds,
  insertRecurringScheduleItems,
  toRecurringScheduleItemRow,
  toRecurringScheduleRow,
  withTemplateItems,
} from '@/lib/invoices/recurring-schedule-items'
import {
  computeInitialRunDate,
  getStockholmDateHour,
} from '@/lib/invoices/recurring-schedule-service'
import { runDateAfterEnd, runDateMatchesDayOfMonth } from '@/lib/invoices/recurring-run-date'

export const GET = withRouteContext(
  'recurring_invoice.list',
  async (_request, ctx) => {
    const { supabase, companyId, log, requestId } = ctx
    const { data, error } = await supabase
      .from('recurring_invoice_schedules')
      .select('*, customer:customers(id,name,email), items:recurring_invoice_schedule_items(*)')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })

    if (error) {
      log.error('failed to list recurring schedules', error)
      return errorResponse(error, log, { requestId })
    }
    return NextResponse.json({ data: (data ?? []).map(withTemplateItems) })
  },
)

export const POST = withRouteContext(
  'recurring_invoice.create',
  async (request, ctx) => {
    const { user, supabase, companyId, log, requestId } = ctx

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

    const parsed = CreateRecurringScheduleSchema.safeParse(rawBody)
    if (!parsed.success) {
      log.warn('recurring schedule validation failed', {
        issueCount: parsed.error.issues.length,
      })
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

    // Verify the customer belongs to this company (defense in depth + clearer
    // 404 than the FK violation we'd otherwise get).
    const { data: customer, error: customerError } = await supabase
      .from('customers')
      .select('id, email')
      .eq('id', input.customer_id)
      .eq('company_id', companyId)
      .maybeSingle()

    if (customerError) return errorResponse(customerError, log, { requestId })
    if (!customer) {
      return NextResponse.json(
        { error: 'Customer not found', type: 'not_found' },
        { status: 404 },
      )
    }

    // auto_send without a customer email would silently degrade to a monthly
    // draft + warning at cron time. Reject it up front instead; the dialog
    // blocks this client-side, so this is the API backstop.
    if (input.auto_send && !customer.email) {
      return NextResponse.json(
        {
          error: 'Customer has no email address: automatic sending requires one',
          type: 'validation_error',
        },
        { status: 400 },
      )
    }

    // Article links must be this company's articles (the FK alone does not
    // prove that).
    const articleCheck = await findForeignRecurringArticleIds(supabase, companyId, input.items)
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

    if (!(await isCompanyInvoiceDesign(supabase, companyId, input.invoice_design_id))) {
      return errorResponseFromCode('INVOICE_DESIGN_NOT_FOUND', log, { requestId })
    }

    // An explicit first run date fixes the month phase (yearly in February,
    // quarterly Feb/May/Aug/Nov). It must sit on the schedule grid, or the
    // cron would drift back to day_of_month after the first run, and it
    // cannot be in the past: the dialog prefills the next occurrence, so a
    // past date is a stale form, not an intent to backfill.
    if (input.start_date !== undefined) {
      if (!runDateMatchesDayOfMonth(input.start_date, input.day_of_month)) {
        return NextResponse.json(
          {
            error: 'start_date must fall on day_of_month (clamped to the last day in shorter months)',
            type: 'validation_error',
          },
          { status: 400 },
        )
      }
      const { date: todayStockholm } = getStockholmDateHour(new Date())
      if (input.start_date < todayStockholm) {
        return NextResponse.json(
          { error: 'start_date cannot be in the past', type: 'validation_error' },
          { status: 400 },
        )
      }
    }

    const nextRunDate = computeInitialRunDate(
      new Date(),
      input.day_of_month,
      input.start_date,
    )

    // A schedule that ends before its first run would never create an
    // invoice (end_date is the last day a run may create one).
    if (runDateAfterEnd(nextRunDate, input.end_date)) {
      return NextResponse.json(
        { error: 'end_date cannot be before the first run date', type: 'validation_error' },
        { status: 400 },
      )
    }

    const { data: schedule, error: insertError } = await supabase
      .from('recurring_invoice_schedules')
      .insert(toRecurringScheduleRow(companyId, user.id, input, nextRunDate))
      .select()
      .single()

    if (insertError || !schedule) {
      log.error('failed to insert recurring schedule', insertError)
      return errorResponse(insertError ?? new Error('insert failed'), log, { requestId })
    }

    const itemRows = input.items.map((item, idx) => toRecurringScheduleItemRow(schedule.id, item, idx))

    const { error: itemsError } = await insertRecurringScheduleItems(supabase, itemRows)

    if (itemsError) {
      // Roll back the parent so a half-created schedule doesn't ship.
      await supabase
        .from('recurring_invoice_schedules')
        .delete()
        .eq('id', schedule.id)
        .eq('company_id', companyId)
      log.error('failed to insert schedule items; rolled back schedule', itemsError)
      return errorResponse(itemsError, log, { requestId })
    }

    // read-error-ignored: the schedule and its lines are saved by now; the body only echoes them, and the dialog reloads the list instead
    const { data: complete } = await supabase
      .from('recurring_invoice_schedules')
      .select('*, customer:customers(id,name,email), items:recurring_invoice_schedule_items(*)')
      .eq('id', schedule.id)
      .single()

    return NextResponse.json({ data: complete }, { status: 201 })
  },
  { requireWrite: true },
)
