import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  CreateMileageTripInput,
  MileagePeriodSummary,
  MileageTrip,
  MileageVehicleType,
} from '@/types'
import { loadPayrollConfig, type PayrollConfig } from '@/lib/salary/payroll-config'
import { baseLineItemAccount } from '@/lib/salary/account-mapping'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from '@/lib/salary/invalidate-calculation'
import { payslipLineFlags } from '@/lib/salary/line-item-roles'
import { runDeviationWindow, type RunDeviationSource } from '@/lib/salary/deviation-period'
import { runNoLongerOpen, whileRunOpen } from '@/lib/salary/open-run'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { checkBookingPeriod, fiscalPeriodForBooking } from '@/lib/bookkeeping/booking-period'
import type { FiscalYearRange } from '@/lib/bookkeeping/suggest-fiscal-period'
import { roundOre, sumOre } from '@/lib/money'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { storedDistanceKm } from './stored-distance'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import {
  isOwnerDeposit,
  resolveMileageCounterAccount,
  type MileageCounterAccount,
} from '@/lib/mileage/counter-accounts'
import type { EntityType } from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { postingPort } from '@/lib/posting/port'
import { categoryForTemplateGroup } from '@/lib/posting/categories'
import { mappingVersion } from '@/lib/posting/mapping-version'
import type { BusinessEventDraft } from '@/lib/posting/types'

/**
 * Körjournal service: trip log per Skatteverket documentation requirements
 * and milersättning booking.
 *
 * Rates come from the DB-driven payroll config (salary_payroll_config), never
 * hardcoded. V1 always reimburses at exactly the tax-free schablon, so no
 * taxable excess arises; the 7332 path exists in the salary module for
 * companies that pay above schablon through payroll.
 */

const KM_PER_MIL = 10

/** BAS 7331: skattefria bilersättningar. */
export const MILEAGE_TAXFREE_ACCOUNT = baseLineItemAccount('mileage_taxfree')

const round2 = roundOre

export function ratePerMil(config: PayrollConfig, vehicleType: MileageVehicleType): number {
  switch (vehicleType) {
    case 'own_car':
      return config.milersattningEgenBil
    case 'company_car_fossil':
      return config.milersattningFormansbilFossil
    case 'company_car_electric':
      return config.milersattningFormansbilEl
  }
}

const VEHICLE_TYPE_LABELS: Record<MileageVehicleType, string> = {
  own_car: 'egen bil',
  company_car_fossil: 'förmånsbil (bensin/diesel)',
  company_car_electric: 'förmånsbil (el)',
}

/**
 * Aggregate trips into per-vehicle-type totals at the schablon rate.
 * Amounts are rounded once per vehicle-type group (cents-integer math),
 * so the group amounts sum exactly to the verifikat total.
 */
export function summarizeTrips(
  trips: Pick<MileageTrip, 'vehicle_type' | 'distance_km'>[],
  config: PayrollConfig
): MileagePeriodSummary[] {
  const groups = new Map<MileageVehicleType, { km: number; count: number }>()
  for (const trip of trips) {
    const group = groups.get(trip.vehicle_type) || { km: 0, count: 0 }
    group.km = round2(group.km + Number(trip.distance_km))
    group.count += 1
    groups.set(trip.vehicle_type, group)
  }

  const summaries: MileagePeriodSummary[] = []
  for (const [vehicleType, group] of groups) {
    const mil = round2(group.km / KM_PER_MIL)
    const rate = ratePerMil(config, vehicleType)
    summaries.push({
      vehicle_type: vehicleType,
      trip_count: group.count,
      total_km: group.km,
      total_mil: mil,
      rate_per_mil: rate,
      amount: round2(mil * rate),
    })
  }
  return summaries.sort((a, b) => a.vehicle_type.localeCompare(b.vehicle_type))
}

export interface ListTripsFilter {
  from?: string
  to?: string
  status?: 'draft' | 'booked'
  employeeId?: string
}

