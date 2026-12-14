import { describe, expect, it } from 'vitest'
import {
  ApiPayInputRowSchema,
  ApiPayInputsUpsertSchema,
  deletePayInputs,
  OWN_HOURLY_SALARY_INPUT_MESSAGE,
  PAY_INPUT_CLAIM_HEADER,
  PAY_INPUT_ITEM_TYPES,
  pricePayInput,
  upsertPayInputs,
  type ApiPayInputsUpsert,
} from '../pay-inputs'
import { createPayrollFakeDb, type PayrollFakeDbOptions, type Row } from './payroll-fake-db'
import { draftRun, employee, rosterRow } from './payroll-fixtures'

const C = 'company-inputs'
const OCTOBER = 'run-2026-10'
const NOVEMBER = 'run-2026-11'

describe('pricePayInput', () => {
  const ob = { item_type: 'other', default_unit_price: 38.5 }

  it("prices quantity x the pay type's default price, or the row's own price, or its amount", () => {
    expect(pricePayInput({ quantity: 10, unit_price: null, amount: null }, ob, 'monthly')).toMatchObject({ ok: true, amount: 385, unitPrice: 38.5 })
    expect(pricePayInput({ quantity: 2, unit_price: 41, amount: null }, ob, 'monthly')).toMatchObject({ ok: true, amount: 82, unitPrice: 41 })
    expect(pricePayInput({ quantity: 3, unit_price: null, amount: 100 }, ob, 'hourly')).toMatchObject({ ok: true, amount: 100 })
  })

  it('stores a deduction from a quantity negative', () => {
    expect(
      pricePayInput({ quantity: 4, unit_price: null, amount: null }, { item_type: 'gross_deduction_other', default_unit_price: 55 }, 'monthly'),
    ).toMatchObject({ ok: true, amount: -220 })
  })

  it('refuses a row with no price, and a negative amount on a type that is only ever paid out', () => {
    expect(pricePayInput({ quantity: 4, unit_price: null, amount: null }, { item_type: 'bonus', default_unit_price: null }, 'monthly')).toMatchObject({
      ok: false,
      reason: 'price_missing',
    })
    expect(pricePayInput({ quantity: -2, unit_price: 290, amount: null }, { item_type: 'traktamente_taxfree', default_unit_price: null }, 'monthly')).toMatchObject({
      ok: false,
      reason: 'amount_sign',
    })
  })

  it('refuses the line types the calculation owns or prices by its own rules', () => {
    for (const itemType of ['ob_weekday_evening', 'overtime_50', 'sick_day2_14', 'vab', 'monthly_salary', 'vacation', 'semesterersattning', 'net_deduction_benefit_payment']) {
      expect(PAY_INPUT_ITEM_TYPES).not.toContain(itemType)
      for (const salaryType of ['monthly', 'hourly']) {
        expect(pricePayInput({ quantity: 1, unit_price: null, amount: 100 }, { item_type: itemType, default_unit_price: null }, salaryType)).toMatchObject({
          ok: false,
          reason: 'pay_type_not_allowed',
        })
      }
    }
    for (const itemType of ['other', 'overtime', 'hourly_salary', 'bonus', 'traktamente_taxfree', 'gross_deduction_other']) {
      expect(PAY_INPUT_ITEM_TYPES).toContain(itemType)
    }
  })

  it('takes Timlön as mertid for a monthly-paid employee, and refuses it for one paid by the hour, whose timlön the run prices from the worked hours', () => {
    const mertid = { item_type: 'hourly_salary', default_unit_price: 200 }
    expect(pricePayInput({ quantity: 10, unit_price: null, amount: null }, mertid, 'monthly')).toMatchObject({
      ok: true,
      itemType: 'hourly_salary',
      amount: 2000,
    })
    expect(pricePayInput({ quantity: 10, unit_price: null, amount: null }, mertid, 'hourly')).toEqual({
      ok: false,
      reason: 'pay_type_not_allowed',
      message: OWN_HOURLY_SALARY_INPUT_MESSAGE,
    })
  })
})

