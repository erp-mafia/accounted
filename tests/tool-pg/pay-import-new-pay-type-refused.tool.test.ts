/**
 * A pay file whose rows go on a pay type the import itself creates
 * (lib/salary/pay-import/import.ts), over a real PostgREST and Postgres.
 *
 * The import keeps the person's choices (the new pay type, the code mapping
 * for the sender, the employee number the file taught) before it writes the
 * registers. A pay type is never deleted, only switched off, so a refusal of
 * the rows after those writes would leave a pay type and a mapping behind
 * for a file that was never read in. The rows on a new pay type are
 * therefore priced and judged against the register locks before anything
 * is written: the preview shows the refusal, and the commit answers it with
 * nothing saved.
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { commitPayImport, previewPayImport, type PayImportDecisions } from '@/lib/salary/pay-import/import'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

describe('a pay file with a pay type the import creates, over a real PostgREST', () => {
  let companyId: string
  let userId: string

  async function insertEmployee(salaryType: 'hourly' | 'monthly'): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
          salary_type, monthly_salary, hourly_rate)
       VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', '2026-01-01', $5, $6, $7)`,
      [id, companyId, userId, `enc-payload-${id}`, salaryType, salaryType === 'monthly' ? 30000 : null, salaryType === 'hourly' ? 200 : null],
    )
    return id
  }

  async function insertRun(status: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs
         (id, company_id, user_id, period_year, period_month, payment_date, status, deviation_period_start, deviation_period_end)
       VALUES ($1, $2, $3, 2026, 11, '2026-11-25', $4, '2026-11-01', '2026-11-30')`,
      [id, companyId, userId, status],
    )
    return id
  }

  /** What the import may have kept: pay types, code mappings, employee numbers and pay inputs of the company. */
  async function stored() {
    const count = async (sql: string) => Number((await getPool().query<{ n: string }>(sql, [companyId])).rows[0].n)
    return {
      pay_types: await count('SELECT count(*) AS n FROM public.salary_pay_types WHERE company_id = $1'),
      code_maps: await count('SELECT count(*) AS n FROM public.salary_pay_code_maps WHERE company_id = $1'),
      employee_numbers: await count('SELECT count(employee_number) AS n FROM public.employees WHERE company_id = $1'),
      pay_inputs: await count('SELECT count(*) AS n FROM public.salary_pay_inputs WHERE company_id = $1'),
    }
  }

  const nothing = { pay_types: 0, code_maps: 0, employee_numbers: 0, pay_inputs: 0 }

  async function readIn(text: string, decisions: PayImportDecisions) {
    const ctx = { supabase: createToolPgClient(), companyId, log: createLogger('tool-pg') }
    const preview = await previewPayImport(ctx, { text, decisions })
    const commit = await commitPayImport(ctx, { text, decisions })
    return { preview, commit }
  }

  beforeEach(async () => {
    ;({ companyId, userId } = await seedCompany())
  })

  it('a Timlön pay type made for an hourly employee is refused in the preview, and the commit keeps no choice', async () => {
    const employeeId = await insertEmployee('hourly')
    const { preview, commit } = await readIn('Anstnr;Datum;Kod;Antal\n117;2026-11-14;120;2\n', {
      codes: { '120': { create: { code: 'TIM', name: 'Timlön', item_type: 'hourly_salary', default_unit_price: 200 } } },
      employees: { '117': { employee_id: employeeId, save_number: true } },
    })

    if (!preview.ok) throw new Error(preview.code)
    expect(preview.data.plan.blocking).toEqual([])
    expect(preview.data.refusal).toMatchObject({
      ok: false,
      code: 'PAY_INPUT_ROWS_REFUSED',
      details: { rows: [{ index: 0, field: 'pay_type_code', reason: 'pay_type_not_allowed' }] },
    })
    expect(commit).toEqual(preview.data.refusal)
    expect(await stored()).toEqual(nothing)
  })

  it("a bonus on a new pay type, dated in a run's window in review, is refused before the pay type is made", async () => {
    const employeeId = await insertEmployee('monthly')
    const runId = await insertRun('review')
    const { preview, commit } = await readIn('Anstnr;Datum;Kod;Antal;Belopp\n117;2026-11-14;410;;1500\n', {
      codes: { '410': { create: { code: 'BON', name: 'Bonus', item_type: 'bonus' } } },
      employees: { '117': { employee_id: employeeId, save_number: true } },
    })

    if (!preview.ok) throw new Error(preview.code)
    expect(preview.data.refusal).toMatchObject({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: runId, locked_dates: ['2026-11-14'], employee_id: employeeId },
    })
    expect(commit).toEqual(preview.data.refusal)
    expect(await stored()).toEqual(nothing)
  })

  it('two codes that would make one new pay type code are refused before either is made', async () => {
    const employeeId = await insertEmployee('monthly')
    const { preview, commit } = await readIn('Anstnr;Datum;Kod;Antal;Belopp\n117;2026-11-14;410;;1500\n117;2026-11-14;411;;500\n', {
      codes: {
        '410': { create: { code: 'BON', name: 'Bonus', item_type: 'bonus' } },
        '411': { create: { code: 'bon', name: 'Bonus extra', item_type: 'bonus' } },
      },
      employees: { '117': { employee_id: employeeId, save_number: true } },
    })

    if (!preview.ok) throw new Error(preview.code)
    expect(preview.data.refusal).toMatchObject({ ok: false, code: 'PAY_TYPE_CODE_TAKEN', details: { code: 'bon' } })
    expect(commit).toEqual(preview.data.refusal)
    expect(await stored()).toEqual(nothing)
  })

  it('reads a file in through a new pay type when nothing refuses it', async () => {
    const employeeId = await insertEmployee('monthly')
    const { preview, commit } = await readIn('Anstnr;Datum;Kod;Antal;Belopp\n117;2026-11-14;410;;1500\n', {
      codes: { '410': { create: { code: 'BON', name: 'Bonus', item_type: 'bonus' } } },
      employees: { '117': { employee_id: employeeId, save_number: true } },
    })

    if (!preview.ok) throw new Error(preview.code)
    expect(preview.data.refusal).toBeNull()
    expect(preview.data.amounts).toEqual({ [employeeId]: 1500 })
    expect(commit).toMatchObject({ ok: true, data: { pay_inputs: 1, pay_types_created: 1 } })
    expect(await stored()).toEqual({ pay_types: 1, code_maps: 1, employee_numbers: 1, pay_inputs: 1 })
  })
})
