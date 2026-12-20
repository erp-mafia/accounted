/**
 * Idrottsersättning through the real calculation: a ticked employee has no
 * skatteavdrag, no avgifter and needs no tax table, the payslip keeps the
 * category the AGI reads, and the run warns when the year's pay reaches half
 * a prisbasbelopp (29 600 kr 2026). The review before approval warns on the
 * same krona.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearTaxTableCache } from '../tax-tables'
import { loadRunReview } from '../run-review'
import { runSalaryCalculation } from '../run-calculation'
import { createPayrollFakeDb, type Row } from './payroll-fake-db'
import { draftRun, employee, line, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'

const C = 'company-sport'
const RUN = 'run-2026-10'
const SRE = `sre-${RUN}-emp-tranare`

interface Paid {
  amount: number
  month: number
  paymentDate?: string
  status?: string
  benefits?: number
  category?: string
  basisOverride?: number
}

function scenario(pay: number, paid: Paid[] = [], over: Row = {}): Record<string, Row[]> {
  const coach = employee(C, 'emp-tranare', {
    first_name: 'Tove',
    salary_type: 'monthly',
    monthly_salary: pay,
    tax_table_number: null,
    vacation_rule: 'none',
    vacation_days_per_year: 0,
    sports_compensation: true,
    ...over,
  })
  const earlier = paid.map((p) => ({ ...p, id: `run-2026-${p.month}` }))
  return {
    salary_payroll_config: [PAYROLL_CONFIG_2026],
    company_settings: [{ company_id: C, entity_type: 'ideell_forening', salary_net_rounding: false, salary_calculation_policy: {} }],
    salary_runs: [
      draftRun(C, RUN, { period_year: 2026, period_month: 10, payment_date: '2026-10-25' }),
      ...earlier.map((p) => ({
        ...draftRun(C, p.id, {
          period_year: 2026,
          period_month: p.month,
          payment_date: p.paymentDate ?? `2026-${String(p.month).padStart(2, '0')}-25`,
        }),
        status: p.status ?? 'booked',
      })),
    ],
    employees: [coach],
    salary_run_employees: [
      rosterRow(C, RUN, coach, { monthly_salary: pay }),
      ...earlier.map((p) =>
        rosterRow(C, p.id, coach, {
          gross_salary: p.amount,
          taxable_income: p.amount + (p.benefits ?? 0),
          avgifter_category: p.category ?? 'sports_compensation',
          avgifter_basis_override: p.basisOverride ?? null,
        }),
      ),
    ],
    salary_line_items: [line(C, SRE, 'li-base', { item_type: 'monthly_salary', description: 'Grundlön', amount: pay })],
    employee_opening_balances: [],
    salary_absence_days: [],
    salary_worked_days: [],
    shift_premium_rules: [],
    employee_benefits: [],
    employee_recurring_lines: [],
  }
}

async function calculate(seed: Record<string, Row[]>) {
  const db = createPayrollFakeDb(seed)
  const result = await runSalaryCalculation({
    supabase: db.supabase,
    companyId: C,
    salaryRunId: RUN,
    log: createLogger('test/run-calculation-sports-compensation'),
    requestId: 'req_sports',
  })
  const sre = db.rows('salary_run_employees').find((row) => row.id === SRE)!
  return { db, result, sre }
}

async function limitWarnings(seed: Record<string, Row[]>) {
  const { result } = await calculate(seed)
  if (!result.ok) throw new Error(JSON.stringify(result))
  return {
    sv: result.warnings.filter((w) => w.includes('halvt prisbasbelopp')),
    en: (result.warningsEn ?? []).filter((w) => w.includes('half a price base amount')),
  }
}

describe('runSalaryCalculation: idrottsersättning', () => {
  beforeEach(() => {
    clearTaxTableCache()
    vi.stubGlobal('fetch', vi.fn(skatteverketFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('pays the whole amount, with no tax, no avgifter and no tax table on file', async () => {
    const { result, sre } = await calculate(scenario(5000))
    expect(result.ok).toBe(true)
    expect(sre).toMatchObject({
      gross_salary: 5000,
      tax_withheld: 0,
      net_salary: 5000,
      avgifter_basis: 0,
      avgifter_amount: 0,
      avgifter_category: 'sports_compensation',
    })
  })

  it('still asks for the tax table, and takes tax, when the tick is off', async () => {
    const missing = await calculate(scenario(5000, [], { sports_compensation: false }))
    expect(missing.result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    const { sre } = await calculate(scenario(30000, [], { sports_compensation: false, tax_table_number: 33 }))
    expect(Number(sre.tax_withheld)).toBeGreaterThan(0)
    expect(Number(sre.avgifter_amount)).toBeGreaterThan(0)
  })

  it('warns in both languages at the limit itself, and not a krona below', async () => {
    const paid = [{ amount: 10000, month: 8 }, { amount: 10000, month: 9 }]
    const at = await limitWarnings(scenario(9600, paid))
    expect(at.sv).toHaveLength(1)
    expect(at.sv[0]).toContain('Tove Testsson')
    expect(at.en).toHaveLength(1)
    expect(await limitWarnings(scenario(9599, paid))).toEqual({ sv: [], en: [] })
  })

  it('counts benefits and runs not yet booked, but no draft and no corrected run', async () => {
    const earlier = (status: string): Paid[] => [{ amount: 20000, benefits: 4600, month: 9, status }]
    expect((await limitWarnings(scenario(5000, earlier('approved')))).sv).toHaveLength(1)
    expect((await limitWarnings(scenario(5000, earlier('draft')))).sv).toEqual([])
    expect((await limitWarnings(scenario(5000, earlier('corrected')))).sv).toEqual([])
  })

  it('counts the year the pay is paid in', async () => {
    const lastYear: Paid[] = [{ amount: 25000, month: 9, paymentDate: '2025-12-30' }]
    expect((await limitWarnings(scenario(5000, lastYear))).sv).toEqual([])
  })

  const UNTICKED = { sports_compensation: false, tax_table_number: 33 }

  it('keeps warning about the earlier months after the tick is gone, until they are corrected', async () => {
    const earlier: Paid[] = [{ amount: 10000, month: 6 }, { amount: 10000, month: 7 }]
    const { db, result } = await calculate(scenario(10000, earlier, UNTICKED))
    if (!result.ok) throw new Error(JSON.stringify(result))
    const [warning] = result.warnings.filter((w) => w.includes('Tidigare i år har ersättning betalats ut utan arbetsgivaravgifter'))
    expect(warning).toContain('Tove Testsson')
    expect(warning).toContain('sätt skatteavdraget till 0 kr')
    expect((await loadRunReview(db.supabase, C, RUN))!.employees[0].warnings).toContainEqual({
      code: 'sports_compensation_earlier',
      blocking: false,
      exempt: 20000,
      limit: 29600,
    })

    const corrected = earlier.map((p) => ({ ...p, category: 'standard' }))
    expect((await limitWarnings(scenario(10000, corrected, UNTICKED))).sv).toEqual([])
    // Below the limit the earlier months stay free from avgifter.
    expect((await limitWarnings(scenario(9599, earlier, UNTICKED))).sv).toEqual([])
  })

  it('warns about earlier months adjusted by hand before the tick existed', async () => {
    const byHand: Paid[] = [{ amount: 20000, month: 9, category: 'standard', basisOverride: 0 }]
    const { db, result } = await calculate(scenario(10000, byHand, UNTICKED))
    if (!result.ok) throw new Error(JSON.stringify(result))
    const [warning] = result.warnings.filter((w) => w.includes('Tidigare i år har ersättning betalats ut'))
    expect(warning).toContain('Var det idrottsersättning')
    expect(warning).toContain('Rensa där också ett avgiftsunderlag')
    expect((await loadRunReview(db.supabase, C, RUN))!.employees[0].warnings).toContainEqual({
      code: 'sports_compensation_earlier',
      blocking: false,
      exempt: 20000,
      limit: 29600,
    })
  })

  it('never warns about months adjusted by hand where the legal form pays no idrottsersättning', async () => {
    const seed = scenario(10000, [{ amount: 20000, month: 9, category: 'standard', basisOverride: 0 }], UNTICKED)
    seed.company_settings[0].entity_type = 'aktiebolag'
    expect((await limitWarnings(seed)).sv).toEqual([])
  })

  it('refuses a tick left behind by a change of legal form, by name', async () => {
    const seed = scenario(5000)
    seed.company_settings[0].entity_type = 'aktiebolag'
    const { result } = await calculate(seed)
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(JSON.stringify(result)).toContain('Tove Testsson: Idrottsersättning gäller bara')
  })

  it('reads the legal form from the company when the settings have none', async () => {
    const seed = scenario(5000)
    seed.company_settings[0].entity_type = null
    seed.companies = [{ id: C, entity_type: 'ideell_forening' }]
    expect((await calculate(seed)).result.ok).toBe(true)

    const byHand = scenario(10000, [{ amount: 20000, month: 9, category: 'standard', basisOverride: 0 }], UNTICKED)
    byHand.company_settings[0].entity_type = null
    byHand.companies = [{ id: C, entity_type: 'ideell_forening' }]
    expect((await limitWarnings(byHand)).sv).toHaveLength(1)
  })

  const correction = (category: string, over: Row, basisOverride: number | null = null) => {
    const seed = scenario(5000, [{ amount: 5000, month: 9, category, status: 'corrected' }], over)
    Object.assign(seed.salary_runs[0], { corrects_run_id: 'run-2026-9', is_correction: true })
    Object.assign(seed.salary_run_employees[1], { avgifter_basis_override: basisOverride })
    return seed
  }
  const correctionWarnings = async (seed: Record<string, Row[]>) => {
    const { result } = await calculate(seed)
    if (!result.ok) throw new Error(JSON.stringify(result))
    return result.warnings.filter((w) => w.startsWith('Månaden som rättas beräknades'))
  }

  it('says so when a correction reads another tick than the month was calculated with', async () => {
    const dropped = await correctionWarnings(correction('sports_compensation', UNTICKED))
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toContain('sätt skatteavdraget till 0 kr')
    const added = await correctionWarnings(correction('standard', {}))
    expect(added).toHaveLength(1)
    expect(added[0]).toContain('utan skatt och avgifter')
  })

  it('is silent when the correction declares the month as before', async () => {
    expect(await correctionWarnings(correction('sports_compensation', {}))).toEqual([])
    expect(await correctionWarnings(correction('standard', UNTICKED))).toEqual([])
    // Adjusted by hand to no avgiftsunderlag: the tick says the same thing.
    expect(await correctionWarnings(correction('standard', {}, 0))).toEqual([])
  })

  it('never asks for a tax table on file that it does not use', async () => {
    const fetchMock = vi.fn(skatteverketFetch)
    vi.stubGlobal('fetch', fetchMock)
    const { result } = await calculate(scenario(5000, [], { tax_table_number: 33 }))
    expect(result.ok).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('accrues vacation pay without avgifter', async () => {
    const { sre } = await calculate(scenario(5000, [], { vacation_rule: 'procentregeln', vacation_days_per_year: 25 }))
    expect(Number(sre.vacation_accrual)).toBe(600)
    expect(Number(sre.vacation_accrual_avgifter)).toBe(0)
  })

  it('calculates as the tick says past the limit too: the warning decides nothing', async () => {
    const { sre } = await calculate(scenario(30000))
    expect(sre).toMatchObject({ tax_withheld: 0, avgifter_amount: 0, avgifter_category: 'sports_compensation' })
  })

  it('leaves F-skatt to its own rules', async () => {
    const { sre, result } = await calculate(scenario(30000, [], { f_skatt_status: 'f_skatt' }))
    expect(sre.avgifter_category).toBe('exempt')
    if (!result.ok) throw new Error('calculation failed')
    expect(result.warnings.filter((w) => w.includes('halvt prisbasbelopp'))).toEqual([])
  })

  it('the review before approval warns on the same krona, and never about a tax table', async () => {
    const warnings = async (pay: number) => {
      const { db } = await calculate(scenario(pay, [{ amount: 20000, month: 9 }]))
      const review = await loadRunReview(db.supabase, C, RUN)
      return review!.employees[0].warnings
    }
    expect(await warnings(9600)).toContainEqual({
      code: 'sports_compensation_limit',
      blocking: false,
      paid: 29600,
      limit: 29600,
    })
    const below = (await warnings(9599)).map((w) => w.code)
    expect(below).not.toContain('sports_compensation_limit')
    expect(below).not.toContain('tax_table_missing')
  })
})