describe('ApiPayInputRowSchema', () => {
  const base = { employee_number: '17', pay_type_code: 'OB1', date: '2026-11-14', quantity: 2 }

  it('takes an employee by id or by number, never both or neither', () => {
    expect(ApiPayInputRowSchema.safeParse(base).success).toBe(true)
    expect(ApiPayInputRowSchema.safeParse({ ...base, employee_number: undefined, employee_id: crypto.randomUUID() }).success).toBe(true)
    expect(ApiPayInputRowSchema.safeParse({ ...base, employee_id: crypto.randomUUID() }).success).toBe(false)
    expect(ApiPayInputRowSchema.safeParse({ ...base, employee_number: undefined }).success).toBe(false)
  })

  it('needs a quantity or an amount, refuses a zero quantity and a third decimal', () => {
    expect(ApiPayInputRowSchema.safeParse({ ...base, quantity: undefined }).success).toBe(false)
    expect(ApiPayInputRowSchema.safeParse({ ...base, quantity: undefined, amount: 500 }).success).toBe(true)
    expect(ApiPayInputRowSchema.safeParse({ ...base, quantity: 0 }).success).toBe(false)
    expect(ApiPayInputRowSchema.safeParse({ ...base, quantity: 1.255 }).success).toBe(false)
    expect(ApiPayInputRowSchema.safeParse({ ...base, quantity: 1.25 }).success).toBe(true)
  })

  it('takes a lower-case source and a replace window that is not inverted', () => {
    const body = { rows: [base] }
    expect(ApiPayInputsUpsertSchema.safeParse({ ...body, source: 'planday' }).success).toBe(true)
    expect(ApiPayInputsUpsertSchema.safeParse({ ...body, source: 'Planday' }).success).toBe(false)
    expect(ApiPayInputsUpsertSchema.safeParse({ ...body, replace: { from: '2026-11-30', to: '2026-11-01' } }).success).toBe(false)
  })
})

function payType(id: string, overrides: Row = {}): Row {
  return {
    id,
    company_id: C,
    code: 'OB1',
    name: 'OB kväll',
    item_type: 'other',
    account_number: null,
    default_unit_price: 38.5,
    is_active: true,
    ...overrides,
  }
}

/** A booked October (window October) and a November draft with Anna on it. */
function seed(extra: Partial<Record<string, Row[]>> = {}, options: PayrollFakeDbOptions = {}) {
  const anna = employee(C, 'emp-anna', { first_name: 'Anna', employee_number: 'A-17' })
  const bo = employee(C, 'emp-bo', { first_name: 'Bo', employee_number: '18' })
  return createPayrollFakeDb({
    salary_runs: [
      draftRun(C, OCTOBER, {
        status: 'booked',
        period_year: 2026,
        period_month: 10,
        payment_date: '2026-10-23',
        deviation_period_start: '2026-10-01',
        deviation_period_end: '2026-10-31',
      }),
      draftRun(C, NOVEMBER, {
        period_year: 2026,
        period_month: 11,
        payment_date: '2026-11-25',
        deviation_period_start: '2026-11-01',
        deviation_period_end: '2026-11-30',
      }),
    ],
    employees: [anna, bo],
    salary_run_employees: [
      { ...rosterRow(C, OCTOBER, anna), id: 'sre-oct-anna' },
      { ...rosterRow(C, NOVEMBER, anna), id: 'sre-nov-anna', calculation_breakdown: { steps: [] } },
    ],
    salary_pay_types: [
      payType('pt-ob1'),
      payType('pt-bonus', { code: 'BONUS', name: 'Bonus', item_type: 'bonus', default_unit_price: null }),
      payType('pt-old', { code: 'OLD', is_active: false }),
      payType('pt-obrule', { code: 'OBR', item_type: 'ob_weekday_evening' }),
      payType('pt-mer', { code: 'MER', name: 'Mertid', item_type: 'hourly_salary', default_unit_price: 200 }),
    ],
    salary_pay_inputs: [],
    salary_line_items: [],
    ...extra,
  } as Record<string, Row[]>, options)
}

function request(overrides: Partial<ApiPayInputsUpsert> = {}): ApiPayInputsUpsert {
  return {
    source: 'planday',
    rows: [
      { employee_number: 'a-17', pay_type_code: 'ob1', date: '2026-11-14', quantity: 10 },
      { employee_number: '18', pay_type_code: 'BONUS', date: '2026-11-20', amount: 2500, dimensions: { '6': 'P17' } },
    ],
    ...overrides,
  }
}