export async function listTrips(
  supabase: SupabaseClient,
  companyId: string,
  filter: ListTripsFilter = {}
): Promise<MileageTrip[]> {
  return fetchAllRows<MileageTrip>(({ from, to }) => {
    let query = supabase
      .from('mileage_trips')
      .select('*')
      .eq('company_id', companyId)
      .order('trip_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(from, to)
    if (filter.from) query = query.gte('trip_date', filter.from)
    if (filter.to) query = query.lte('trip_date', filter.to)
    if (filter.status) query = query.eq('status', filter.status)
    if (filter.employeeId) query = query.eq('employee_id', filter.employeeId)
    return query
  })
}

export async function createTrip(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: CreateMileageTripInput
): Promise<MileageTrip> {
  // A körjournal for a förmånsbil must identify the vehicle: the schablon
  // rate depends on which car was driven, and Skatteverket expects the
  // underlag to name it. Own-car trips may omit it (single private vehicle).
  if ((input.vehicle_type ?? 'own_car') !== 'own_car' && !input.vehicle_registration?.trim()) {
    throw new Error('Ange registreringsnummer för förmånsbilen')
  }
  // The foreign key holds the employee to this company; checked here too, so
  // that the answer is a sentence.
  if (input.employee_id) {
    const { data: employee } = await supabase
      .from('employees')
      .select('id')
      .eq('company_id', companyId)
      .eq('id', input.employee_id)
      .maybeSingle()
    if (!employee) {
      throw new Error('Den anställda hittades inte i företaget')
    }
  }
  const { data, error } = await supabase
    .from('mileage_trips')
    .insert({
      company_id: companyId,
      user_id: userId,
      employee_id: input.employee_id || null,
      trip_date: input.trip_date,
      vehicle_type: input.vehicle_type || 'own_car',
      vehicle_registration: input.vehicle_registration?.trim() || null,
      odometer_start: input.odometer_start ?? null,
      odometer_end: input.odometer_end ?? null,
      // The column is numeric(10,1): round to what will actually be stored.
      distance_km: storedDistanceKm(input.distance_km),
      from_location: input.from_location.trim(),
      to_location: input.to_location.trim(),
      purpose: input.purpose.trim(),
      visited: input.visited?.trim() || null,
      is_round_trip: input.is_round_trip ?? false,
      notes: input.notes?.trim() || null,
      created_via: input.created_via || 'manual',
    })
    .select()
    .single()

  if (error || !data) {
    throw new Error(`Failed to create mileage trip: ${error?.message ?? 'no row returned'}`)
  }
  return data as MileageTrip
}

export type BookMileageResult =
  | {
      ok: true
      journalEntryId: string
      voucherNumber: number | null
      voucherSeries: string | null
      tripCount: number
      /** The account credited. */
      counterAccount: MileageCounterAccount
      /** The trips the verifikat booked. */
      tripIds: string[]
      totalAmount: number
      summaries: MileagePeriodSummary[]
    }
  | {
      ok: false
      code:
        | 'NO_TRIPS'
        | 'MIXED_EMPLOYEES'
        | 'PERIOD_NOT_OPEN'
        | 'CLAIM_LOST'
        | 'TRIPS_CHANGED'
    }
  | {
      ok: false
      /** The verifikat is posted, but not every trip got its link. */
      code: 'STAMP_FAILED'
      journalEntryId: string
      voucher: string
    }
  | {
      ok: false
      code: 'COUNTER_ACCOUNT_NOT_ALLOWED'
      /** What the company may credit for these trips, the default first. */
      allowed: MileageCounterAccount[]
    }

/**
 * The business event of a milersättning booking (kind
 * expense.mileage_allowance), for the posting port: recorded while
 * POSTING_EVENTS is shadow or strict, never built while it is off. Pure.
 * Filed under the booking template family of 7331 milersättning
 * (personnel); the employee is a party by type and id, the owner's own trips
 * name nobody.
 */
export function mileageBusinessEvent(args: {
  entryDate: string
  employeeId: string | null
  totalAmount: number
  linkBasis: LinkBasisColumns
}): BusinessEventDraft {
  return {
    kind: 'expense.mileage_allowance',
    category: categoryForTemplateGroup('personnel'),
    occurredOn: args.entryDate,
    party: args.employeeId ? { type: 'employee', id: args.employeeId } : null,
    // Schablon amounts: always the ledger currency.
    currency: 'SEK',
    amount: Math.abs(args.totalAmount),
    amountSek: Math.abs(args.totalAmount),
    evidence: { link_basis: args.linkBasis.link_basis, link_evidence: args.linkBasis.link_evidence ?? undefined },
    pendingOperationId: args.linkBasis.link_evidence?.pending_operation_id ?? null,
    mappingVersion: mappingVersion('mileageAllowance'),
    jurisdiction: 'SE',
  }
}

export type MileagePeriodPreview =
  | {
      ok: true
      trips: MileageTrip[]
      entityType: EntityType
      counterAccount: MileageCounterAccount
      /** '' for the year the booking opens (opensFiscalYear), which has no id yet. */
      periodId: string
      opensFiscalYear?: FiscalYearRange
      summaries: MileagePeriodSummary[]
      totalAmount: number
      totalMil: number
    }
  | {
      ok: false
      code: 'NO_TRIPS' | 'MIXED_EMPLOYEES' | 'PERIOD_NOT_OPEN' | 'TRIPS_CHANGED'
    }
  | {
      ok: false
      code: 'COUNTER_ACCOUNT_NOT_ALLOWED'
      /** What the company may credit for these trips, the default first. */
      allowed: MileageCounterAccount[]
    }

/**
 * What bookMileagePeriod would book for [from, to], read only: the draft
 * trips, the counter account, the open period and the schablon amounts. The
 * booking runs exactly this before it claims the trips, so a dry run (v1)
 * and the booking itself cannot compute different verifikat.
 */
export async function previewMileagePeriod(
  supabase: SupabaseClient,
  companyId: string,
  params: {
    from: string
    to: string
    counterAccount?: string | null
    entryDate: string
    entityType?: EntityType | null
    employeeId?: string
    expectedTripIds?: string[]
  }
): Promise<MileagePeriodPreview> {
  const trips = await listTrips(supabase, companyId, {
    from: params.from,
    to: params.to,
    status: 'draft',
    employeeId: params.employeeId,
  })
  if (trips.length === 0) {
    return { ok: false, code: 'NO_TRIPS' }
  }

  if (params.expectedTripIds) {
    const expected = new Set(params.expectedTripIds)
    const actual = new Set(trips.map((t) => t.id))
    const sameSet =
      expected.size === actual.size && [...expected].every((id) => actual.has(id))
    if (!sameSet) {
      return { ok: false, code: 'TRIPS_CHANGED' }
    }
  }

  // BFL 5 kap 6-7 §: the verifikat must identify its motpart. A single lump
  // credit on 2820 covering several employees' reimbursements loses that, so
  // a period spanning more than one employee (unassigned trips count as the
  // owner's) must be booked per employee via the employeeId filter.
  const distinctEmployees = new Set(trips.map((t) => t.employee_id ?? 'unassigned'))
  if (distinctEmployees.size > 1) {
    return { ok: false, code: 'MIXED_EMPLOYEES' }
  }

  const entityType = await resolveCompanyEntityType(supabase, companyId, params.entityType)
  const ownerTrips = trips.every((t) => !t.employee_id)
  const counter = resolveMileageCounterAccount(entityType, ownerTrips, params.counterAccount)
  if (!counter.ok) {
    return { ok: false, code: 'COUNTER_ACCOUNT_NOT_ALLOWED', allowed: counter.allowed }
  }

  const period = await checkBookingPeriod(supabase, companyId, params.entryDate)
  if (period.locked || (!period.fiscal_period_id && !period.opens_fiscal_year)) {
    return { ok: false, code: 'PERIOD_NOT_OPEN' }
  }

  // Date-only strings parse as UTC midnight; getFullYear() reads local time
  // and lands in the previous year for January dates in negative UTC offsets.
  const config = await loadPayrollConfig(supabase, Number(params.to.slice(0, 4)))
  const summaries = summarizeTrips(trips, config)
  return {
    ok: true,
    trips,
    entityType,
    counterAccount: counter.account,
    periodId: period.fiscal_period_id ?? '',
    ...(period.opens_fiscal_year ? { opensFiscalYear: period.opens_fiscal_year } : {}),
    summaries,
    totalAmount: round2(summaries.reduce((sum, s) => sum + s.amount, 0)),
    totalMil: round2(summaries.reduce((sum, s) => sum + s.total_mil, 0)),
  }
}

/**
 * How long a booking may hold its claim. An older claim with no verifikat
 * link is a crashed booking's, and a booking that posted its verifikat did so
 * within this time of claiming the trips.
 */
const CLAIM_STALE_MS = 5 * 60 * 1000

/** The head of a milersättning verifikationstext: the period it books. */
function mileageEntryHead(from: string, to: string): string {
  return `Milersättning ${from} till ${to}`
}

/** The period a verifikationstext written by mileageEntryHead names. */
const MILEAGE_ENTRY_HEAD = /^Milersättning (\d{4}-\d{2}-\d{2}) till (\d{4}-\d{2}-\d{2})/

type ClaimedTrip = { id: string; trip_date: string; updated_at: string }
type PostedMileageEntry = { description: string | null; created_at: string }

/**
 * Whether a posted milersättning verifikat may hold a claimed trip that no
 * verifikat id was stamped on. The verifikat is posted before its trips are
 * stamped, so a failed stamp, or a process that stopped between the two,
 * leaves the trips claimed and unlinked while the verifikat stands. That
 * verifikat was drafted after the claim and within the claim window (a booked
 * trip is frozen, so the claim is its last write), and its text names a
 * period holding the trip's date. A text that no longer reads as a period may
 * still hold the trip.
 */
function heldByPostedEntry(trip: ClaimedTrip, entries: PostedMileageEntry[]): boolean {
  const claimedAt = Date.parse(trip.updated_at)
  return entries.some((entry) => {
    const createdAt = Date.parse(entry.created_at)
    if (createdAt < claimedAt || createdAt > claimedAt + CLAIM_STALE_MS) return false
    const period = MILEAGE_ENTRY_HEAD.exec(entry.description ?? '')
    return !period || (period[1] <= trip.trip_date && trip.trip_date <= period[2])
  })
}

/**
 * Release orphaned claims from a crashed earlier booking (status booked, no
 * verifikat link, no salary run) so their trips become bookable again. The
 * age guard keeps a concurrent in-flight booking's claim safe. A claim a
 * posted verifikat may hold (heldByPostedEntry) stays booked: released, its
 * trips would be booked a second time. When the verifikat cannot be read,
 * the claim stays too.
 */
async function releaseOrphanedClaims(
  supabase: SupabaseClient,
  companyId: string,
  from: string,
  to: string
): Promise<void> {
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS).toISOString()
  const { data: candidates, error } = await supabase
    .from('mileage_trips')
    .select('id, trip_date, updated_at')
    .eq('company_id', companyId)
    .eq('status', 'booked')
    .is('journal_entry_id', null)
    .is('salary_run_id', null)
    .lt('updated_at', staleBefore)
    .gte('trip_date', from)
    .lte('trip_date', to)
  if (error || !candidates) return

  // One claim is one statement, so its trips share their claim time.
  const claims = new Map<string, ClaimedTrip[]>()
  for (const trip of candidates as ClaimedTrip[]) {
    if (!Number.isFinite(Date.parse(trip.updated_at))) continue
    claims.set(trip.updated_at, [...(claims.get(trip.updated_at) ?? []), trip])
  }

  const releasable: string[] = []
  for (const [claimTime, trips] of claims) {
    const claimedAt = Date.parse(claimTime)
    const { data: entries, error: entryError } = await supabase
      .from('journal_entries')
      .select('description, created_at')
      .eq('company_id', companyId)
      .eq('status', 'posted')
      .like('description', 'Milersättning % till %')
      .gte('created_at', new Date(claimedAt).toISOString())
      .lte('created_at', new Date(claimedAt + CLAIM_STALE_MS).toISOString())
    if (entryError) continue
    for (const trip of trips) {
      if (!heldByPostedEntry(trip, (entries ?? []) as PostedMileageEntry[])) releasable.push(trip.id)
    }
  }
  if (releasable.length === 0) return

  await supabase
    .from('mileage_trips')
    .update({ status: 'draft' })
    .eq('company_id', companyId)
    .eq('status', 'booked')
    .is('journal_entry_id', null)
    .is('salary_run_id', null)
    .lt('updated_at', staleBefore)
    .in('id', releasable)
}

