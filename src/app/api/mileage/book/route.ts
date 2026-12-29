import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { BookMileagePeriodSchema } from '@/lib/api/schemas'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { bookMileagePeriod } from '@/lib/mileage/mileage-service'

export const POST = withRouteContext(
  'mileage.book',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, BookMileagePeriodSchema)
    if (!validation.success) return validation.response
    const body = validation.data

    const result = await bookMileagePeriod(supabase, companyId, user.id, {
      from: body.from,
      to: body.to,
      entryDate: body.entry_date,
      counterAccount: body.counter_account,
      employeeId: body.employee_id,
    })

    if (!result.ok) {
      if (result.code === 'NO_TRIPS') {
        return NextResponse.json(
          { error: 'Inga obokförda resor i den valda perioden' },
          { status: 400 }
        )
      }
      if (result.code === 'MIXED_EMPLOYEES') {
        return NextResponse.json(
          { error: 'Resorna i perioden gäller flera anställda. Bokför per anställd.' },
          { status: 400 }
        )
      }
      if (result.code === 'COUNTER_ACCOUNT_NOT_ALLOWED') {
        return NextResponse.json(
          {
            error: `Motkontot passar inte resorna. Välj ${result.allowed.join(' eller ')}.`,
            allowed: result.allowed,
          },
          { status: 400 }
        )
      }
      if (result.code === 'PERIOD_NOT_OPEN') {
        return NextResponse.json(
          { error: 'Bokföringsdatumet ligger i en stängd eller låst period' },
          { status: 400 }
        )
      }
      // STAMP_FAILED: the verifikat exists but some trips did not get its link.
      // The answer names it, so the user does not book the period twice.
      if (result.code === 'STAMP_FAILED') {
        log.error('mileage stamp failed after verifikat creation', undefined, {
          operation: 'mileage.book',
          companyId,
          entityType: 'journal_entry',
          entityId: result.journalEntryId,
        })
        return errorResponseFromCode('MILEAGE_STAMP_FAILED', log, {
          requestId,
          details: { journal_entry_id: result.journalEntryId, voucher: result.voucher },
        })
      }
      // CLAIM_LOST or TRIPS_CHANGED
      return NextResponse.json(
        { error: 'Körjournalen ändrades samtidigt av en annan bokning. Ladda om och försök igen.' },
        { status: 409 }
      )
    }

    return NextResponse.json({
      data: {
        journal_entry_id: result.journalEntryId,
        voucher_series: result.voucherSeries,
        voucher_number: result.voucherNumber,
        trip_count: result.tripCount,
        total_amount: result.totalAmount,
        summaries: result.summaries,
      },
    })
  },
  { requireWrite: true }
)
