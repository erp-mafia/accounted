/**
 * Körjournal (mileage trip log) operations: list the trips, log a new
 * one, and book a period's draft trips as milersättning. A trip is underlag,
 * not a verifikat: it stays a draft until the period is booked as
 * milersättning (mileage-trips.book) or pushed to a salary run. Rules live
 * in lib/mileage/mileage-service.ts.
 *
 * No `mcp` binding yet: the hand-written gnubok_list_mileage_trips,
 * gnubok_log_mileage_trip and gnubok_book_mileage_period tools in the MCP
 * extension still serve that door; moving them onto these operations is a
 * separate change.
 */
import { z } from 'zod'
import { BookMileagePeriodSchema, CreateMileageTripSchema } from '@/lib/api/schemas'
import {
  bookMileagePeriod,
  type BookMileageResult,
  MILEAGE_TAXFREE_ACCOUNT,
  createTrip,
  listTrips,
  previewMileagePeriod,
  summarizeTrips,
} from '@/lib/mileage/mileage-service'
import { storedDistanceKm } from '@/lib/mileage/stored-distance'
import { MILEAGE_COUNTER_ACCOUNTS } from '@/lib/mileage/counter-accounts'
import { loadPayrollConfig, PayrollConfigMissingError, type PayrollConfig } from '@/lib/salary/payroll-config'
import { roundOre } from '@/lib/money'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import type { MileageTrip } from '@/types'
import { opensFiscalYearPitfall } from './fiscal-year-pitfall'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const VEHICLE_TYPE = z.enum(['own_car', 'company_car_fossil', 'company_car_electric'])

const MileageTripOut = z.object({
  mileage_trip_id: z.string().uuid(),
  trip_date: z.string(),
  vehicle_type: VEHICLE_TYPE.describe('own_car = egen bil; company_car_fossil / company_car_electric = förmånsbil.'),
  vehicle_registration: z.string().nullable(),
  odometer_start: z.number().int().nullable().describe('Odometer at departure, in km.'),
  odometer_end: z.number().int().nullable().describe('Odometer at arrival, in km.'),
  distance_km: z.number().describe('Distance in km, stored with one decimal.'),
  from_location: z.string(),
  to_location: z.string(),
  purpose: z.string().describe('Business purpose (ärende).'),
  visited: z.string().nullable().describe('Who or which company was visited.'),
  is_round_trip: z.boolean().describe('True when distance_km already covers the return leg.'),
  employee_id: z.string().uuid().nullable().describe('The employee who drove, or null for the owner.'),
  status: z.enum(['draft', 'booked']).describe('draft = not yet booked as milersättning; booked = in a verifikat or salary run.'),
  journal_entry_id: z.string().uuid().nullable().describe('The milersättning verifikat, once booked.'),
  created_at: z.string(),
})
type MileageTripOut = z.infer<typeof MileageTripOut>

function toPublicTrip(trip: MileageTrip): MileageTripOut {
  return {
    mileage_trip_id: trip.id,
    trip_date: trip.trip_date,
    vehicle_type: trip.vehicle_type,
    vehicle_registration: trip.vehicle_registration,
    odometer_start: trip.odometer_start == null ? null : Number(trip.odometer_start),
    odometer_end: trip.odometer_end == null ? null : Number(trip.odometer_end),
    // numeric(10,1) arrives from PostgREST as a string.
    distance_km: Number(trip.distance_km),
    from_location: trip.from_location,
    to_location: trip.to_location,
    purpose: trip.purpose,
    visited: trip.visited,
    is_round_trip: trip.is_round_trip,
    employee_id: trip.employee_id,
    status: trip.status,
    journal_entry_id: trip.journal_entry_id,
    created_at: trip.created_at,
  }
}

const sumKm = (trips: MileageTripOut[]) => roundOre(trips.reduce((sum, t) => sum + t.distance_km, 0))

