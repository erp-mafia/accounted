/**
 * The review step's adjustment of skatt and avgifter
 * (lib/salary/payslip-adjustment.ts), the one service behind the app's
 * Avancerat läge and the agent's gnubok_set_payslip_adjustment: the schema's
 * rules, the review gate, the dry run's before and after, and the write,
 * held to the payslip a staged adjustment previewed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  NO_AVGIFT_UNDERLAG_ERROR,
  setPayslipAdjustment,
  type PayslipAdjustmentExpected,
  type PayslipAdjustmentFields,
} from '@/lib/salary/payslip-adjustment'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const log = { warn: vi.fn(), error: vi.fn() }

const TAX_ADJUSTMENT = {
  tax_withheld_override: 6200,
  avgifter_amount_override: null,
  avgifter_basis_override: null,
  reason: 'Jämkning enligt beslut',
}

/** A calculated payslip: 30 000 kr gross, 7 000 kr tax, 23 000 kr net. */
const PAYSLIP = {
  id: 'sre-1',
  gross_salary: 30000,
  tax_withheld: 7000,
  extra_tax_withheld: 0,
  tax_withheld_override: null,
  net_salary: 23000,
  avgifter_amount: 9426,
  avgifter_amount_override: null,
  avgifter_basis: 30000,
  avgifter_category: 'standard',
  avgifter_rate: 0.3142,
  avgifter_basis_override: null,
  override_reason: null,
  vacation_accrual: 3600,
  vacation_accrual_avgifter: 1131.12,
  calculation_breakdown: { steps: [] },
  employee: { first_name: 'Anna', last_name: 'Svensson', f_skatt_status: 'a_skatt' },
}

let mock: ReturnType<typeof createQueuedMockSupabase>
let supabase: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  supabase = mock.supabase as unknown as SupabaseClient
})

const adjust = (fields: Record<string, unknown>, dryRun?: boolean, expected?: PayslipAdjustmentExpected) =>
  setPayslipAdjustment(supabase, {
    companyId: COMPANY_ID,
    salaryRunId: RUN_ID,
    employeeId: EMPLOYEE_ID,
    fields: fields as PayslipAdjustmentFields,
    dryRun,
    ...(expected ? { expected } : {}),
    log,
  })

/** PAYSLIP as the dry run reads it: what a staged adjustment holds to. */
const AS_READ: PayslipAdjustmentExpected = {
  gross_salary: 30000,
  vacation_accrual: 3600,
  tax_withheld: 7000,
  net_salary: 23000,
  avgifter_amount: 9426,
  avgifter_basis: 30000,
  tax_withheld_override: null,
  avgifter_amount_override: null,
  avgifter_basis_override: null,
  override_reason: null,
}