describe('upsertPayInputs', () => {
  it('stores rows by anställningsnummer and pay type code, whatever their case', async () => {
    const db = seed()
    const result = await upsertPayInputs(db.supabase as never, { companyId: C, request: request() })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.count).toBe(2)
    expect(result.data.rows).toEqual([
      expect.objectContaining({ employee_id: 'emp-anna', pay_type_code: 'OB1', date: '2026-11-14', quantity: 10, source: 'planday', external_ref: null }),
      expect.objectContaining({ employee_id: 'emp-bo', pay_type_code: 'BONUS', amount: 2500, dimensions: { '6': 'P17' } }),
    ])
    // The row keeps what was sent: the pay type's default price applies when it is calculated.
    expect(db.rows('salary_pay_inputs').find((row) => row.employee_id === 'emp-anna')).toMatchObject({ unit_price: null, amount: null })
  })

  it('converges on the same rows when the same request is sent again', async () => {
    const db = seed()
    await upsertPayInputs(db.supabase as never, { companyId: C, request: request() })
    const again = await upsertPayInputs(db.supabase as never, {
      companyId: C,
      request: request({ rows: [{ employee_number: 'A-17', pay_type_code: 'OB1', date: '2026-11-14', quantity: 12 }] }),
    })
    expect(again.ok).toBe(true)
    expect(db.rows('salary_pay_inputs')).toHaveLength(2)
    expect(db.rows('salary_pay_inputs').find((row) => row.employee_id === 'emp-anna')?.quantity).toBe(12)
  })

  it('names every refused row at once, and writes none', async () => {
    const db = seed()
    const result = await upsertPayInputs(db.supabase as never, {
      companyId: C,
      request: request({
        rows: [
          { employee_number: '99', pay_type_code: 'OB1', date: '2026-11-14', quantity: 1 },
          { employee_number: '18', pay_type_code: 'NOPE', date: '2026-11-14', quantity: 1 },
          { employee_number: '18', pay_type_code: 'OLD', date: '2026-11-14', quantity: 1 },
          { employee_number: '18', pay_type_code: 'OBR', date: '2026-11-14', quantity: 1 },
          { employee_number: '18', pay_type_code: 'BONUS', date: '2026-11-14', quantity: 1 },
          { employee_number: '18', pay_type_code: 'OB1', date: '2026-11-15', quantity: 1 },
          { employee_number: '18', pay_type_code: 'ob1', date: '2026-11-15', quantity: 2 },
        ],
      }),
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('PAY_INPUT_ROWS_REFUSED')
    expect((result.details?.rows as Array<{ index: number; reason: string }>).map(({ index, reason }) => [index, reason])).toEqual([
      [0, 'employee_not_found'],
      [1, 'pay_type_unknown'],
      [2, 'pay_type_inactive'],
      [3, 'pay_type_not_allowed'],
      [4, 'price_missing'],
      [6, 'duplicate_row'],
    ])
    expect(db.rows('salary_pay_inputs')).toHaveLength(0)
  })

  it('refuses a Timlön row for an employee paid by the hour, and stores one for a monthly-paid employee as mertid', async () => {
    const db = seed({
      employees: [
        employee(C, 'emp-anna', { first_name: 'Anna', employee_number: 'A-17' }),
        employee(C, 'emp-bo', { first_name: 'Bo', employee_number: '18', salary_type: 'hourly', monthly_salary: 0, hourly_rate: 200 }),
      ],
    })
    const rows = [
      { employee_number: 'A-17', pay_type_code: 'MER', date: '2026-11-14', quantity: 10 },
      { employee_number: '18', pay_type_code: 'MER', date: '2026-11-14', quantity: 10 },
    ]

    const refused = await upsertPayInputs(db.supabase as never, { companyId: C, request: request({ rows }) })
    expect(refused).toMatchObject({ ok: false, code: 'PAY_INPUT_ROWS_REFUSED' })
    if (refused.ok) return
    expect(refused.details?.rows).toEqual([
      { index: 1, field: 'pay_type_code', reason: 'pay_type_not_allowed', message: OWN_HOURLY_SALARY_INPUT_MESSAGE },
    ])
    expect(db.rows('salary_pay_inputs')).toHaveLength(0)

    const mertid = await upsertPayInputs(db.supabase as never, { companyId: C, request: request({ rows: rows.slice(0, 1) }) })
    expect(mertid.ok).toBe(true)
    expect(db.rows('salary_pay_inputs')).toEqual([expect.objectContaining({ employee_id: 'emp-anna', pay_type_id: 'pt-mer', quantity: 10 })])
  })

  it('judges rows on a pay type the caller creates before the write on a dry run, as the write will, and never writes one', async () => {
    const db = seed({
      employees: [
        employee(C, 'emp-anna', { first_name: 'Anna', employee_number: 'A-17' }),
        employee(C, 'emp-bo', { first_name: 'Bo', employee_number: '18', salary_type: 'hourly', monthly_salary: 0, hourly_rate: 200 }),
      ],
    })
    const newPayTypes = [{ code: 'TIM', name: 'Timlön', item_type: 'hourly_salary', account_number: null, default_unit_price: 200, is_active: true }]
    const anna = { employee_number: 'A-17', pay_type_code: 'TIM', date: '2026-11-14', quantity: 10 }

    const priced = await upsertPayInputs(db.supabase as never, { companyId: C, request: request({ rows: [anna] }), dryRun: true, newPayTypes })
    expect(priced).toMatchObject({ ok: true, data: { count: 1, rows: [{ employee_id: 'emp-anna', pay_type_code: 'TIM', amount: 2000, description: 'Timlön' }] } })

    const hourly = await upsertPayInputs(db.supabase as never, {
      companyId: C,
      request: request({ rows: [anna, { ...anna, employee_number: '18', pay_type_code: 'tim' }] }),
      dryRun: true,
      newPayTypes,
    })
    expect(hourly).toMatchObject({
      ok: false,
      code: 'PAY_INPUT_ROWS_REFUSED',
      details: { rows: [{ index: 1, field: 'pay_type_code', reason: 'pay_type_not_allowed', message: OWN_HOURLY_SALARY_INPUT_MESSAGE }] },
    })

    // A new row on a date the booked October read is late on the new pay type too.
    const late = await upsertPayInputs(db.supabase as never, {
      companyId: C,
      request: request({ rows: [{ ...anna, date: '2026-10-20' }] }),
      dryRun: true,
      newPayTypes,
    })
    expect(late).toMatchObject({ ok: false, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { reason: 'late_day_needs_later_run' } })

    // Without a dry run the pay type does not exist: the write names it unknown.
    const written = await upsertPayInputs(db.supabase as never, { companyId: C, request: request({ rows: [anna] }), newPayTypes })
    expect(written).toMatchObject({ ok: false, code: 'PAY_INPUT_ROWS_REFUSED', details: { rows: [{ reason: 'pay_type_unknown' }] } })
    expect(db.rows('salary_pay_inputs')).toHaveLength(0)
  })

  it("with replace, deletes the source's other rows in the window and nothing else", async () => {
    const db = seed({
      salary_pay_inputs: [
        { id: 'in-stale', company_id: C, employee_id: 'emp-bo', pay_type_id: 'pt-ob1', input_date: '2026-11-03', quantity: 1, source: 'planday', external_ref: '', dimensions: {} },
        { id: 'in-other-source', company_id: C, employee_id: 'emp-bo', pay_type_id: 'pt-ob1', input_date: '2026-11-03', quantity: 1, source: 'api', external_ref: '', dimensions: {} },
        { id: 'in-december', company_id: C, employee_id: 'emp-bo', pay_type_id: 'pt-ob1', input_date: '2026-12-01', quantity: 1, source: 'planday', external_ref: '', dimensions: {} },
      ],
      // The November draft derived a line from the stale row.
      salary_line_items: [
        { id: 'li-stale', company_id: C, salary_run_employee_id: 'sre-nov-anna', item_type: 'other', description: 'OB kväll', amount: 38.5, source_pay_input_id: 'in-stale' },
      ],
    })
    const replace = { from: '2026-11-01', to: '2026-11-30' }

    const preview = await upsertPayInputs(db.supabase as never, { companyId: C, request: request({ replace }), dryRun: true })
    expect(preview).toMatchObject({ ok: true, data: { count: 2, deleted_count: 1 } })
    expect(db.rows('salary_pay_inputs')).toHaveLength(3)

    const result = await upsertPayInputs(db.supabase as never, { companyId: C, request: request({ replace }) })
    expect(result).toMatchObject({ ok: true, data: { count: 2, deleted_count: 1 } })
    expect(db.rows('salary_pay_inputs').map((row) => row.id)).not.toContain('in-stale')
    expect(db.rows('salary_pay_inputs').map((row) => row.id)).toEqual(expect.arrayContaining(['in-other-source', 'in-december']))
    expect(db.rows('salary_line_items').map((row) => row.id)).not.toContain('li-stale')
  })

  it('refuses a row dated outside the replace window', async () => {
    const db = seed()
    const result = await upsertPayInputs(db.supabase as never, {
      companyId: C,
      request: request({ replace: { from: '2026-11-15', to: '2026-11-30' } }),
    })
    expect(result).toMatchObject({ ok: false, code: 'PAY_INPUT_ROWS_REFUSED' })
  })

  it('refuses a new row on a date a booked run read, and stores it carried to the next draft when named', async () => {
    const db = seed()
    const late = request({ rows: [{ employee_number: 'A-17', pay_type_code: 'OB1', date: '2026-10-20', quantity: 3 }] })

    const refused = await upsertPayInputs(db.supabase as never, { companyId: C, request: late })
    expect(refused).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { reason: 'late_day_needs_later_run', employee_id: 'emp-anna' },
    })

    const carried = await upsertPayInputs(db.supabase as never, {
      companyId: C,
      request: { ...late, carried_to_run_id: NOVEMBER },
    })
    expect(carried.ok).toBe(true)
    expect(db.rows('salary_pay_inputs')[0]).toMatchObject({ input_date: '2026-10-20', carried_to_run_id: NOVEMBER })
  })

  it("clears the calculation of the draft run that reads the rows", async () => {
    const db = seed()
    await upsertPayInputs(db.supabase as never, { companyId: C, request: request() })
    expect(db.rows('salary_run_employees').find((row) => row.id === 'sre-nov-anna')?.calculation_breakdown).toBeNull()
  })

  describe("an employee's approved report: the claim and the minute it has", () => {
    const reported = request({
      source: 'anstalld',
      rows: [{ employee_id: 'emp-anna', pay_type_code: 'OB1', date: '2026-11-14', quantity: 2.5, external_ref: 'report-1' }],
    })
    const claim = { reportId: 'report-1', claimedAt: '2026-11-14T10:00:00.123456+00:00' }

    it('names the claim in its header, so the database lets the write through only while it holds', async () => {
      const db = seed()
      const named: string[][] = []
      const supabase = {
        ...db.supabase,
        from: (table: string) => {
          const builder = db.supabase.from(table) as unknown as { setHeader: (n: string, v: string) => unknown }
          const setHeader = builder.setHeader.bind(builder)
          builder.setHeader = (name, value) => {
            named.push([table, name, value])
            return setHeader(name, value)
          }
          return builder
        },
      }
      const result = await upsertPayInputs(supabase as never, { companyId: C, request: reported, reportClaim: claim })
      expect(result.ok).toBe(true)
      expect(named).toContainEqual(['salary_pay_inputs', PAY_INPUT_CLAIM_HEADER, 'report-1 2026-11-14T10:00:00.123456+00:00'])
      expect(db.rows('salary_pay_inputs')).toEqual([
        expect.objectContaining({ source: 'anstalld', external_ref: 'report-1', quantity: 2.5 }),
      ])
    })

    it('answers PAY_INPUTS_CLAIM_LOST when the database refuses the write for a claim that is gone', async () => {
      const db = seed({}, {
        failOn: ({ table, op }) =>
          table === 'salary_pay_inputs' && op === 'upsert'
            ? { code: '55P03', message: "EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST: the approval's claim on the report is no longer held" }
            : false,
      })
      const result = await upsertPayInputs(db.supabase as never, { companyId: C, request: reported, reportClaim: claim })
      expect(result).toEqual({ ok: false, code: 'PAY_INPUTS_CLAIM_LOST' })
      expect(db.rows('salary_pay_inputs')).toEqual([])
    })

    it('writes nothing, not even a cleared calculation, once the minute has passed', async () => {
      const db = seed()
      const result = await upsertPayInputs(db.supabase as never, { companyId: C, request: reported, stillOnTime: () => false })
      expect(result).toEqual({ ok: false, code: 'PAY_INPUTS_WRITE_TOO_LATE' })
      expect(db.rows('salary_pay_inputs')).toEqual([])
      expect(db.rows('salary_run_employees').find((row) => row.id === 'sre-nov-anna')?.calculation_breakdown).not.toBeNull()
    })

    it('asks again after clearing the calculation, and sends no write when the minute ran out meanwhile', async () => {
      const db = seed()
      const answers = [true, false]
      const result = await upsertPayInputs(db.supabase as never, {
        companyId: C,
        request: reported,
        stillOnTime: () => answers.shift() ?? false,
      })
      expect(result).toEqual({ ok: false, code: 'PAY_INPUTS_WRITE_TOO_LATE' })
      expect(db.rows('salary_pay_inputs')).toEqual([])
    })
  })
})

