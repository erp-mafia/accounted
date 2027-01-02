/**
 * /api/v1/companies/{companyId}/salary/settings: the company's payroll
 * settings, so an external payroll operator can provision a customer over the
 * API instead of the dashboard (payroll gap-closure 4).
 *
 * GET:   the salary settings resource. A company without a company_settings
 *        row yet answers with the engine defaults (pay day 25, same_month,
 *        pain001, no bank, no öre rounding, series A: the resolver fallback
 *        when there is no row to read).
 * PATCH: partial update, owner or admin only, as the dashboard's save
 *        (lib/company/settings-writer.ts). Upserts: the row is updated when it
 *        exists and inserted (company_id + user_id + the supplied columns, DB
 *        defaults for the rest) when it does not. Idempotent (mandatory
 *        Idempotency-Key). Dry-runnable.
 *
 * `salary_voucher_series` is not a column. It is
 * company_settings.default_voucher_series_per_source_type.salary_payment,
 * read through resolveDefaultSeriesForSource (the same call the salary-run
 * engine makes) and written by MERGING into the existing map, exactly like
 * the dashboard's SalarySettingsContent. Replacing the map would silently
 * move every other source type back to series A.
 *
 * `salary_payslip_show_employer_cost` / `salary_payslip_show_breakdown` decide
 * whether the payslip copy the EMPLOYEE receives prints Arbetsgivarkostnad
 * and Beräkningsunderlag (lib/salary/payslips/build-payslip-data). The
 * employer's own view always prints both. Hiding the employer cost also hides
 * the breakdown, whose steps carry the employer cost figures. A run whose
 * payslips already went to employees keeps the sections fixed on it at that
 * moment (lib/salary/payslips/section-snapshot).
 *
 * `salary_calculation_policy` (lib/salary/calculation-policy.ts) is a jsonb
 * column read raw and reported parsed, every convention present. A PATCH
 * carries any subset of the conventions and is merged key by key into the
 * stored policy before the full object is written back, the same
 * merge-never-replace rule as the voucher series map.
 *
 * Field shapes reuse UpdateSettingsSchema (lib/api/schemas.ts) so this REST
 * surface and the internal settings route can never disagree on the allowed
 * values. Deliberately narrow: only the payroll fields. The general
 * /api/v1/companies/{companyId}/settings endpoint owns invoice payment and
 * contact details; tax and legal profile fields are not on the public API.
 */

import { z } from 'zod'
import {
  SalaryCalculationPolicyPatchSchema,
  SalaryCalculationPolicySchema,
  type SalaryCalculationPolicy,
} from '@/lib/salary/calculation-policy'
import { ok } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { UpdateSettingsSchema } from '@/lib/api/schemas'
import { requireSettingsAdmin, writeCompanySettings } from '@/lib/company/settings-writer'
import { v1OutcomeResponse } from '@/lib/operations/v1'
import {
  resolveDefaultSeriesForSource,
  STANDARD_VOUCHER_SERIES_MAP,
  type VoucherSeriesMap,
} from '@/lib/bookkeeping/voucher-series-resolver'
import type { CompanySettings } from '@/types'

type DeviationPeriod = CompanySettings['salary_deviation_period']
type PaymentFormat = CompanySettings['preferred_payment_format']
type DefaultBank = CompanySettings['salary_default_bank']

/**
 * The columns this endpoint reads and writes. Nullable on the TypeScript
 * side even though the DB columns carry NOT NULL defaults: the resource
 * builder falls back to the same defaults, so a legacy row with a null in it
 * still renders a complete resource.
 */
interface SalarySettingsRow {
  salary_pay_day: number | null
  salary_deviation_period: DeviationPeriod | null
  preferred_payment_format: PaymentFormat | null
  salary_default_bank: DefaultBank | null
  salary_net_rounding: boolean | null
  salary_payslip_show_employer_cost: boolean | null
  salary_payslip_show_breakdown: boolean | null
  /** Raw jsonb: {} on a fresh row, the full object once written through the API. */
  salary_calculation_policy: Partial<SalaryCalculationPolicy> | null
  default_voucher_series_per_source_type: VoucherSeriesMap | null
}

