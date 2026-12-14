import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { loadFyllnadsinbetalningEstimate } from '@/lib/tax/fyllnadsinbetalning-estimate'

const querySchema = z.object({ fiscal_period_id: z.string().uuid().optional() })

/**
 * GET /api/tax-deadlines/fyllnadsinbetalning
 *
 * The fyllnadsinbetalning estimate for an aktiebolag or ekonomisk förening
 * (lib/tax/fyllnadsinbetalning-estimate.ts): the slutlig skatt the books give
 * a räkenskapsår that has ended against its debiterad F-skatt, and what to
 * pay in by the two fyllnadsinbetalning days. `fiscal_period_id` names the
 * räkenskapsår, one that has ended (409 for a running one); without it, the
 * latest one that has ended whose later day is still ahead. `data` is null for a form that files no INK2 and when there is
 * no such räkenskapsår. Read only: nothing is booked or filed.
 */
export const GET = withRouteContext(
  'tax.fyllnadsinbetalning_estimate',
  async (request, { supabase, companyId, log, requestId }) => {
    const query = validateQuery(request, querySchema)
    if (!query.success) return query.response

    try {
      const estimate = await loadFyllnadsinbetalningEstimate(supabase, companyId!, {
        fiscalPeriodId: query.data.fiscal_period_id,
        todayIso: todayIsoStockholm(),
      })
      if (estimate === 'not_found') return errorResponseFromCode('PERIOD_NOT_FOUND', log, { requestId })
      if (estimate === 'not_ended') return errorResponseFromCode('FYLLNADSINBETALNING_YEAR_NOT_ENDED', log, { requestId })
      return NextResponse.json({ data: estimate })
    } catch (err) {
      log.error('fyllnadsinbetalning estimate failed', err as Error)
      return errorResponseFromCode('TAX_DECL_GENERATION_FAILED', log, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  },
)