/**
 * Book all draft trips in [from, to] as one milersättning verifikat:
 * debit 7331 per vehicle type, credit the counter account the legal form
 * allows for these trips (mileageCounterAccounts: 2820 skuld till anställda,
 * the owner's account, or 1930 when the payout already left the bank; an
 * enskild firma owner's own trips credit 2018 Övriga egna insättningar).
 * Omitted, the form's default is used. Trips are stamped booked + linked to
 * the verifikat afterwards; the trip rows are the körjournal underlag
 * (7-year retention via DB trigger).
 */
export async function bookMileagePeriod(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  params: {
    from: string
    to: string
    /** Omitted: the legal form's default for these trips. */
    counterAccount?: string | null
    entryDate: string
    /** Whatever the caller already loaded; resolveCompanyEntityType reads the company otherwise. */
    entityType?: EntityType | null
    employeeId?: string
    createdVia?: 'manual' | 'mcp'
    /**
     * When set (staged MCP approvals), the commit only proceeds if the
     * current draft-trip set matches exactly what was previewed at staging
     * time: otherwise the approved amount and the booked amount could drift.
     */
    expectedTripIds?: string[]
  }
): Promise<BookMileageResult> {
  // Rates are per calendar year; a period spanning a year boundary would book
  // every trip at one year's schablon. Callers book per year (schema-enforced
  // in the API; belt-and-braces here for direct service callers).
  if (params.from.slice(0, 4) !== params.to.slice(0, 4)) {
    throw new Error('Milersättning bokförs per kalenderår: dela upp perioden per år')
  }

  await releaseOrphanedClaims(supabase, companyId, params.from, params.to)

  const preview = await previewMileagePeriod(supabase, companyId, params)
  if (!preview.ok) return preview
  const { trips, entityType, counterAccount, periodId, summaries, totalAmount, totalMil } = preview

  // Name the motpart in the verifikationstext when the period is scoped to an
  // employee (BFL 5 kap 7 §): the trip rows carry the id, the verifikat the name.
  let motpart = ''
  const employeeId = params.employeeId ?? trips[0].employee_id
  if (employeeId) {
    const { data: employee } = await supabase
      .from('employees')
      .select('first_name, last_name')
      .eq('company_id', companyId)
      .eq('id', employeeId)
      .maybeSingle()
    if (employee) motpart = `, ${employee.first_name} ${employee.last_name}`
  }

  // Claim the trips BEFORE creating the verifikat: the draft→booked CAS is
  // what makes a concurrent second booking (double-click, retry, two users)
  // lose the race instead of producing a duplicate verifikat for the same
  // trips. A partially lost race (someone claimed a subset first) aborts and
  // reverts rather than booking a set nobody previewed.
  const tripIds = trips.map((t) => t.id)
  const { data: claimed, error: claimError } = await supabase
    .from('mileage_trips')
    .update({ status: 'booked' })
    .eq('company_id', companyId)
    .eq('status', 'draft')
    .in('id', tripIds)
    .select('id')

  if (claimError) {
    throw new Error(`Failed to claim mileage trips: ${claimError.message}`)
  }
  const claimedIds = (claimed ?? []).map((row) => row.id as string)
  const revertClaim = async () => {
    if (claimedIds.length === 0) return
    await supabase
      .from('mileage_trips')
      .update({ status: 'draft' })
      .eq('company_id', companyId)
      .eq('status', 'booked')
      .is('journal_entry_id', null)
      .in('id', claimedIds)
  }
  if (claimedIds.length !== tripIds.length) {
    // A concurrent booking claimed part of the set first: distinct from
    // "nothing to book" so the caller can say "reload and retry".
    await revertClaim()
    return { ok: false, code: 'CLAIM_LOST' }
  }

  let entry
  try {
    const fiscalPeriodId = periodId || (await fiscalPeriodForBooking(supabase, companyId, params.entryDate))
    if (!fiscalPeriodId) {
      await revertClaim()
      return { ok: false, code: 'PERIOD_NOT_OPEN' }
    }
    // Posting port (step 2): the engine gets the input unchanged; while
    // POSTING_EVENTS is shadow or strict the expense.mileage_allowance event
    // is recorded first and linked to the draft before a number is drawn.
    entry = await postingPort.postJournalEntry({
      supabase,
      companyId,
      userId,
      // Built only while the port is on: off, the call is the one it was.
      event: () =>
        mileageBusinessEvent({
          entryDate: params.entryDate,
          employeeId: employeeId ?? null,
          totalAmount,
          linkBasis: linkBasisColumns('user_created'),
        }),
      input: {
        fiscal_period_id: fiscalPeriodId,
        entry_date: params.entryDate,
        description: `${mileageEntryHead(params.from, params.to)} (${trips.length} resor, ${totalMil} mil${motpart})`,
        source_type: 'manual',
        lines: [
          ...summaries.map((s) => ({
            account_number: MILEAGE_TAXFREE_ACCOUNT,
            debit_amount: s.amount,
            credit_amount: 0,
            line_description: `Milersättning ${VEHICLE_TYPE_LABELS[s.vehicle_type]}: ${s.total_mil} mil × ${s.rate_per_mil} kr`,
          })),
          {
            account_number: counterAccount,
            debit_amount: 0,
            credit_amount: totalAmount,
            line_description: isOwnerDeposit(entityType, counterAccount)
              ? 'Milersättning, egen insättning'
              : 'Milersättning att utbetala',
          },
        ],
      },
    })
  } catch (err) {
    // The verifikat may be posted: the answer to the commit was lost (no code,
    // or PostgREST's own lost connection), and so was the read that settles it. Released, the trips could be booked twice;
    // kept, releaseOrphanedClaims frees them later unless a verifikat holds them.
    const mayBePosted =
      err instanceof BookkeepingDatabaseError &&
      (err.postedEntryId || (err.operation === 'commit_entry' && (!err.pgCode || err.pgCode === 'PGRST001')))
    if (!mayBePosted) await revertClaim()
    throw err
  }

  const { data: linked, error: linkError } = await supabase
    .from('mileage_trips')
    .update({ journal_entry_id: entry.id })
    .eq('company_id', companyId)
    .eq('status', 'booked')
    .in('id', claimedIds)
    .select('id')

  if (linkError || !linked || linked.length !== claimedIds.length) {
    // The verifikat exists and the trips are booked, but some rows lost the
    // entry link. Surface loudly so the körjournal can be repaired.
    return { ok: false, code: 'STAMP_FAILED', journalEntryId: entry.id, voucher: formatVoucher(entry) }
  }

  return {
    ok: true,
    journalEntryId: entry.id,
    voucherNumber: entry.voucher_number ?? null,
    voucherSeries: entry.voucher_series ?? null,
    tripCount: trips.length,
    counterAccount,
    tripIds: claimedIds,
    totalAmount,
    summaries,
  }
}

