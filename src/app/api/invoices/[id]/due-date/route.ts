import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { ChangeInvoiceDueDateSchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { sessionFailureResponse } from '@/lib/operations/session'
import { changeInvoiceDueDate, loadInvoiceDueDateChanges } from '@/lib/invoices/due-date-change'
import { createServiceClient } from '@/lib/supabase/server'

const isUuid = (id: string) => z.string().uuid().safeParse(id).success

function invalidId(log: Parameters<typeof errorResponseFromCode>[1], requestId: string | undefined) {
  return errorResponseFromCode('VALIDATION_ERROR', log, {
    requestId,
    details: { field: 'id', message: 'Invoice id must be a UUID.' },
  })
}

/**
 * GET /api/invoices/[id]/due-date: the invoice's due date changes after it
 * was sent, newest first ({ from, to, at, by }). Empty for an invoice whose
 * date never moved.
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.due_date.history',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!isUuid(id)) return invalidId(log, requestId)

    const { data: invoice, error } = await supabase
      .from('invoices')
      .select('id')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) return errorResponse(error, log, { requestId })
    if (!invoice) return errorResponseFromCode('INVOICE_NOT_FOUND', log, { requestId })

    try {
      const changes = await loadInvoiceDueDateChanges(supabase, createServiceClient(), companyId, id)
      return NextResponse.json({ data: changes })
    } catch (err) {
      return errorResponse(err, log, { requestId })
    }
  },
)

/**
 * POST /api/invoices/[id]/due-date: a new due date on a sent invoice the
 * customer has not paid in full, for example when the customer is given more
 * time. Body { due_date }. Nothing is booked; the old date, the new one, who
 * and when are kept in the invoice's history. The rules live in
 * lib/invoices/due-date-change.ts.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.due_date.change',
  async (request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!isUuid(id)) return invalidId(log, requestId)

    const validation = await validateBody(request, ChangeInvoiceDueDateSchema, { log, operation: 'invoice.due_date.change' })
    if (!validation.success) return validation.response

    const outcome = await changeInvoiceDueDate(
      { supabase, companyId, userId: user.id, log },
      id,
      validation.data.due_date,
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