describe('deletePayInputs', () => {
  it("deletes the source's rows in the window, counting them first on a dry run", async () => {
    const db = seed({
      salary_pay_inputs: [
        { id: 'in-1', company_id: C, employee_id: 'emp-bo', pay_type_id: 'pt-ob1', input_date: '2026-11-03', quantity: 1, source: 'planday', external_ref: '', dimensions: {} },
        { id: 'in-2', company_id: C, employee_id: 'emp-bo', pay_type_id: 'pt-ob1', input_date: '2026-11-03', quantity: 1, source: 'api', external_ref: '', dimensions: {} },
      ],
    })
    const window = { companyId: C, source: 'planday', from: '2026-11-01', to: '2026-11-30' }
    expect(await deletePayInputs(db.supabase as never, { ...window, dryRun: true })).toEqual({ ok: true, data: { deleted_count: 1 } })
    expect(db.rows('salary_pay_inputs')).toHaveLength(2)
    expect(await deletePayInputs(db.supabase as never, window)).toEqual({ ok: true, data: { deleted_count: 1 } })
    expect(db.rows('salary_pay_inputs').map((row) => row.id)).toEqual(['in-2'])
  })

  it("refuses, on a dry run too, to remove a row a corrected run's paid line names, by DELETE or by replace, and writes nothing", async () => {
    const anna = employee(C, 'emp-anna', { first_name: 'Anna', employee_number: 'A-17' })
    const window = { period_year: 2026, period_month: 10, payment_date: '2026-10-23', deviation_period_start: '2026-10-01', deviation_period_end: '2026-10-31' }
    const line = { company_id: C, item_type: 'other', description: 'OB kväll', amount: 38.5, source_pay_input_id: 'in-oct' }
    const input = { company_id: C, employee_id: 'emp-anna', pay_type_id: 'pt-ob1', quantity: 1, source: 'planday', external_ref: '', dimensions: {} }
    const db = seed({
      salary_runs: [
        draftRun(C, OCTOBER, { ...window, status: 'corrected' }),
        draftRun(C, 'run-2026-10-correction', { ...window, is_correction: true, corrects_run_id: OCTOBER }),
      ],
      salary_run_employees: [
        { ...rosterRow(C, OCTOBER, anna), id: 'sre-oct-anna' },
        { ...rosterRow(C, 'run-2026-10-correction', anna), id: 'sre-oct-correction-anna' },
      ],
      salary_pay_inputs: [
        { ...input, id: 'in-oct', input_date: '2026-10-05' },
        { ...input, id: 'in-resent', input_date: '2026-10-20' },
      ],
      salary_line_items: [
        { ...line, id: 'li-paid', salary_run_employee_id: 'sre-oct-anna' },
        { ...line, id: 'li-copy', salary_run_employee_id: 'sre-oct-correction-anna' },
      ],
    })
    const refused = { ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: ['in-oct'] } }
    const replace = request({
      rows: [{ employee_number: 'A-17', pay_type_code: 'OB1', date: '2026-10-20', quantity: 2 }],
      replace: { from: '2026-10-01', to: '2026-10-31' },
    })

    for (const dryRun of [true, false]) {
      expect(await deletePayInputs(db.supabase as never, { companyId: C, source: 'planday', from: '2026-10-01', to: '2026-10-31', dryRun })).toEqual(refused)
      expect(await upsertPayInputs(db.supabase as never, { companyId: C, request: replace, dryRun })).toEqual(refused)
    }
    expect(db.rows('salary_line_items').map((row) => row.id)).toEqual(['li-paid', 'li-copy'])
    expect(db.rows('salary_pay_inputs').map((row) => [row.id, row.quantity])).toEqual([['in-oct', 1], ['in-resent', 1]])
  })

  it('refuses to delete a row a booked run read', async () => {
    const db = seed({
      salary_pay_inputs: [
        { id: 'in-oct', company_id: C, employee_id: 'emp-anna', pay_type_id: 'pt-ob1', input_date: '2026-10-05', quantity: 1, source: 'planday', external_ref: '', dimensions: {} },
      ],
    })
    const result = await deletePayInputs(db.supabase as never, { companyId: C, source: 'planday', from: '2026-10-01', to: '2026-10-31' })
    expect(result).toMatchObject({ ok: false, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { reason: 'read_by_settled_run' } })
    expect(db.rows('salary_pay_inputs')).toHaveLength(1)
  })
})
