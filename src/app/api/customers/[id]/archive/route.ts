import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { archiveCustomer } from '@/lib/customers/archive'
import { updateCustomer } from '@/lib/customers/customer-commands'
import { customerFailureResponse } from '@/lib/customers/customer-failure-response'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * Arkivera on the customer card: the customer leaves the customer list and
 * the pickers, and keeps its invoices and history. The rule is the v1
 * DELETE's (lib/customers/archive.ts): refused while the customer still owes
 * on an invoice, has an active recurring invoice or an active autogiro mandate.
 */
export const POST = withRouteContext(
  'customer.archive',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { supabase, companyId, log, requestId } = ctx
    const opLog = log.child({ customerId: id })
    if (!isUuid(id)) return errorResponseFromCode('CUSTOMER_NOT_FOUND', opLog, { requestId })

    const outcome = await archiveCustomer(supabase, companyId, id)
    if (!outcome.ok) {
      if (outcome.code === 'CUSTOMER_HAS_INVOICES') {
        // The v1 code, in words that fit Arkivera rather than a delete.
        return errorResponseFromCode('CUSTOMER_HAS_INVOICES', opLog, {
          requestId,
          details: { open_invoice_count: outcome.openInvoiceCount },
          messageSv: 'Kunden har fakturor som inte är betalda eller krediterade och kan inte arkiveras förrän de är det.',
          messageEn: 'The customer has invoices that are not paid or credited and cannot be archived until they are.',
        })
      }
      if (outcome.code === 'CUSTOMER_HAS_ACTIVE_RECURRING_INVOICES') {
        return errorResponseFromCode(outcome.code, opLog, {
          requestId,
          details: { active_recurring_schedule_count: outcome.activeScheduleCount },
        })
      }
      if (outcome.code === 'CUSTOMER_HAS_ACTIVE_AUTOGIRO_MANDATE') {
        return errorResponseFromCode(outcome.code, opLog, { requestId, details: { active_mandate_count: outcome.activeMandateCount } })
      }
      if (outcome.code === 'CUSTOMER_NOT_FOUND') return errorResponseFromCode('CUSTOMER_NOT_FOUND', opLog, { requestId })
      opLog.error('customer archive failed', outcome.error)
      return errorResponse(outcome.error, opLog, { requestId })
    }
    if (outcome.dryRun) throw new Error('customer.archive: unexpected dry-run outcome')

    return NextResponse.json({ data: { id, archived_at: outcome.archivedAt } })
  },
  { requireWrite: true },
)

/** Återställ: the archived customer is back in the customer list (the v1 PATCH with archived_at null). */
export const DELETE = withRouteContext(
  'customer.unarchive',
  async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const opLog = log.child({ customerId: id })
    if (!isUuid(id)) return errorResponseFromCode('CUSTOMER_NOT_FOUND', opLog, { requestId })

    const outcome = await updateCustomer({ supabase, companyId, userId: user.id, log: opLog }, id, { archived_at: null })
    if (!outcome.ok) return customerFailureResponse(outcome, opLog, requestId)
    if (outcome.dryRun) throw new Error('customer.unarchive: unexpected dry-run outcome')

    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