const EXAMPLE_TRIP = {
  mileage_trip_id: '3b7e…',
  trip_date: '2026-10-14',
  vehicle_type: 'own_car',
  vehicle_registration: null,
  odometer_start: 48210,
  odometer_end: 48352,
  distance_km: 142,
  from_location: 'Kontoret, Uppsala',
  to_location: 'Kund AB, Stockholm',
  purpose: 'Kundmöte, uppstart av projekt',
  visited: 'Kund AB',
  is_round_trip: true,
  employee_id: null,
  status: 'draft',
  journal_entry_id: null,
  created_at: '2026-10-14T16:02:00Z',
}

const ISO_DATE = saneIsoDateSchema

export const mileageTripsList = defineOperation({
  id: 'mileage-trips.list',
  kind: 'read',
  scope: 'payroll:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List körjournal trips (mileage log) with total and unbooked distance.',
    description:
      'Returns the company\'s körjournal trips, newest trip_date first, each with route, distance, purpose, vehicle and status (draft = not yet booked as milersättning, booked = in a verifikat or a salary run). Filter by trip_date range (from, to inclusive), status or employee_id. total_km sums every listed trip; draft_km sums the unbooked ones. Not paginated: every matching trip is returned.',
    useWhen:
      'You show the trip log, check what is still unbooked before booking milersättning for a period, or need the underlag behind a milersättning verifikat.',
    doNotUseFor:
      'Expense claims (GET /expense-claims) or the milersättning amounts in a salary run (the salary-runs endpoints).',
    pitfalls: [
      'distance_km is kilometres; milersättning is paid per mil (10 km) at the schablon rate for the vehicle type.',
      'Trips without employee_id are the owner\'s; filtering on employee_id leaves them out.',
      'from and to filter on trip_date, not on when the trip was logged.',
    ],
    example: {
      request: { from: '2026-10-01', to: '2026-10-31', status: 'draft' },
      response: { data: { mileage_trips: [EXAMPLE_TRIP], total_km: 142, draft_km: 142 }, meta: META },
    },
  },
  input: z.object({
    from: ISO_DATE.optional().describe('First trip_date to include (YYYY-MM-DD).'),
    to: ISO_DATE.optional().describe('Last trip_date to include (YYYY-MM-DD).'),
    status: z.enum(['draft', 'booked']).optional().describe('draft = not yet booked, booked = booked.'),
    employee_id: z.string().uuid().optional().describe('Only this employee\'s trips.'),
  }),
  output: z.object({
    mileage_trips: z.array(MileageTripOut),
    total_km: z.number().describe('Sum of distance_km over the listed trips.'),
    draft_km: z.number().describe('Sum of distance_km over the listed trips still in draft.'),
  }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/mileage-trips' },
  run: async (ctx, input) => {
    const rows = await listTrips(ctx.supabase, ctx.companyId, {
      from: input.from,
      to: input.to,
      status: input.status,
      employeeId: input.employee_id,
    })
    const trips = rows.map(toPublicTrip)
    return {
      ok: true,
      data: {
        mileage_trips: trips,
        total_km: sumKm(trips),
        draft_km: sumKm(trips.filter((t) => t.status === 'draft')),
      },
    }
  },
})

type CreateInput = z.infer<typeof CreateMileageTripSchema>

/**
 * The tenancy check createTrip would otherwise throw as a plain Error (which
 * reaches a machine caller as a 500), answered as a registry code. It runs on
 * a dry run too, which writes nothing and so never reaches createTrip. The
 * förmånsbil registration rule needs no check here: the input schema refuses
 * it as a VALIDATION_ERROR before run() is reached.
 */
async function checkTrip(
  ctx: OperationContext,
  input: CreateInput,
): Promise<Extract<OperationOutcome<never>, { ok: false }> | null> {
  if (input.employee_id) {
    const { data: employee, error } = await ctx.supabase
      .from('employees')
      .select('id')
      .eq('company_id', ctx.companyId)
      .eq('id', input.employee_id)
      .maybeSingle()
    // A failed read has not shown the employee missing: let it surface as an error.
    if (error) throw new Error(`Failed to read employee: ${error.message}`)
    if (!employee) return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  }
  return null
}