/**
 * What a company without a settings row gets: the DB column defaults
 * (migrations 20260703190000, 20260813143000, 20260918120000,
 * 20260919120100, 20260930200000) mirrored here so a fresh company reads sensibly before its
 * first write.
 */
const SALARY_SETTINGS_DEFAULTS = {
  salary_pay_day: 25,
  salary_deviation_period: 'same_month' as DeviationPeriod,
  preferred_payment_format: 'pain001' as PaymentFormat,
  salary_default_bank: null as DefaultBank,
  salary_net_rounding: false,
  salary_payslip_show_employer_cost: true,
  salary_payslip_show_breakdown: true,
  salary_calculation_policy: {} as Partial<SalaryCalculationPolicy>,
}

const VOUCHER_SERIES_RE = /^[A-Z]$/

const SalarySettingsResource = z.object({
  company_id: z.string().uuid(),
  salary_pay_day: z.number().int().min(1).max(28),
  salary_deviation_period: z.enum(['same_month', 'previous_month']),
  preferred_payment_format: z.enum(['pain001', 'bg_lb']),
  salary_default_bank: z.enum(['swedbank', 'seb', 'handelsbanken', 'nordea', 'other']).nullable(),
  salary_net_rounding: z.boolean(),
  salary_payslip_show_employer_cost: z.boolean(),
  salary_payslip_show_breakdown: z.boolean(),
  salary_calculation_policy: SalaryCalculationPolicySchema,
  salary_voucher_series: z.string().regex(VOUCHER_SERIES_RE),
})

type SalarySettingsResourceShape = z.infer<typeof SalarySettingsResource>

// Body schema: strict (unknown keys are rejected, so a typo never passes as a
// no-op), every key optional. The at-least-one-field rule is enforced in the
// handler. Column shapes are the internal settings route's own Zod shapes;
// the voucher series is this endpoint's alias for the per-source-type map.
// salary_calculation_policy takes the PATCH shape (any subset of the
// conventions, no defaults): it is merged into the stored policy below, so a
// caller that sets one convention cannot reset the others.
const V1PatchSalarySettingsSchema = z
  .object({
    salary_pay_day: UpdateSettingsSchema.shape.salary_pay_day,
    salary_deviation_period: UpdateSettingsSchema.shape.salary_deviation_period,
    preferred_payment_format: UpdateSettingsSchema.shape.preferred_payment_format,
    salary_default_bank: UpdateSettingsSchema.shape.salary_default_bank,
    salary_net_rounding: UpdateSettingsSchema.shape.salary_net_rounding,
    salary_payslip_show_employer_cost: UpdateSettingsSchema.shape.salary_payslip_show_employer_cost,
    salary_payslip_show_breakdown: UpdateSettingsSchema.shape.salary_payslip_show_breakdown,
    salary_calculation_policy: SalaryCalculationPolicyPatchSchema.optional(),
    salary_voucher_series: z
      .string()
      .regex(VOUCHER_SERIES_RE, 'Voucher series must be a single uppercase letter A-Z.')
      .optional(),
  })
  .strict()

type V1PatchSalarySettings = z.infer<typeof V1PatchSalarySettingsSchema>