describe('setPayslipAdjustment: the rules', () => {
  it('refuses an adjustment without a reason, before any read', async () => {
    const result = await adjust({ ...TAX_ADJUSTMENT, reason: null })
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'reason' } })
    expect(mock.findCalls('salary_runs', 'select')).toHaveLength(0)
  })

  it('refuses öre in the skatteavdrag, a partial avgiftsunderlag and an underlag of 0 with an avgift', async () => {
    for (const fields of [
      { ...TAX_ADJUSTMENT, tax_withheld_override: 6200.5 },
      { ...TAX_ADJUSTMENT, avgifter_basis_override: 15000 },
      { ...TAX_ADJUSTMENT, avgifter_basis_override: 0, avgifter_amount_override: 141.39 },
    ]) {
      const result = await adjust(fields)
      expect(result, JSON.stringify(fields)).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    }
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('refuses an avgift on idrottsersättning, which declares no avgiftsunderlag', async () => {
    const avgift = { avgifter_amount_override: 500, reason: 'Över gränsen' }
    for (const dryRun of [true, false]) {
      mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: { ...PAYSLIP, avgifter_category: 'sports_compensation' } }])
      expect(await adjust(avgift, dryRun)).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { field: 'avgifter_amount_override' },
      })
    }
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('refuses an avgift on a payslip calculated without underlag, which the booking and the AGI would ignore', async () => {
    const noUnderlag = { ...PAYSLIP, avgifter_category: 'exempt', avgifter_basis: 0, avgifter_amount: 0 }
    for (const dryRun of [true, false]) {
      mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: noUnderlag }])
      expect(await adjust({ avgifter_amount_override: 500, reason: 'Avgift' }, dryRun)).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { field: 'avgifter_amount_override', message: NO_AVGIFT_UNDERLAG_ERROR },
      })
    }
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  // The agent sends the tax alone; the app sends every field, the old avgift with it.
  it.each([{}, { avgifter_amount_override: 500 }])('still adjusts the tax on such a payslip with an avgift left on it, sent with %o', async (sent) => {
    mock.enqueueMany([
      { data: { id: RUN_ID, status: 'review' } },
      { data: { ...PAYSLIP, avgifter_category: 'exempt', avgifter_basis: 0, avgifter_amount: 0, avgifter_amount_override: 500 } },
    ])
    const result = await adjust({ ...sent, tax_withheld_override: 6200, reason: 'Jämkning' }, true)
    if (!result.ok || !result.data.dryRun) throw new Error('expected a preview')
    expect(result.data.preview.after).toMatchObject({ tax_withheld: 6200, avgifter_amount: 0 })
  })

  // The figures on such a payslip are the old ones, and an adjustment stays
  // through the next calculation: a tax set from them would land on new pay.
  it('refuses a payslip without a current calculation, on a dry run and on the write alike', async () => {
    for (const dryRun of [true, false]) {
      mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: { ...PAYSLIP, calculation_breakdown: null } }])
      expect(await adjust(TAX_ADJUSTMENT, dryRun)).toEqual({ ok: false, code: 'SALARY_RUN_NOT_CALCULATED' })
    }
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('refuses an empty adjustment', async () => {
    expect(await adjust({})).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('answers SALARY_RUN_NOT_FOUND for a run the company does not have', async () => {
    mock.enqueue({ data: null, error: null })
    expect(await adjust(TAX_ADJUSTMENT, true)).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    const eqs = mock.findCalls('salary_runs', 'eq').map((args) => args.join('='))
    expect(eqs).toEqual(expect.arrayContaining([`id=${RUN_ID}`, `company_id=${COMPANY_ID}`]))
  })

  it('adjusts only a run in review, on a dry run and on the write alike', async () => {
    for (const status of ['draft', 'approved', 'booked']) {
      for (const dryRun of [true, false]) {
        mock.enqueue({ data: { id: RUN_ID, status }, error: null })
        const result = await adjust(TAX_ADJUSTMENT, dryRun)
        expect(result).toEqual({ ok: false, code: 'SALARY_RUN_ADJUSTMENT_NOT_REVIEW', details: { current_status: status } })
      }
    }
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })
})

describe('setPayslipAdjustment: the dry run', () => {
  it('shows the figures before and after, and writes nothing', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: PAYSLIP, error: null })

    const result = await adjust(TAX_ADJUSTMENT, true)

    if (!result.ok || !result.data.dryRun) throw new Error('expected a preview')
    expect(result.data.preview).toEqual({
      employee_name: 'Anna Svensson',
      as_read: AS_READ,
      current: { tax_withheld_override: null, avgifter_amount_override: null, avgifter_basis_override: null, override_reason: null },
      adjusted: {
        tax_withheld_override: 6200,
        avgifter_amount_override: null,
        avgifter_basis_override: null,
        override_reason: 'Jämkning enligt beslut',
      },
      before: { tax_withheld: 7000, net_salary: 23000, avgifter_amount: 9426, employer_cost: 44157.12 },
      after: { tax_withheld: 6200, net_salary: 23800, avgifter_amount: 9426, employer_cost: 44157.12 },
      warnings: [],
    })
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
    expect(mock.findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('keeps an adjustment that is not sent, and clears one sent as null', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({
      data: { ...PAYSLIP, avgifter_amount_override: 0, avgifter_basis_override: 0, override_reason: 'Under 1 000 kr i år' },
      error: null,
    })

    const result = await adjust({ tax_withheld_override: null, reason: 'Skatten enligt tabell' }, true)

    if (!result.ok || !result.data.dryRun) throw new Error('expected a preview')
    expect(result.data.preview.adjusted).toEqual({
      tax_withheld_override: null,
      avgifter_amount_override: 0,
      avgifter_basis_override: 0,
      override_reason: 'Skatten enligt tabell',
    })
    expect(result.data.preview.after.avgifter_amount).toBe(0)
  })

  it('warns in the approval rules\' words when the tax turns the net pay negative', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: PAYSLIP, error: null })

    const result = await adjust({ ...TAX_ADJUSTMENT, tax_withheld_override: 31000 }, true)

    if (!result.ok || !result.data.dryRun) throw new Error('expected a preview')
    expect(result.data.preview.after.net_salary).toBe(-1000)
    expect(result.data.preview.warnings).toHaveLength(1)
    expect(result.data.preview.warnings[0]).toMatch(/^Anna Svensson: Nettolönen blir negativ/)
  })

  it('answers SALARY_RUN_EMPLOYEE_NOT_FOUND for an employee not on the run', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: null, error: null })
    expect(await adjust(TAX_ADJUSTMENT, true)).toEqual({ ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' })
  })

  it('applies the rules to the payslip as it would be: an avgift sent alone next to an underlag of 0 kr is refused', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({
      data: { ...PAYSLIP, avgifter_amount_override: 0, avgifter_basis_override: 0, override_reason: 'Under 1 000 kr i år' },
      error: null,
    })

    const result = await adjust({ avgifter_amount_override: 5000, reason: 'FoU-avdrag' }, true)

    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'avgifter_amount_override' } })
  })
})

