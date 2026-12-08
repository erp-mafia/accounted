import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { setEuSaleBuyer } from '@/lib/reports/eu-sale-buyer'
import { sessionFailureResponse } from '@/lib/operations/session'

const SetEuSaleBuyerSchema = z.object({
  customer_id: z.string().uuid().nullable(),
})

// The buyer of an EU sale booked without a customer invoice, chosen on the
// periodisk sammanställning: stored beside the verifikat, which is not
// changed. Rules in lib/reports/eu-sale-buyer.ts, shared with the v1
// operation journal-entries.set-eu-sale-buyer and gnubok_set_eu_sale_buyer.
export const PUT = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.eu_sale_buyer',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params

    const result = await validateBody(request, SetEuSaleBuyerSchema)
    if (!result.success) return result.response

    const outcome = await setEuSaleBuyer({ supabase, companyId, userId: user.id, log }, id, result.data.customer_id)
    if (!outcome.ok) return sessionFailureResponse(outcome, log, requestId)
    if (outcome.dryRun) return NextResponse.json({ data: outcome.preview })

    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true, uuidParams: { id: 'JOURNAL_ENTRY_NOT_FOUND' } },
)
