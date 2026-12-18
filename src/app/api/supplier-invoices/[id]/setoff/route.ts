import { NextResponse } from 'next/server'
import { z } from 'zod'
import { validateBody } from '@/lib/api/validate'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isoDateSchema } from '@/lib/invariants/zod'
import { sessionFailureResponse } from '@/lib/operations/session'
import { bookCreditSetoff, OFFERED_INVOICES_MAX, readCreditSetoff } from '@/lib/invoices/supplier-credit-setoff/book'
import { readCreditReferencedNumber, referencedInvoiceId } from '@/lib/supplier-invoices/credit-reference'

const ParamsSchema = z.object({ id: z.uuid() })

const BodySchema = z.object({
  allocations: z
    .array(z.object({ supplier_invoice_id: z.uuid(), amount: z.number().positive().max(1_000_000_000) }))
    .min(1)
    .max(50),
  setoff_date: isoDateSchema.optional(),
})

type Params = { params: Promise<{ id: string }> }

/**
 * GET /api/supplier-invoices/[id]/setoff: the supplier's open invoices this
 * credit (a supplier invoice below zero) can be set off against, oldest due
 * first, what the credit has left, and which of the invoices the credit note
 * says it credits (referenced_invoice_id, from the inbox reading it was
 * registered from; null when none). A full list (OFFERED_INVOICES_MAX) names
 * none: an invoice past it may carry the same number, so the one listed is
 * not known to be the only one.
 */
export const GET = withRouteContext<Params>('supplier_invoice.setoff.read', async (_request, ctx, { params }) => {
  const { supabase, companyId, user, log, requestId } = ctx
  const parsed = ParamsSchema.safeParse(await params)
  if (!parsed.success) return errorResponseFromCode('SETOFF_SUPPLIER_INVOICE_NOT_FOUND', log, { requestId })
  const outcome = await readCreditSetoff({ supabase, companyId, userId: user.id, log }, parsed.data.id)
  if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
  const offered = outcome.data.invoices
  let referenced: string | null = null
  if (offered.length < OFFERED_INVOICES_MAX) {
    const referencedNumber = await readCreditReferencedNumber(supabase, companyId, parsed.data.id)
    referenced = referencedInvoiceId(
      referencedNumber,
      offered.map((invoice) => ({ id: invoice.supplier_invoice_id, number: invoice.number })),
    )
  }
  return NextResponse.json({ data: { ...outcome.data, referenced_invoice_id: referenced } })
})

/**
 * POST /api/supplier-invoices/[id]/setoff: set the credit off against the
 * invoices named, each with its amount (kvittning). Posts one verifikat on
 * leverantörsskulder and settles the credit and the invoices against it. The
 * rules are lib/invoices/supplier-credit-setoff/book.ts's.
 */
export const POST = withRouteContext<Params>(
  'supplier_invoice.setoff.book',
  async (request, ctx, { params }) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const parsed = ParamsSchema.safeParse(await params)
    if (!parsed.success) return errorResponseFromCode('SETOFF_SUPPLIER_INVOICE_NOT_FOUND', log, { requestId })
    const body = await validateBody(request, BodySchema, { log, operation: 'supplier_invoice.setoff.book' })
    if (!body.success) return body.response

    const outcome = await bookCreditSetoff(
      { supabase, companyId, userId: user.id, log },
      {
        creditId: parsed.data.id,
        allocations: body.data.allocations.map((a) => ({ supplierInvoiceId: a.supplier_invoice_id, amount: a.amount })),
        setoffDate: body.data.setoff_date ?? null,
      },
    )
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    return NextResponse.json({ data: outcome.data }, { status: 201 })
  },
  { requireWrite: true },
)