describe('setPayslipAdjustment: a staged adjustment held to its preview', () => {
  it('writes when the payslip still reads as previewed', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: PAYSLIP, error: null }) // the payslip, against the preview
    mock.enqueue({ data: { ...PAYSLIP, tax_withheld_override: 6200, override_reason: 'Jämkning' }, error: null })
    mock.enqueue({ data: [], error: null })
    mock.enqueue({ data: [{ id: RUN_ID }], error: null })

    const result = await adjust({ tax_withheld_override: 6200, reason: 'Jämkning' }, false, AS_READ)

    expect(result).toMatchObject({ ok: true, data: { dryRun: false } })
    expect(mock.findCalls('salary_run_employees', 'update')[0][0]).toEqual({
      tax_withheld_override: 6200,
      override_reason: 'Jämkning',
      vacation_accrual_avgifter: 1131.12,
    })
  })

  it('refuses when only the semesteravsättning has moved since: the employer cost shown is another', async () => {
    const moved = { data: { ...PAYSLIP, vacation_accrual: 3900, vacation_accrual_avgifter: 1225.38 } }
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, moved])
    expect(await adjust(TAX_ADJUSTMENT, false, AS_READ)).toEqual({
      ok: false,
      code: 'SALARY_RUN_ADJUSTMENT_STALE',
      details: { changed: ['vacation_accrual'] },
    })

    // Staged before the preview read it: held to the rest.
    const { vacation_accrual: _notRead, ...before } = AS_READ
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, moved, { data: PAYSLIP }, { data: [] }, { data: [{ id: RUN_ID }] }])
    expect(await adjust(TAX_ADJUSTMENT, false, before)).toMatchObject({ ok: true })

    // ... unless the save moves the avgifter on it, which that preview did not show.
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: PAYSLIP }])
    const noUnderlag = { avgifter_amount_override: 0, avgifter_basis_override: 0, reason: 'Intyg A1' }
    expect(await adjust(noUnderlag, false, before)).toEqual({
      ok: false,
      code: 'SALARY_RUN_ADJUSTMENT_STALE',
      details: { changed: ['vacation_accrual_avgifter'] },
    })

    // ... or a calculation has taken them off a payslip that was already marked.
    const marked = { avgifter_amount_override: 0, avgifter_basis_override: 0, override_reason: 'Intyg A1' }
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: { ...PAYSLIP, ...marked, vacation_accrual_avgifter: 0 } }])
    expect(await adjust({ tax_withheld_override: 6200, reason: 'Intyg A1' }, false, { ...before, ...marked })).toEqual({
      ok: false,
      code: 'SALARY_RUN_ADJUSTMENT_STALE',
      details: { changed: ['vacation_accrual_avgifter'] },
    })
  })

  it('refuses a run calculated again since the preview, before the old tax lands on new pay', async () => {
    // Back to draft, overtime added, calculated again: 40 000 kr gross.
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({
      data: { ...PAYSLIP, gross_salary: 40000, tax_withheld: 10200, net_salary: 29800, avgifter_amount: 12568, avgifter_basis: 40000 },
      error: null,
    })

    const result = await adjust({ tax_withheld_override: 6200, reason: 'Jämkning' }, false, AS_READ)

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_RUN_ADJUSTMENT_STALE',
      details: { changed: ['gross_salary', 'tax_withheld', 'net_salary', 'avgifter_amount', 'avgifter_basis'] },
    })
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('refuses when someone adjusted the payslip in the app since the preview', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: { ...PAYSLIP, avgifter_amount_override: 5000, override_reason: 'FoU-avdrag' }, error: null })

    const result = await adjust({ tax_withheld_override: 6200, reason: 'Jämkning' }, false, AS_READ)

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_RUN_ADJUSTMENT_STALE',
      details: { changed: ['avgifter_amount_override', 'override_reason'] },
    })
    expect(mock.findCalls('salary_run_employees', 'update')).toHaveLength(0)
  })

  it('reads no öre difference as a change', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: { ...PAYSLIP, avgifter_amount: 9426.0000001 }, error: null })
    mock.enqueue({ data: PAYSLIP, error: null })
    mock.enqueue({ data: [], error: null })
    mock.enqueue({ data: [{ id: RUN_ID }], error: null })

    expect(await adjust(TAX_ADJUSTMENT, false, AS_READ)).toMatchObject({ ok: true })
  })
})