function toSalarySettingsResource(
  companyId: string,
  row: SalarySettingsRow | null,
): SalarySettingsResourceShape {
  return {
    company_id: companyId,
    salary_pay_day: row?.salary_pay_day ?? SALARY_SETTINGS_DEFAULTS.salary_pay_day,
    salary_deviation_period:
      row?.salary_deviation_period ?? SALARY_SETTINGS_DEFAULTS.salary_deviation_period,
    preferred_payment_format:
      row?.preferred_payment_format ?? SALARY_SETTINGS_DEFAULTS.preferred_payment_format,
    salary_default_bank: row?.salary_default_bank ?? SALARY_SETTINGS_DEFAULTS.salary_default_bank,
    salary_net_rounding: row?.salary_net_rounding ?? SALARY_SETTINGS_DEFAULTS.salary_net_rounding,
    salary_payslip_show_employer_cost:
      row?.salary_payslip_show_employer_cost ?? SALARY_SETTINGS_DEFAULTS.salary_payslip_show_employer_cost,
    salary_payslip_show_breakdown:
      row?.salary_payslip_show_breakdown ?? SALARY_SETTINGS_DEFAULTS.salary_payslip_show_breakdown,
    // Every convention reported, defaults filled: {} on a fresh row reads as
    // the historical engine, the same object :calculate snapshots.
    salary_calculation_policy: SalaryCalculationPolicySchema.parse(
      row?.salary_calculation_policy ?? SALARY_SETTINGS_DEFAULTS.salary_calculation_policy,
    ),
    // null row => 'A': the same fallback the salary-run engine applies when
    // there is no settings row to read.
    salary_voucher_series: resolveDefaultSeriesForSource(row, 'salary_payment'),
  }
}

/**
 * The stored policy after applying a patch, or undefined when the caller did
 * not touch it (so the column is left alone by the write). The stored value
 * is always the FULL object: patch keys win, untouched keys keep their stored
 * value, keys never set take their default.
 */
function nextCalculationPolicy(
  current: SalarySettingsRow | null,
  patch: V1PatchSalarySettings['salary_calculation_policy'],
): SalaryCalculationPolicy | undefined {
  if (patch === undefined) return undefined
  return SalaryCalculationPolicySchema.parse({ ...(current?.salary_calculation_policy ?? {}), ...patch })
}

/**
 * The per-source-type map after applying a voucher-series change, or
 * undefined when the caller did not touch the series (so the column is left
 * alone by the write). Merges into the current map; for a company without a
 * row the base is the standard set, which is what the DB default would give
 * the inserted row anyway, so the only difference the caller makes is the
 * salary_payment letter.
 */
function nextVoucherSeriesMap(
  current: SalarySettingsRow | null,
  series: string | undefined,
): VoucherSeriesMap | undefined {
  if (series === undefined) return undefined
  const base: VoucherSeriesMap = current
    ? { ...(current.default_voucher_series_per_source_type ?? {}) }
    : { ...STANDARD_VOUCHER_SERIES_MAP }
  return { ...base, salary_payment: series }
}

/** `next` when supplied (explicit null counts as supplied), else `current`, else the default. */
function pick<T>(next: T | undefined, current: T | null | undefined, fallback: T): T {
  if (next !== undefined) return next
  if (current !== undefined && current !== null) return current
  return fallback
}

/**
 * The row as it will read after the write: what the dry-run previews and
 * what a real write is expected to return. For a company without a row, the
 * unspecified columns take the DB defaults, including the standard voucher
 * series set (salary_payment on K) that the insert leaves to the column
 * default.
 */
function mergeSalarySettings(
  current: SalarySettingsRow | null,
  changes: V1PatchSalarySettings,
): SalarySettingsRow {
  const seriesMap = nextVoucherSeriesMap(current, changes.salary_voucher_series)
  return {
    salary_pay_day: pick(changes.salary_pay_day, current?.salary_pay_day, SALARY_SETTINGS_DEFAULTS.salary_pay_day),
    salary_deviation_period: pick(
      changes.salary_deviation_period,
      current?.salary_deviation_period,
      SALARY_SETTINGS_DEFAULTS.salary_deviation_period,
    ),
    preferred_payment_format: pick(
      changes.preferred_payment_format,
      current?.preferred_payment_format,
      SALARY_SETTINGS_DEFAULTS.preferred_payment_format,
    ),
    salary_default_bank:
      changes.salary_default_bank !== undefined
        ? changes.salary_default_bank
        : (current?.salary_default_bank ?? SALARY_SETTINGS_DEFAULTS.salary_default_bank),
    salary_net_rounding: pick(
      changes.salary_net_rounding,
      current?.salary_net_rounding,
      SALARY_SETTINGS_DEFAULTS.salary_net_rounding,
    ),
    salary_payslip_show_employer_cost: pick(
      changes.salary_payslip_show_employer_cost,
      current?.salary_payslip_show_employer_cost,
      SALARY_SETTINGS_DEFAULTS.salary_payslip_show_employer_cost,
    ),
    salary_payslip_show_breakdown: pick(
      changes.salary_payslip_show_breakdown,
      current?.salary_payslip_show_breakdown,
      SALARY_SETTINGS_DEFAULTS.salary_payslip_show_breakdown,
    ),
    salary_calculation_policy:
      nextCalculationPolicy(current, changes.salary_calculation_policy) ??
      current?.salary_calculation_policy ??
      SALARY_SETTINGS_DEFAULTS.salary_calculation_policy,
    default_voucher_series_per_source_type:
      seriesMap ??
      (current
        ? current.default_voucher_series_per_source_type
        : { ...STANDARD_VOUCHER_SERIES_MAP }),
  }
}