/**
 * The schablon allowance the trip would add when booked, from the distance as
 * stored and through summarizeTrips, the rule the booking itself uses; null
 * when the year's rates are not loaded. Any other failure is an error, never
 * reported as missing rates.
 */
async function estimateAllowance(ctx: OperationContext, input: CreateInput, distanceKm: number) {
  let config: PayrollConfig
  try {
    config = await loadPayrollConfig(ctx.supabase, Number(input.trip_date.slice(0, 4)))
  } catch (err) {
    if (err instanceof PayrollConfigMissingError) return { rate_per_mil: null, estimated_allowance_sek: null }
    throw err
  }
  const [summary] = summarizeTrips([{ vehicle_type: input.vehicle_type, distance_km: distanceKm }], config)
  return { rate_per_mil: summary.rate_per_mil, estimated_allowance_sek: summary.amount }
}

export const mileageTripsCreate = defineOperation({
  id: 'mileage-trips.create',
  kind: 'write',
  scope: 'payroll:write',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Log a körjournal trip (mileage log entry).',
    description:
      'Records one business trip with what Skatteverket expects of a körjournal: date, start and destination, distance, purpose (ärende) and who was visited, plus odometer readings and the vehicle. The trip is saved as a draft; nothing is booked. Milersättning is booked later for a whole period at the tax-free schablon rate for the vehicle type. A förmånsbil trip must name the vehicle (vehicle_registration). Idempotent. Dry-runnable: the preview carries the schablon rate and the allowance the trip would add.',
    useWhen: 'A trip was driven in a private car or a förmånsbil for the business and should go into the körjournal.',
    doNotUseFor:
      'Fuel or parking receipts (expense claims or supplier invoices), or booking milersättning for a period (POST /mileage-trips/book).',
    pitfalls: [
      'distance_km is kilometres, not mil; it is stored rounded to one decimal.',
      'vehicle_type company_car_fossil or company_car_electric without vehicle_registration returns 400 VALIDATION_ERROR.',
      'is_round_trip only labels the trip: distance_km must already include the return leg.',
      'An employee_id from another company returns 404 EMPLOYEE_NOT_FOUND.',
      'odometer_end must be greater than odometer_start when both are sent.',
    ],
    example: {
      request: {
        trip_date: '2026-10-14',
        distance_km: 142,
        from_location: 'Kontoret, Uppsala',
        to_location: 'Kund AB, Stockholm',
        purpose: 'Kundmöte, uppstart av projekt',
        visited: 'Kund AB',
        is_round_trip: true,
        odometer_start: 48210,
        odometer_end: 48352,
      },
      response: { data: EXAMPLE_TRIP, meta: META },
    },
  },
  input: CreateMileageTripSchema,
  output: MileageTripOut,
  errorCodes: ['EMPLOYEE_NOT_FOUND'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/mileage-trips' },
  run: async (ctx, input, { dryRun }) => {
    const refused = await checkTrip(ctx, input)
    if (refused) return refused
    if (dryRun) {
      const distanceKm = storedDistanceKm(input.distance_km)
      return {
        ok: true,
        dryRun: true,
        preview: {
          trip_date: input.trip_date,
          vehicle_type: input.vehicle_type,
          vehicle_registration: input.vehicle_registration?.trim() || null,
          odometer_start: input.odometer_start ?? null,
          odometer_end: input.odometer_end ?? null,
          distance_km: distanceKm,
          from_location: input.from_location,
          to_location: input.to_location,
          purpose: input.purpose,
          visited: input.visited?.trim() || null,
          is_round_trip: input.is_round_trip,
          employee_id: input.employee_id ?? null,
          status: 'draft',
          ...(await estimateAllowance(ctx, input, distanceKm)),
        },
      }
    }
    const trip = await createTrip(ctx.supabase, ctx.companyId, ctx.userId, input)
    return { ok: true, created: true, data: toPublicTrip(trip) }
  },
})