describe('setPayslipAdjustment: the write', () => {
  const SAVED = {
    id: 'sre-1',
    tax_withheld: 7000,
    tax_withheld_override: 6200,
    avgifter_amount: 9426,
    avgifter_amount_override: null,
    avgifter_basis: 30000,
    avgifter_basis_override: null,
    override_reason: 'Jämkning enligt beslut',
  }

  it('writes the fields sent, on the employee\'s row of the company\'s run, and refreshes the run totals', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: PAYSLIP, error: null }) // the payslip, for the avgiftsunderlag
    mock.enqueue({ data: SAVED, error: null }) // the adjustment
    mock.enqueue({ data: [PAYSLIP], error: null }) // refreshRunTotals: roster read
    mock.enqueue({ data: [{ id: RUN_ID }], error: null }) // refreshRunTotals: totals write

    const result = await adjust(TAX_ADJUSTMENT)

    expect(result).toEqual({
      ok: true,
      data: {
        dryRun: false,
        row: SAVED,
        run_totals: { total_tax: 7000, total_net: 23000, total_avgifter: 9426, total_employer_cost: 44157.12 },
      },
    })
    const updates = mock.findCalls('salary_run_employees', 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0][0]).toEqual({
      tax_withheld_override: 6200,
      avgifter_amount_override: null,
      avgifter_basis_override: null,
      override_reason: 'Jämkning enligt beslut',
      vacation_accrual_avgifter: 1131.12,
    })
    const eqs = mock.findCalls('salary_run_employees', 'eq').map((args) => args.join('='))
    expect(eqs).toEqual(
      expect.arrayContaining([`salary_run_id=${RUN_ID}`, `employee_id=${EMPLOYEE_ID}`, `company_id=${COMPANY_ID}`]),
    )
  })

  it('leaves out the fields not sent, so another adjustment on the row stays', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: PAYSLIP, error: null })
    mock.enqueue({ data: SAVED, error: null })
    mock.enqueue({ data: [], error: null })
    mock.enqueue({ data: [{ id: RUN_ID }], error: null })

    await adjust({ tax_withheld_override: 6200, reason: 'Jämkning enligt beslut' })

    expect(mock.findCalls('salary_run_employees', 'update')[0][0]).toEqual({
      tax_withheld_override: 6200,
      override_reason: 'Jämkning enligt beslut',
      vacation_accrual_avgifter: 1131.12,
    })
  })

  it('keeps the saved adjustment when the totals refresh fails, and logs it', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: PAYSLIP, error: null })
    mock.enqueue({ data: SAVED, error: null })
    mock.enqueue({ data: null, error: { message: 'statement timeout', code: '57014' } })

    const result = await adjust(TAX_ADJUSTMENT)

    expect(result).toMatchObject({ ok: true, data: { dryRun: false, row: SAVED, run_totals: null } })
    expect(log.error).toHaveBeenCalledTimes(1)
  })

  it('answers SALARY_RUN_EMPLOYEE_NOT_FOUND when no row of the run matched', async () => {
    mock.enqueue({ data: { id: RUN_ID, status: 'review' }, error: null })
    mock.enqueue({ data: null, error: null })
    expect(await adjust(TAX_ADJUSTMENT)).toEqual({ ok: false, code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND' })
  })
})

/** What the row holds after a save: the adjustment with every column it wrote. */
const written = () => mock.findCalls('salary_run_employees', 'update')[0][0] as Record<string, unknown>