const EXAMPLE_RESOURCE = {
  company_id: 'aaaa1111-2222-4333-8444-555566667777',
  salary_pay_day: 25,
  salary_deviation_period: 'previous_month',
  preferred_payment_format: 'pain001',
  salary_default_bank: 'swedbank',
  salary_net_rounding: true,
  salary_payslip_show_employer_cost: true,
  salary_payslip_show_breakdown: false,
  salary_calculation_policy: {
    partial_month: 'annual_calendar_days',
    sick_rate: 'annual_hourly',
    short_leave_rate: 'annual_hourly',
    long_leave: 'calendar_after_five_workdays',
    leave_context: 'all_registered',
    net_rounding: 'nearest',
    one_off_tax_rounding: 'truncate',
    vacation_day_value: 'percent_4_6',
  },
  salary_voucher_series: 'K',
}

const POLICY_PITFALLS = [
  'salary_calculation_policy holds the company\'s calculation conventions (beräkningsprinciper). Every key defaults to the historical Accounted behaviour; a customer migrated from Fortnox usually wants partial_month=annual_calendar_days (månadslön × 12 / 365 per calendar day employed), sick_rate=annual_hourly (timlön = månadslön × 12 / (52 × veckoarbetstid) for sjuklön), long_leave=calendar_after_five_workdays (leave longer than five working days deducted per calendar day at månadslön × 12 / 365, a whole month = the monthly salary) and, with salary_net_rounding, net_rounding=nearest. Compare one historical payslip before switching.',
  'A PATCH of salary_calculation_policy is merged key by key into the stored policy (omitted keys keep their value); the response and the stored value always carry all eight keys. It is not snapshotted onto existing runs at creation: the conventions are read at :calculate and frozen into the run\'s calculation_params, so a draft recalculated after a change follows the new conventions and a calculated run does not.',
  'short_leave_rate is how VAB, tjänstledighet utan lön and föräldraledighet are deducted wherever they are priced per working day: every VAB day, and the other two under long_leave=workdays or in an episode of at most five working days under calendar_after_five_workdays (longer episodes stay per calendar day). daily_divisor = månadslön / dagdivisor per day weighted by hours (the historical value), annual_hourly = per absent hour at månadslön × 12 / (52 × veckoarbetstid), the timlön of sick_rate=annual_hourly.',
  'long_leave=calendar_after_five_workdays is a five-day-week rule. For a monthly employee whose workdays_per_week is not 5, :calculate refuses (400 VALIDATION_ERROR, details.reason absence_input_incomplete, every such employee in details.issues) when the period holds sick leave from day 15, or föräldraledighet or tjänstledighet utan lön that may exceed five working days: more than five registered dates of that type in the period and the 31 days either side of it, separate days included (dates after the period are left out under leave_context=through_deviation_end), or any such date below two workdays a week. Shorter leave is deducted per working day, and an employee without such leave calculates as usual. A run created with external_pay_lines prices no leave and refuses none. leave_context only matters under that convention.',
  'one_off_tax_rounding governs engångsskatt on payslip lines that carry one_off_tax_percent (POST /salary-runs/{id}/employees/{employeeId}/lines); truncate (öretal bortfaller) is the statutory rule, nearest exists to reproduce another system\'s history.',
  'vacation_day_value is how one paid semesterdag is valued under sammalöneregeln when the semesterlöneskuld is computed (the vacation-liability report, the vacation-year close, the vacation-balance estimate and the remeasurement): daily_divisor = månadslön / 21 at a five-day week (the historical value), percent_4_6 = 4,6 % of the månadslön, as Fortnox and Spiris value it. It never changes what a payslip pays. Valuations read the company\'s current value, not a run snapshot.',
]

