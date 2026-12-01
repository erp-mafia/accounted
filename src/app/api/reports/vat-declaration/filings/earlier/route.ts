import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody, validateQuery } from '@/lib/api/validate'
import { EarlierVatPeriodsQuerySchema, MarkEarlierVatFilingsSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { listEarlierVatPeriods, markEarlierVatPeriodsFiled } from '@/lib/vat/filing-record-store'

/**
 * /api/reports/vat-declaration/filings/earlier
 *
 * Marks every earlier VAT period as filed in one step, for a company that
 * declared them in its previous program or on skatteverket.se. Each period
 * gets the record "Markera som inlämnad" gives one period (POST on
 * ../filings); periods already filed, or with a declaration started through
 * the Skatteverket connection, are left as is.
 *
 *   GET  ?period_type -> { data: { periods: EarlierVatPeriod[] } }
 *        every ended period of the books in that cadence, oldest first, with
 *        its state (unfiled, filed, connection): what the dialog counts from.
 *   POST { period_type, year, period, from?: { year, period } }
 *        -> { data: { marked: VatFilingRecord[] } }
 *        marks the unfiled periods from `from` (else the first of the books)
 *        up to and including the one named, in the company's saved
 *        redovisningsperiod only (400 VAT_FILING_CADENCE_MISMATCH otherwise).
 */
export const GET = withRouteContext('report.vat_filings.earlier', async (request, ctx) => {
  const { supabase, companyId } = ctx
  const validation = validateQuery(request, EarlierVatPeriodsQuerySchema)
  if (!validation.success) return validation.response
  const periods = await listEarlierVatPeriods(supabase, companyId!, validation.data.period_type)
  return NextResponse.json({ data: { periods } })
})

export const POST = withRouteContext(
  'report.vat_filings.mark_earlier',
  async (request, ctx) => {
    const { supabase, companyId, user, log, requestId } = ctx
    const validation = await validateBody(request, MarkEarlierVatFilingsSchema)
    if (!validation.success) return validation.response
    const body = validation.data

    const result = await markEarlierVatPeriodsFiled(supabase, companyId!, {
      periodType: body.period_type,
      year: body.year,
      period: body.period,
      from: body.from,
      userId: user.id,
    })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: { marked: result.marked } })
  },
  { requireWrite: true },
)