describe('setPayslipAdjustment: the avgifter on the semesteravsättning', () => {
  const NO_UNDERLAG = { avgifter_amount_override: 0, avgifter_basis_override: 0, reason: 'Omfattas av ett annat lands socialförsäkring' }

  it('pay that is no underlag has none on its semesteravsättning either', async () => {
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: PAYSLIP }])
    const result = await adjust(NO_UNDERLAG, true)
    if (!result.ok || !result.data.dryRun) throw new Error('expected a preview')
    // 30 000 pay and 3 600 semesteravsättning, no avgifter on either.
    expect(result.data.preview.after).toMatchObject({ avgifter_amount: 0, employer_cost: 33600 })

    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: PAYSLIP }, { data: PAYSLIP }, { data: [] }, { data: [{ id: RUN_ID }] }])
    expect(await adjust(NO_UNDERLAG)).toMatchObject({ ok: true })
    expect(written()).toMatchObject({ avgifter_basis_override: 0, vacation_accrual_avgifter: 0 })
  })

  it('clearing the adjustment brings the calculated avgifter back', async () => {
    const adjusted = {
      ...PAYSLIP,
      avgifter_amount_override: 0,
      avgifter_basis_override: 0,
      override_reason: 'Under 1 000 kr i år',
      vacation_accrual_avgifter: 0,
    }
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: adjusted }, { data: PAYSLIP }, { data: [] }, { data: [{ id: RUN_ID }] }])
    await adjust({ tax_withheld_override: null, avgifter_amount_override: null, avgifter_basis_override: null, reason: null })
    expect(written()).toMatchObject({ avgifter_basis_override: null, vacation_accrual_avgifter: 1131.12 })
  })

  it('a payslip adjusted before they followed loses them on the next save, whatever it changes', async () => {
    const old = { ...PAYSLIP, avgifter_amount_override: 0, avgifter_basis_override: 0, override_reason: 'A1' }
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: old }, { data: old }, { data: [] }, { data: [{ id: RUN_ID }] }])
    await adjust({ reason: 'Intyg A1 från ett annat land' })
    expect(written()).toEqual({ override_reason: 'Intyg A1 från ett annat land', vacation_accrual_avgifter: 0 })
  })

  it('holds the write to the figures they were worked out from, and saves nothing once those have moved', async () => {
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: PAYSLIP }, { data: null }])
    expect(await adjust(NO_UNDERLAG)).toEqual({ ok: false, code: 'SALARY_RUN_ADJUSTMENT_STALE', details: { changed: [] } })
    const held = mock.findCalls('salary_run_employees', 'eq').map((args) => args.join('='))
    expect(held).toEqual(
      expect.arrayContaining(['vacation_accrual=3600', 'avgifter_rate=0.3142', 'avgifter_basis=30000', 'avgifter_category=standard']),
    )
    expect(mock.findCalls('salary_run_employees', 'is')).toEqual([['avgifter_basis_override', null]])
    expect(mock.findCalls('salary_runs', 'update')).toHaveLength(0)
  })

  it('an avgift adjusted to another amount leaves them as calculated', async () => {
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: PAYSLIP }, { data: PAYSLIP }, { data: [] }, { data: [{ id: RUN_ID }] }])
    await adjust({ tax_withheld_override: null, avgifter_amount_override: 9000, avgifter_basis_override: null, reason: 'Rättad avgift' })
    expect(written()).toMatchObject({ avgifter_amount_override: 9000, vacation_accrual_avgifter: 1131.12 })
  })

  it.each([
    ['67+', { avgifter_category: 'reduced_65plus', avgifter_rate: 0.1021 }, 367.56],
    ['ungdom', { avgifter_category: 'youth', avgifter_rate: 0.2081 }, 749.16],
    ['born 1937 or earlier', { avgifter_category: 'exempt', avgifter_rate: 0 }, 0],
  ])('clearing it for %s brings back the avgifter at their own rate', async (_who, rate, expected) => {
    const adjusted = { ...PAYSLIP, ...rate, avgifter_amount_override: 0, avgifter_basis_override: 0, vacation_accrual_avgifter: 0 }
    mock.enqueueMany([{ data: { id: RUN_ID, status: 'review' } }, { data: adjusted }, { data: PAYSLIP }, { data: [] }, { data: [{ id: RUN_ID }] }])
    await adjust({ tax_withheld_override: null, avgifter_amount_override: null, avgifter_basis_override: null, reason: null })
    expect(written()).toMatchObject({ vacation_accrual_avgifter: expected })
  })
})