export type PushToSalaryRunResult =
  | { ok: true; tripCount: number; totalAmount: number; summaries: MileagePeriodSummary[] }
  | {
      ok: false
      code:
        | 'NO_TRIPS'
        | 'RUN_NOT_FOUND'
        | 'RUN_NOT_EDITABLE'
        | 'EMPLOYEE_NOT_IN_RUN'
        | 'CLAIM_LOST'
    }

/**
 * Push the period's draft trips into a draft/review salary run as
 * mileage_taxfree line items (kostnadsersättning: not taxable, no avgifter,
 * not semesterlönegrundande). The salary run's own booking flow then carries
 * the amounts into the verifikat and AGI.
 */
export async function pushMileageToSalaryRun(
  supabase: SupabaseClient,
  companyId: string,
  params: {
    runId: string
    employeeId: string
    from: string
    to: string
    includeUnassigned?: boolean
  }
): Promise<PushToSalaryRunResult> {
  const { data: run } = await supabase
    .from('salary_runs')
    .select('id, status')
    .eq('id', params.runId)
    .eq('company_id', companyId)
    .single()
  if (!run) return { ok: false, code: 'RUN_NOT_FOUND' }
  if (run.status !== 'draft' && run.status !== 'review') {
    return { ok: false, code: 'RUN_NOT_EDITABLE' }
  }

  const { data: sre } = await supabase
    .from('salary_run_employees')
    .select('id')
    .eq('salary_run_id', params.runId)
    .eq('employee_id', params.employeeId)
    .eq('company_id', companyId)
    .single()
  if (!sre) return { ok: false, code: 'EMPLOYEE_NOT_IN_RUN' }

  const all = await listTrips(supabase, companyId, {
    from: params.from,
    to: params.to,
    status: 'draft',
  })
  const includeUnassigned = params.includeUnassigned ?? true
  const trips = all.filter(
    (t) =>
      t.employee_id === params.employeeId || (includeUnassigned && t.employee_id === null)
  )
  if (trips.length === 0) return { ok: false, code: 'NO_TRIPS' }

  const config = await loadPayrollConfig(supabase, Number(params.to.slice(0, 4)))
  const summaries = summarizeTrips(trips, config)
  const totalAmount = round2(summaries.reduce((sum, s) => sum + s.amount, 0))

  const invalidated = await invalidateRunCalculation(supabase, companyId, { salaryRunEmployeeId: sre.id })
  if (invalidated) {
    throw new Error(`Failed to invalidate the salary run's calculation: ${invalidated.details.message}`)
  }

  // Each line names its trips: the insert books them onto the run in the same
  // statement, every trip or none, and deleting the line frees them again
  // (salary_line_claims_mileage_trips, salary_line_releases_mileage_trips).
  const { error: itemError } = await whileRunOpen(supabase.from('salary_line_items').insert(
    summaries.map((s, index) => ({
      salary_run_employee_id: sre.id,
      company_id: companyId,
      item_type: 'mileage_taxfree',
      description: `Milersättning ${VEHICLE_TYPE_LABELS[s.vehicle_type]} ${params.from} till ${params.to} (${s.trip_count} resor)`,
      quantity: s.total_mil,
      unit_price: s.rate_per_mil,
      amount: s.amount,
      ...payslipLineFlags('mileage_taxfree'),
      account_number: MILEAGE_TAXFREE_ACCOUNT,
      sort_order: 100 + index,
      source_mileage_trip_ids: trips.filter((t) => t.vehicle_type === s.vehicle_type).map((t) => t.id),
    })),
  ))
  if (itemError) {
    // Approved since the check above, or a trip booked since the read.
    if (runNoLongerOpen(itemError)) return { ok: false, code: 'RUN_NOT_EDITABLE' }
    if (itemError.message === 'MILEAGE_TRIPS_CHANGED') return { ok: false, code: 'CLAIM_LOST' }
    throw new Error(`Failed to add mileage line items: ${itemError.message}`)
  }
  await invalidateRunCalculationAgain(supabase, companyId, { salaryRunEmployeeId: sre.id })

  return { ok: true, tripCount: trips.length, totalAmount, summaries }
}

