/**
 * POST /api/v1/companies/{companyId}/mileage-trips/book: book a period's
 * draft körjournal trips as one milersättning verifikat
 * (operation mileage-trips.book).
 *
 * Contract, docs and rules in src/lib/operations/mileage-trips.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { mileageTripsBook } from '@/lib/operations/mileage-trips'

export const POST = v1OperationHandler(mileageTripsBook)