const SHARED_PITFALLS = [
  'salary_payslip_show_employer_cost and salary_payslip_show_breakdown only change the payslip copy the employee receives (the emailed payslip link, and GET /salary-runs/{id}/payslips/{employeeId}/pdf?audience=employee). The employer view (the same PDF endpoint without audience) always prints both sections. The breakdown steps carry the employer cost figures, so salary_payslip_show_employer_cost=false also hides Beräkningsunderlag on the employee copy, whatever salary_payslip_show_breakdown says (its stored value is kept and applies again once the employer cost is shown). Both default to true. A change applies to runs whose payslips have not yet gone to employees: the first send or employee-copy download of a run fixes its sections on the run, and payslips already handed out keep the content they were issued with.',
  'salary_deviation_period is snapshotted onto each salary run at creation: changing it never moves a run that already exists. Set it before the first run of a new month. Switching from same_month to previous_month makes the next run read no deviations: the previous run already read its pay month, and this month\'s days belong to the run after it. That run gets an empty window, deviation_period_start the day after deviation_period_end (a December run after a November run that read November: 2026-12-01..2026-11-30); it pays the fixed salary, deducts and pays no absence or worked days, and its AGI has no frånvarouppgifter except late days carried to it. An hourly employee\'s hours_worked (sent with POST /salary-runs/{id}/employees or set with PATCH /salary-runs/{id}/employees/{employeeId}) is still paid on that run, and POST /salary-runs/{id}/calculate names it in warnings: hours that November\'s run already paid, or that are in the worked days January reads, are then paid twice, so leave hours_worked off that run unless no other run pays those hours. January then reads December. Switching from previous_month to same_month makes the next run also read the month the previous run left unread: its window starts the day after the previous month\'s run window ended (at most 62 days).',
  'salary_pay_day only drives the default payment_date of NEW runs (the day of the pay month, 1-28 so it exists in every month). Existing runs keep their payment_date; override per run on POST /salary-runs.',
  'salary_voucher_series is an alias for company_settings.default_voucher_series_per_source_type.salary_payment. Writes MERGE that one key into the per-source-type map; the other source types keep their letters. The default company layout books salaries on K.',
  'preferred_payment_format: pain001 (ISO 20022) is the default; bg_lb is the format of Bankgirot\'s services Leverantörsbetalningar and Löner, closed on 4 December 2026, so only pick it for a customer whose bank takes LB files itself, as Svea Bank does.',
]