/** An employee's draft trips a salary run could pay, as the run's page offers them. */
export interface OpenRunMileage {
  employee_id: string
  trip_count: number
  total_amount: number
  /** The first and the last trip's date. */
  from: string
  to: string
  /** One per calendar year with trips, oldest first: what pushMileageToSalaryRun takes, since the rate is the year's. */
  periods: { from: string; to: string }[]
  /** Trips that name no employee are counted in, and go with the rest. */
  include_unassigned: boolean
}

/**
 * The draft trips each employee on the run has waiting, up to the last day
 * the run reads (runDeviationWindow), at the amounts pushMileageToSalaryRun
 * would add. No lower bound: a trip an earlier run missed is still owed.
 *
 * A trip that names no employee is offered only where it can be no one
 * else's: one employee on the run, and no waiting trip that names another.
 * Null when the company has no such run; empty when the run is past review.
 */
export async function listOpenMileageForRun(
  supabase: SupabaseClient,
  companyId: string,
  runId: string,
): Promise<OpenRunMileage[] | null> {
  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('id, status, period_year, period_month, deviation_period_start, deviation_period_end')
    .eq('id', runId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (runError) throw new Error(`Failed to read the salary run: ${runError.message}`)
  if (!run) return null
  if (run.status !== 'draft' && run.status !== 'review') return []

  const trips = await listTrips(supabase, companyId, { to: runDeviationWindow(run as RunDeviationSource).end, status: 'draft' })
  if (trips.length === 0) return []

  const onRun = await fetchAllRows<{ employee_id: string }>(({ from, to }) =>
    supabase
      .from('salary_run_employees')
      .select('employee_id')
      .eq('salary_run_id', runId)
      .eq('company_id', companyId)
      .order('id')
      .range(from, to))
  const unassignedGoTo =
    onRun.length === 1 && trips.every((t) => t.employee_id === null || t.employee_id === onRun[0].employee_id)
      ? onRun[0].employee_id
      : null

  const configs = new Map<string, PayrollConfig>()
  const offers: OpenRunMileage[] = []
  for (const { employee_id } of onRun) {
    const own = trips.filter((t) => t.employee_id === employee_id || (t.employee_id === null && employee_id === unassignedGoTo))
    if (own.length === 0) continue
    const periods: OpenRunMileage['periods'] = []
    const amounts: number[] = []
    for (const year of [...new Set(own.map((t) => t.trip_date.slice(0, 4)))].sort()) {
      const inYear = own.filter((t) => t.trip_date.startsWith(year))
      const config = configs.get(year) ?? await loadPayrollConfig(supabase, Number(year))
      configs.set(year, config)
      const dates = inYear.map((t) => t.trip_date).sort()
      periods.push({ from: dates[0], to: dates[dates.length - 1] })
      amounts.push(...summarizeTrips(inYear, config).map((s) => s.amount))
    }
    offers.push({
      employee_id,
      trip_count: own.length,
      total_amount: sumOre(amounts),
      from: periods[0].from,
      to: periods[periods.length - 1].to,
      periods,
      include_unassigned: own.some((t) => t.employee_id === null),
    })
  }
  return offers
}
