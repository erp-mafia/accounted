/**
 * A month approved before somebody's F-skatt changes on the employee card,
 * over a real PostgREST and Postgres: calculated, approved and paid out in
 * November, the cards switched afterwards, one each way, then booked, declared
 * and reported.
 *
 * What a mock cannot vouch for: that each step reads the payslip's own
 * columns from the row the calculation wrote, and that the verifikat, the
 * declaration and the avgifter report state one amount afterwards.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { generateAgiDeclaration } from '@/lib/salary/agi/generate-declaration'
import { approveReviewedSalaryRun } from '@/lib/salary/approve-run'
import { generateAvgifterBasis } from '@/lib/salary/avgifter-basis'
import { advanceAndBookSalaryRun } from '@/lib/salary/book-run'
import { createSalaryRunWithEmployees } from '@/lib/salary/create-run'
import { updateEmployee } from '@/lib/salary/employee-commands'
import { runSalaryCalculation } from '@/lib/salary/run-calculation'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const log = createLogger('tool-pg')

/** A step that has to succeed, or the refusal it gave. */
function done(result: { ok: boolean }): void {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)
}

const field = (xml: string, code: string) =>
  [...xml.matchAll(new RegExp(`faltkod="${code}">([^<]*)<`, 'g'))].map((match) => Number(match[1]))

describe('an approved month and an employee card changed after it, over a real PostgREST', () => {
  const client = createToolPgClient()
  let companyId: string
  let userId: string
  let annaId: string
  let boId: string
  let runId: string

  async function insertEmployee(firstName: string, personnummer: string, monthlySalary: number, fSkatt: string): Promise<string> {
    const id = randomUUID()
    // Sidoinkomst: 30 % tax, so no tax table is fetched from Skatteverket.
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary, is_sidoinkomst, f_skatt_status,
          clearing_number, bank_account_number)
       VALUES ($1, $2, $3, $4, 'Anställd', $5, right($5, 4), 'employee', '2025-01-01', 100, 'monthly', $6, true, $7, '6000', '000000000')`,
      [id, companyId, userId, firstName, personnummer, monthlySalary, fSkatt],
    )
    return id
  }

  beforeAll(async () => {
    ;({ companyId, userId } = await seedCompany())
    await getPool().query(`UPDATE public.companies SET entity_type = 'aktiebolag', org_number = '5560000001' WHERE id = $1`, [companyId])
    await getPool().query(
      `INSERT INTO public.company_settings
         (user_id, company_id, company_name, org_number, entity_type, accounting_method, tax_contact_name, tax_contact_phone, tax_contact_email)
       VALUES ($1, $2, 'Bolaget AB', '5560000001', 'aktiebolag', 'accrual', 'Anna Anställd', '0701234567', 'anna@test.invalid')`,
      [userId, companyId],
    )
    annaId = await insertEmployee('Anna', '199001012385', 50000, 'a_skatt')
    boId = await insertEmployee('Bo', '198406012388', 20000, 'f_skatt')

    const created = await createSalaryRunWithEmployees(client, companyId, userId, {
      periodYear: 2026,
      periodMonth: 11,
      paymentDate: '2026-11-25',
    })
    runId = created.run.id as string
    done(await runSalaryCalculation({ supabase: client, companyId, salaryRunId: runId, log, requestId: 'tool-pg' }))
    await getPool().query(`UPDATE public.salary_runs SET status = 'review' WHERE id = $1`, [runId])
    done(await approveReviewedSalaryRun(client, { companyId, userId, salaryRunId: runId, log }, { columns: 'id, status' }))
    for (const [employeeId, f_skatt_status] of [[annaId, 'f_skatt'], [boId, 'a_skatt']] as const) {
      done(await updateEmployee(client, { companyId, employeeId, patch: { f_skatt_status } }))
    }
  }, 60_000)

  it('books, declares and reports the month as it was calculated', async () => {
    done(await advanceAndBookSalaryRun(client, { companyId, userId, salaryRunId: runId, log }))
    const { rows } = await getPool().query<{ account_number: string; net: string }>(
      `SELECT l.account_number, sum(l.debit_amount - l.credit_amount) AS net
         FROM public.salary_runs r
         JOIN public.journal_entry_lines l ON l.journal_entry_id = r.avgifter_entry_id
        WHERE r.id = $1 GROUP BY 1`,
      [runId],
    )
    // 31,42 % of Anna's 50 000 is 15 710; Bo's 20 000 carries none.
    expect(Object.fromEntries(rows.map((row) => [row.account_number, Number(row.net)]))).toEqual({ 2731: -15710, 7510: 15710 })

    const agi = await generateAgiDeclaration({
      supabase: client, companyId, userId, userEmail: null, salaryRunId: runId, log, requestId: 'tool-pg',
    })
    if (!agi.ok) throw new Error(`refused: ${agi.code}`)
    expect({ 11: field(agi.xml, '011'), 125: field(agi.xml, '125'), 487: field(agi.xml, '487') }).toEqual({ 11: [50000], 125: [20000], 487: [15710] })

    expect((await generateAvgifterBasis(client, companyId, 2026)).totals).toMatchObject({ totalBasis: 50000, totalAmount: 15710 })
  }, 60_000)
})