registerEndpoint({
  operation: 'salary.settings.get',
  method: 'GET',
  path: '/api/v1/companies/:companyId/salary/settings',
  summary: 'Get the company payroll settings.',
  description:
    'Returns the payroll settings that drive new salary runs: pay day (salary_pay_day), avvikelseperiod (salary_deviation_period: which month a run reads absence and worked days from), salary payment file format (preferred_payment_format), the fallback bank for the upload instructions (salary_default_bank: the dashboard opens the instructions of the bank the payment file pays from first), öresavrundning of net pay (salary_net_rounding), whether the employee\'s payslip copy prints Arbetsgivarkostnad (salary_payslip_show_employer_cost) and Beräkningsunderlag (salary_payslip_show_breakdown), the calculation conventions (salary_calculation_policy: partial_month, sick_rate, short_leave_rate, long_leave, leave_context, net_rounding, one_off_tax_rounding, every key always present) and the voucher series salary runs book into (salary_voucher_series). A company that has no settings row yet answers with the defaults the engine would apply (pay day 25, same_month, pain001, no bank, no rounding, both payslip sections shown, every convention at its default, series A).',
  useWhen:
    'You are provisioning or auditing a customer for payroll and need to know how new salary runs will be dated, which month their deviations are read from, which calculation conventions the engine applies, which payment file the bank expects, or which voucher series the salary vouchers land in.',
  doNotUseFor:
    'Invoice payment and contact details (PATCH /api/v1/companies/{companyId}/settings). Per-run values such as payment_date or deviation window (GET /salary-runs/{id}: they are snapshotted on the run). The conventions a calculated run actually used (GET /salary-runs/{id}: calculation_params.salary_calculation_policy). Employee-level pay settings (GET /employees/{id}).',
  pitfalls: [
    ...SHARED_PITFALLS,
    ...POLICY_PITFALLS,
    'A company without a settings row reports series A (the engine fallback). The first PATCH creates the row with the standard series set, where salary_payment is K, unless salary_voucher_series is supplied in that same call: send it explicitly when provisioning so the letter never changes under you.',
  ],
  example: {
    response: {
      data: EXAMPLE_RESOURCE,
      meta: { request_id: 'req_...', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  response: { success: dataEnvelope(SalarySettingsResource) },
})

registerEndpoint({
  operation: 'salary.settings.update',
  method: 'PATCH',
  path: '/api/v1/companies/:companyId/salary/settings',
  summary: 'Partially update the company payroll settings.',
  description:
    'Patches the payroll settings: salary_pay_day (1-28), salary_deviation_period (same_month | previous_month), preferred_payment_format (pain001 | bg_lb), salary_default_bank (swedbank | seb | handelsbanken | nordea | other | null), salary_net_rounding (boolean), salary_payslip_show_employer_cost (boolean), salary_payslip_show_breakdown (boolean), salary_calculation_policy (an object with any of partial_month: workdays | annual_calendar_days, sick_rate: daily_divisor | annual_hourly, short_leave_rate: daily_divisor | annual_hourly, long_leave: workdays | calendar_after_five_workdays, leave_context: all_registered | through_deviation_end, net_rounding: up | nearest, one_off_tax_rounding: truncate | nearest; merged key by key into the stored policy) and salary_voucher_series (one letter A-Z). All fields optional; at least one must be supplied; unknown fields are rejected. Upserts: a company without a settings row gets one created with the supplied values and DB defaults for the rest. Returns the full resource after the write. Idempotent (mandatory Idempotency-Key). Dry-runnable: ?dry_run=true returns the merged resource without writing.',
  useWhen:
    'You are onboarding a customer for payroll over the API (set the pay day, avvikelseperiod, calculation conventions, payment file format and voucher series before the first run), a customer changes pay day, or a customer migrated from Fortnox needs the same partial-month, sick-pay and long-leave conventions as their old payslips.',
  doNotUseFor:
    'Invoice payment and contact details (PATCH /api/v1/companies/{companyId}/settings). Changing the payment date or deviation window of an existing run (PATCH /salary-runs/{id}, or explicit deviation_period_start/end on POST). Changing the conventions of a run that is already calculated (recalculate the draft, or :correct a booked run). Tax and legal profile changes (not on the public API).',
  pitfalls: [
    'Only an owner or admin of the company may change settings: other members get 403 FORBIDDEN, on a dry run too.',
    'Idempotency-Key is mandatory; calls without it return 400.',
    'At least one field must be supplied; an empty body returns 400. Unknown fields return 400 (strict body), also inside salary_calculation_policy.',
    ...SHARED_PITFALLS,
    ...POLICY_PITFALLS,
    'salary_default_bank: null clears the bank; omitting the field leaves it unchanged. It only pre-selects upload instructions in the dashboard, and only when the account the payment file pays from is at a bank without instructions there. It changes neither the payment file format nor the account the file pays from: that is the bank account the salary is booked on, the company\'s primary bank account.',
  ],
  example: {
    request: {
      salary_pay_day: 25,
      salary_deviation_period: 'previous_month',
      salary_default_bank: 'swedbank',
      salary_net_rounding: true,
      salary_calculation_policy: {
        partial_month: 'annual_calendar_days',
        sick_rate: 'annual_hourly',
        long_leave: 'calendar_after_five_workdays',
        net_rounding: 'nearest',
      },
      salary_voucher_series: 'K',
    },
    response: {
      data: EXAMPLE_RESOURCE,
      meta: { request_id: 'req_...', api_version: '2026-05-12' },
    },
  },
  scope: 'payroll:write',
  // Settings only shape future runs; nothing is posted and a second PATCH
  // restores any value.
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: V1PatchSalarySettingsSchema },
  response: { success: dataEnvelope(SalarySettingsResource) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary.settings.get',
  async (_request, ctx) => {
    // Literal projection (not a shared const): the schema guard
    // (tests/schema/no-phantom-columns.test.ts) can only verify columns in
    // inline literals.
    const { data, error } = await ctx.supabase
      .from('company_settings')
      .select('salary_pay_day, salary_deviation_period, preferred_payment_format, salary_default_bank, salary_net_rounding, salary_payslip_show_employer_cost, salary_payslip_show_breakdown, salary_calculation_policy, default_voucher_series_per_source_type')
      .eq('company_id', ctx.companyId!)
      .maybeSingle()

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    return ok(toSalarySettingsResource(ctx.companyId!, (data as SalarySettingsRow | null) ?? null), {
      requestId: ctx.requestId,
    })
  },
)

export const PATCH = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'salary.settings.update',
  async (request, ctx) => {
    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'body', message: 'Body must be a JSON object.' },
      })
    }

    const parsed = V1PatchSalarySettingsSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const changes = parsed.data

    const suppliedCount = Object.values(changes).filter((value) => value !== undefined).length
    if (suppliedCount === 0) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'body', message: 'At least one field must be supplied.' },
      })
    }

    const opCtx = { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log }

    // This door runs as the service role: nothing but this keeps a member's
    // key from what the member's session may not do. Before the dry run, so
    // it previews only what the caller may write; and before the insert below.
    const denied = await requireSettingsAdmin(opCtx)
    if (denied) return v1OutcomeResponse(denied, ctx)

    // Read the current row first: the voucher series merges into the
    // existing map, and a missing row switches the write from update to
    // insert. Literal projection for the schema guard (see GET).
    const { data: current, error: fetchErr } = await ctx.supabase
      .from('company_settings')
      .select('salary_pay_day, salary_deviation_period, preferred_payment_format, salary_default_bank, salary_net_rounding, salary_payslip_show_employer_cost, salary_payslip_show_breakdown, salary_calculation_policy, default_voucher_series_per_source_type')
      .eq('company_id', ctx.companyId!)
      .maybeSingle()

    if (fetchErr) {
      return v1ErrorResponse(fetchErr, ctx.log, { requestId: ctx.requestId })
    }
    const currentRow = (current as SalarySettingsRow | null) ?? null

    if (ctx.dryRun) {
      return dryRunPreview(
        toSalarySettingsResource(ctx.companyId!, mergeSalarySettings(currentRow, changes)),
        { requestId: ctx.requestId, log: ctx.log },
      )
    }

    // Fields the caller did not supply are `undefined` and dropped by
    // supabase-js JSON serialization, so only supplied columns are written;
    // explicit null (salary_default_bank) still clears. Shared by the normal
    // update path and the insert-race retry below, so the series map is always
    // merged into the row that is actually there.
    const updateExisting = async (existing: SalarySettingsRow) => {
      const written = await writeCompanySettings(opCtx, {
        salary_pay_day: changes.salary_pay_day,
        salary_deviation_period: changes.salary_deviation_period,
        preferred_payment_format: changes.preferred_payment_format,
        salary_default_bank: changes.salary_default_bank,
        salary_net_rounding: changes.salary_net_rounding,
        salary_payslip_show_employer_cost: changes.salary_payslip_show_employer_cost,
        salary_payslip_show_breakdown: changes.salary_payslip_show_breakdown,
        salary_calculation_policy: nextCalculationPolicy(existing, changes.salary_calculation_policy),
        default_voucher_series_per_source_type: nextVoucherSeriesMap(existing, changes.salary_voucher_series),
      })
      if (!written.ok) return v1OutcomeResponse(written, ctx)
      return ok(toSalarySettingsResource(ctx.companyId!, written.data as unknown as SalarySettingsRow), {
        requestId: ctx.requestId,
      })
    }

    if (currentRow) {
      return updateExisting(currentRow)
    }

    const seriesMap = nextVoucherSeriesMap(currentRow, changes.salary_voucher_series)

    // No row yet (fresh company): create it. Unspecified columns take the DB
    // defaults, the same values GET reported before this call, except the
    // voucher series map, which the column default sets to the standard
    // layout (salary_payment on K); see the pitfalls.
    // The vacation year is the exception to the defaults: company creation
    // writes the settings row (createCompanyCore), so a company without one
    // was created before that, and payroll has read its vacation year as
    // calendar (lib/salary reads a missing row so). The row keeps calendar
    // rather than the column default, the statutory year a new company gets.
    const { data, error } = await ctx.supabase
      .from('company_settings')
      .insert({
        company_id: ctx.companyId!,
        user_id: ctx.userId,
        salary_vacation_year_basis: 'calendar',
        salary_pay_day: changes.salary_pay_day,
        salary_deviation_period: changes.salary_deviation_period,
        preferred_payment_format: changes.preferred_payment_format,
        salary_default_bank: changes.salary_default_bank,
        salary_net_rounding: changes.salary_net_rounding,
        salary_payslip_show_employer_cost: changes.salary_payslip_show_employer_cost,
        salary_payslip_show_breakdown: changes.salary_payslip_show_breakdown,
        salary_calculation_policy: nextCalculationPolicy(null, changes.salary_calculation_policy),
        default_voucher_series_per_source_type: seriesMap,
      })
      .select('salary_pay_day, salary_deviation_period, preferred_payment_format, salary_default_bank, salary_net_rounding, salary_payslip_show_employer_cost, salary_payslip_show_breakdown, salary_calculation_policy, default_voucher_series_per_source_type')
      .maybeSingle()

    if (error) {
      // company_id is unique on company_settings. Two concurrent PATCHes on
      // a fresh company both see no row; the loser's insert lands on 23505.
      // Its changes are still valid: re-read the winner's row and apply them
      // as an update instead of answering 400 to a correct request.
      if ((error as { code?: string }).code === '23505') {
        const { data: raced, error: racedErr } = await ctx.supabase
          .from('company_settings')
          .select('salary_pay_day, salary_deviation_period, preferred_payment_format, salary_default_bank, salary_net_rounding, salary_payslip_show_employer_cost, salary_payslip_show_breakdown, salary_calculation_policy, default_voucher_series_per_source_type')
          .eq('company_id', ctx.companyId!)
          .maybeSingle()
        if (racedErr) {
          return v1ErrorResponse(racedErr, ctx.log, { requestId: ctx.requestId })
        }
        if (raced) {
          ctx.log.info('salary.settings.update: insert raced an existing row, applying as update', {
            companyId: ctx.companyId,
          })
          return updateExisting(raced as SalarySettingsRow)
        }
      }
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    ctx.log.info('salary.settings.update: created company_settings row', {
      companyId: ctx.companyId,
    })

    // A missing row after an insert cannot happen with PostgREST's returning
    // representation; fall back to the merged view rather than fail.
    return ok(
      toSalarySettingsResource(
        ctx.companyId!,
        (data as SalarySettingsRow | null) ?? mergeSalarySettings(null, changes),
      ),
      { requestId: ctx.requestId },
    )
  },
  { requireIdempotencyKey: true },
)