const MileageBookSummary = z.object({
  vehicle_type: VEHICLE_TYPE,
  trip_count: z.number().int(),
  total_km: z.number(),
  total_mil: z.number().describe('total_km / 10.'),
  rate_per_mil: z.number().describe('The tax-free schablon for the vehicle type and year, in SEK per mil.'),
  amount: z.number().describe('total_mil × rate_per_mil, rounded to öre.'),
})

const MileageBookOut = z.object({
  journal_entry_id: z.string().uuid(),
  voucher_series: z.string().nullable(),
  voucher_number: z.number().int().nullable(),
  trip_count: z.number().int(),
  total_amount: z.number().describe('SEK debited to 7331 and credited to counter_account.'),
  counter_account: z.string(),
  mileage_trip_ids: z.array(z.string().uuid()).describe('The trips this verifikat booked; each is now status booked.'),
  summaries: z.array(MileageBookSummary),
})

type BookInput = z.infer<typeof BookMileagePeriodSchema>
type BookRefusal = Extract<OperationOutcome<never>, { ok: false }>

/** The service's refusals as registry codes, shared by the dry run and the booking. */
function bookRefusal(
  result: Extract<BookMileageResult, { ok: false }>,
  input: BookInput,
  ctx: OperationContext,
): BookRefusal {
  if (result.code === 'COUNTER_ACCOUNT_NOT_ALLOWED') {
    return { ok: false, code: 'MILEAGE_COUNTER_ACCOUNT_NOT_ALLOWED', details: { allowed: result.allowed } }
  }
  switch (result.code) {
    case 'NO_TRIPS':
      return { ok: false, code: 'MILEAGE_NO_DRAFT_TRIPS', details: { from: input.from, to: input.to } }
    case 'MIXED_EMPLOYEES':
      return { ok: false, code: 'MILEAGE_MIXED_EMPLOYEES' }
    case 'PERIOD_NOT_OPEN':
      return { ok: false, code: 'PERIOD_LOCKED', details: { entry_date: input.entry_date } }
    case 'TRIPS_CHANGED':
    case 'CLAIM_LOST':
      return { ok: false, code: 'MILEAGE_TRIPS_CHANGED' }
    case 'STAMP_FAILED':
      // The verifikat exists; say which so nobody books the period twice.
      ctx.log.error('mileage stamp failed after verifikat creation', undefined, {
        operation: 'mileage-trips.book',
        companyId: ctx.companyId,
        entityType: 'journal_entry',
        entityId: result.journalEntryId,
      })
      return { ok: false, code: 'MILEAGE_STAMP_FAILED', details: { journal_entry_id: result.journalEntryId, voucher: result.voucher } }
  }
}

