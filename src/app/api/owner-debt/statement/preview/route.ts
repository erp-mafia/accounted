import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { previewRepaymentUnderlag } from '@/lib/owner-debt/repayment-underlag'

/** `pay=2821:20000.00`, one per account the booking debits. */
const PAY = /^(\d{4}):(\d{1,12}(?:\.\d{1,2})?)$/

/**
 * GET /api/owner-debt/statement/preview?date=&text=&pay=: the underlag a bank
 * booking would get, before it is booked. With `check=1` the figures as JSON
 * (null when there would be no underlag), otherwise the PDF. Books nothing.
 */
export const GET = withRouteContext('owner_debt.statement_preview', async (request, ctx) => {
  const params = new URL(request.url).searchParams
  const date = params.get('date') ?? ''
  const pays = params.getAll('pay').map((p) => PAY.exec(p))
  if (!isSaneDateString(date) || pays.length === 0 || pays.length > 20 || pays.some((p) => !p)) {
    return errorResponseFromCode('VALIDATION_ERROR', ctx.log, { requestId: ctx.requestId })
  }
  const preview = await previewRepaymentUnderlag(ctx.supabase, ctx.companyId, {
    date,
    text: (params.get('text') ?? '').slice(0, 200),
    payments: pays.map((p) => ({ account: p![1]!, amount: Number(p![2]) })),
  })
  if (params.get('check')) return NextResponse.json({ data: preview ? { rows: preview.rows } : null })
  if (!preview) return errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  return new NextResponse(Buffer.from(await preview.render()), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="avrakning-forslag-${date}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  })
})
