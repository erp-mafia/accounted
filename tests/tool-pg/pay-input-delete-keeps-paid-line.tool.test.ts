/**
 * Removing a pay input (lib/salary/pay-inputs.ts) over a real PostgREST and
 * Postgres, while a corrected run's payslip line names it.
 *
 * Korrigera lönekörning marks the paid original `corrected` and copies its
 * lines, pay-input provenance included, onto a draft correction run for the
 * same period (correct-run.ts). The register locks let the correction's
 * window be edited: the correction reads the rows in the original's place
 * (register-locks.ts). A removed row takes the lines draft runs derived from
 * it, which the next calculation would drop anyway. The original's line is
 * what was paid and booked, and stays as it was: the row it names stays too
 * (the NO ACTION key from salary_line_items.source_pay_input_id), and the
 * removal is refused with PAY_INPUT_IN_USE before anything is written, on a
 * dry run too.
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { deletePayInputs, upsertPayInputs } from '@/lib/salary/pay-inputs'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

describe('removing a pay input that a corrected run paid, over a real PostgREST', () => {
  let companyId: string
  let userId: string
  let employeeId: string
  let payTypeId: string

  async function insertRun(fields: {
    year: number
    month: number
    status: string
    correctsRunId?: string
  }): Promise<string> {
    const id = randomUUID()
    const month = String(fields.month).padStart(2, '0')
    const lastDay = new Date(Date.UTC(fields.year, fields.month, 0)).getUTCDate()
    await getPool().query(
      `INSERT INTO public.salary_runs
         (id, company_id, user_id, period_year, period_month, payment_date, status,
          deviation_period_start, deviation_period_end, is_correction, corrects_run_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        id,
        companyId,
        userId,
        fields.year,
        fields.month,
        `${fields.year}-${month}-25`,
        fields.status,
        `${fields.year}-${month}-01`,
        `${fields.year}-${month}-${lastDay}`,
        fields.correctsRunId !== undefined,
        fields.correctsRunId ?? null,
      ],
    )
    return id
  }

  async function insertRosterRow(runId: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_run_employees
         (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree)
       VALUES ($1, $2, $3, $4, 'monthly', 30000, 100)`,
      [id, runId, employeeId, companyId],
    )
    return id
  }

  async function insertInput(date: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_pay_inputs (id, company_id, employee_id, pay_type_id, input_date, quantity, source)
       VALUES ($1, $2, $3, $4, $5, 4, 'planday')`,
      [id, companyId, employeeId, payTypeId, date],
    )
    return id
  }

  async function insertDerivedLine(rosterRowId: string, inputId: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_line_items
         (id, salary_run_employee_id, company_id, item_type, description, quantity, unit_price, amount,
          is_taxable, is_avgift_basis, is_vacation_basis, is_gross_deduction, is_net_deduction, source_pay_input_id)
       VALUES ($1, $2, $3, 'other', 'OB kväll', 4, 38.5, 154, true, true, true, false, false, $4)`,
      [id, rosterRowId, companyId, inputId],
    )
    return id
  }

  async function storedLines(rosterRowId: string) {
    const { rows } = await getPool().query<{ id: string; amount: string; source_pay_input_id: string | null }>(
      `SELECT id, amount, source_pay_input_id FROM public.salary_line_items WHERE salary_run_employee_id = $1`,
      [rosterRowId],
    )
    return rows.map((row) => ({ ...row, amount: Number(row.amount) }))
  }

  async function storedInputIds(): Promise<string[]> {
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.salary_pay_inputs WHERE company_id = $1 ORDER BY input_date`,
      [companyId],
    )
    return rows.map((row) => row.id)
  }

  /** October paid and corrected, its correction a draft with the copied line; November a draft. */
  async function seedCorrectedOctober() {
    const original = await insertRun({ year: 2026, month: 10, status: 'corrected' })
    const correction = await insertRun({ year: 2026, month: 10, status: 'draft', correctsRunId: original })
    const originalRow = await insertRosterRow(original)
    const correctionRow = await insertRosterRow(correction)
    const inputId = await insertInput('2026-10-14')
    const paidLine = await insertDerivedLine(originalRow, inputId)
    await insertDerivedLine(correctionRow, inputId)
    return { originalRow, correctionRow, inputId, paidLine }
  }

  beforeEach(async () => {
    ;({ companyId, userId } = await seedCompany())
    employeeId = randomUUID()
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary, employee_number)
       VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', 'employee', '2026-01-01', 100, 'monthly', 30000, 'A-17')`,
      [employeeId, companyId, userId, `enc-payload-${employeeId}`],
    )
    payTypeId = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_pay_types (id, company_id, code, name, item_type, default_unit_price)
       VALUES ($1, $2, 'OB1', 'OB kväll', 'other', 38.5)`,
      [payTypeId, companyId],
    )
  })

  for (const dryRun of [true, false]) {
    const run = dryRun ? ' (dry run)' : ''

    it(`a delete in the correction's window leaves the corrected run's line as it was paid, and keeps the row it names${run}`, async () => {
      const { originalRow, correctionRow, inputId, paidLine } = await seedCorrectedOctober()

      const result = await deletePayInputs(createToolPgClient(), {
        companyId,
        source: 'planday',
        from: '2026-10-01',
        to: '2026-10-31',
        dryRun,
      })

      expect(await storedLines(originalRow)).toEqual([{ id: paidLine, amount: 154, source_pay_input_id: inputId }])
      expect(result).toEqual({ ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: [inputId] } })
      expect(await storedInputIds()).toEqual([inputId])
      // Refused before anything is written: the correction keeps its copy too.
      expect(await storedLines(correctionRow)).toHaveLength(1)
    })

    it(`a replace that leaves the row out is refused the same way, and writes none of its rows${run}`, async () => {
      const { originalRow, inputId, paidLine } = await seedCorrectedOctober()
      const resentId = await insertInput('2026-10-20')

      const result = await upsertPayInputs(createToolPgClient(), {
        companyId,
        request: {
          source: 'planday',
          rows: [{ employee_number: 'A-17', pay_type_code: 'OB1', date: '2026-10-20', quantity: 2 }],
          replace: { from: '2026-10-01', to: '2026-10-31' },
        },
        dryRun,
      })

      expect(await storedLines(originalRow)).toEqual([{ id: paidLine, amount: 154, source_pay_input_id: inputId }])
      expect(result).toEqual({ ok: false, code: 'PAY_INPUT_IN_USE', details: { salary_pay_input_ids: [inputId] } })
      expect(await storedInputIds()).toEqual([inputId, resentId])
      const { rows } = await getPool().query<{ quantity: string }>(`SELECT quantity FROM public.salary_pay_inputs WHERE id = $1`, [resentId])
      expect(Number(rows[0]?.quantity)).toBe(4)
    })
  }

  it('a row only a draft run read goes, with the line the draft derived from it', async () => {
    const november = await insertRun({ year: 2026, month: 11, status: 'draft' })
    const novemberRow = await insertRosterRow(november)
    const inputId = await insertInput('2026-11-14')
    await insertDerivedLine(novemberRow, inputId)

    const result = await deletePayInputs(createToolPgClient(), {
      companyId,
      source: 'planday',
      from: '2026-11-01',
      to: '2026-11-30',
    })

    expect(result).toEqual({ ok: true, data: { deleted_count: 1 } })
    expect(await storedLines(novemberRow)).toEqual([])
    expect(await storedInputIds()).toEqual([])
  })
})