export const mileageTripsBook = defineOperation({
  id: 'mileage-trips.book',
  kind: 'write',
  scope: 'bookkeeping:write',
  // Same tier as gnubok_book_mileage_period: the lines are fixed by rule
  // (7331 at the DB schablon, a whitelisted counter account), never supplied
  // by the caller.
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Book milersättning for a period: every draft körjournal trip in it as one verifikat.',
    description:
      'Books all draft trips with trip_date in [from, to] as one milersättning verifikat dated entry_date: debit 7331 (skattefria bilersättningar) per vehicle type at the tax-free schablon for the year, credit counter_account. Omitted, counter_account is the legal form\'s default for these trips (2820 skuld till anställda for an employee; for the owner, 2893 in an aktiebolag or 2018 egen insättning in an enskild firma); 1930 when the money has already been paid out. The trips become status booked and point at the verifikat. Dry-runnable: the preview lists the trips, the amounts and the counter account and carries a preview_token; send it back on the commit and the booking is refused with 409 PREVIEW_STALE if the trip set or any amount moved in between. Requires Idempotency-Key.',
    useWhen:
      'A period\'s trips are logged (POST /mileage-trips) and the milersättning should reach the books, typically once a month or before paying the employee.',
    doNotUseFor:
      'Paying milersättning through payroll: that goes as a salary-run line, and the same trips must not be booked here as well. Editing a booked trip: reverse the verifikat (POST /journal-entries/{id}/reverse) instead.',
    pitfalls: [
      'from and to must be in the same calendar year: the schablon is per year. A cross-year range is 400 VALIDATION_ERROR.',
      'A period with trips for more than one employee (owner trips count as one) is refused with 400 MILEAGE_MIXED_EMPLOYEES: pass employee_id and book each person separately, so every verifikat names its motpart (BFL 5 kap 7 §).',
      'entry_date must fall in an open, unlocked fiscal period, otherwise 400 PERIOD_LOCKED.',
      opensFiscalYearPitfall('An entry_date', 'opens_fiscal_year', '400 PERIOD_LOCKED as well'),
      'A counter_account the legal form does not allow for these trips is 400 MILEAGE_COUNTER_ACCOUNT_NOT_ALLOWED with details.allowed.',
      'Booked is final: a booked trip cannot be edited or deleted. Correct by reversing the verifikat.',
      'Send the dry run\'s preview_token on the commit so the booking equals what was shown; without it the commit books whatever is draft at that moment.',
    ],
    example: {
      request: { from: '2026-10-01', to: '2026-10-31', entry_date: '2026-10-31' },
      response: {
        data: {
          journal_entry_id: '9f1c…',
          voucher_series: 'A',
          voucher_number: 214,
          trip_count: 2,
          total_amount: 571.25,
          counter_account: MILEAGE_COUNTER_ACCOUNTS[0],
          mileage_trip_ids: ['3b7e…', '51d0…'],
          summaries: [
            { vehicle_type: 'own_car', trip_count: 2, total_km: 228.5, total_mil: 22.85, rate_per_mil: 25, amount: 571.25 },
          ],
        },
        meta: META,
      },
    },
  },
  input: BookMileagePeriodSchema,
  output: MileageBookOut,
  errorCodes: [
    'MILEAGE_NO_DRAFT_TRIPS',
    'MILEAGE_MIXED_EMPLOYEES',
    'MILEAGE_COUNTER_ACCOUNT_NOT_ALLOWED',
    'MILEAGE_TRIPS_CHANGED',
    'MILEAGE_STAMP_FAILED',
    'PERIOD_LOCKED',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/mileage-trips/book' },
  run: async (ctx, input, { dryRun }) => {
    const params = {
      from: input.from,
      to: input.to,
      entryDate: input.entry_date,
      counterAccount: input.counter_account ?? null,
      employeeId: input.employee_id,
    }
    if (dryRun) {
      const preview = await previewMileagePeriod(ctx.supabase, ctx.companyId, params)
      if (!preview.ok) return bookRefusal(preview, input, ctx)
      return {
        ok: true,
        dryRun: true,
        preview: {
          entry_date: input.entry_date,
          ...(preview.opensFiscalYear ? { opens_fiscal_year: preview.opensFiscalYear } : {}),
          trip_count: preview.trips.length,
          total_amount: preview.totalAmount,
          debit_account: MILEAGE_TAXFREE_ACCOUNT,
          counter_account: preview.counterAccount,
          // In the preview so the preview_token pins the exact trip set.
          mileage_trip_ids: preview.trips.map((t) => t.id),
          summaries: preview.summaries,
        },
      }
    }
    const result = await bookMileagePeriod(ctx.supabase, ctx.companyId, ctx.userId, params)
    if (!result.ok) return bookRefusal(result, input, ctx)
    return {
      ok: true,
      created: true,
      data: {
        journal_entry_id: result.journalEntryId,
        voucher_series: result.voucherSeries,
        voucher_number: result.voucherNumber,
        trip_count: result.tripCount,
        total_amount: result.totalAmount,
        counter_account: result.counterAccount,
        mileage_trip_ids: result.tripIds,
        summaries: result.summaries,
      },
    }
  },
})
