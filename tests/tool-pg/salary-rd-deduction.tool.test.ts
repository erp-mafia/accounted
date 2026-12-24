/**
 * One month's FoU-avdrag from the tick on the employee to the tax account,
 * over a real PostgREST and Postgres: asked, answered, moved to another month
 * and back, calculated, approved, booked, declared, reported and corrected.
 *
 * What a mock cannot vouch for: that every step reads the columns the one
 * before it wrote (the answer and the month it was given for), and that the
 * verifikat, the declaration, the avgifter report and the lönejournal state
 * one amount.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { generateSalaryJournal } from '@/lib/reports/salary-journal'
import { generateAgiDeclaration } from '@/lib/salary/agi/generate-declaration'
import { generateAvgifterBasis } from '@/lib/salary/avgifter-basis'
import { advanceAndBookSalaryRun } from '@/lib/salary/book-run'
import { correctSalaryRun } from '@/lib/salary/correct-run'
import { createSalaryRunWithEmployees } from '@/lib/salary/create-run'
import { setRdMonthAnswers, type RdMonthAnswersData } from '@/lib/salary/rd-month'
import type { RdMonthAnswer } from '@/lib/salary/rd-month-answers'
import { runSalaryCalculation } from '@/lib/salary/run-calculation'
import { updateDraftSalaryRun } from '@/lib/salary/update-run'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const log = createLogger('tool-pg')

/** The value of a step that has to succeed, or the refusal it gave. */
function done<T>(result: { ok: true; data: T } | { ok: false; code: string; details?: unknown }): T {
  if (!result.ok) throw new Error(`refused: ${result.code} ${JSON.stringify(result.details ?? null)}`)
  return result.data
}

const field = (xml: string, code: string) =>
  [...xml.matchAll(new RegExp(`faltkod="${code}">([^<]*)<`, 'g'))].map((match) => Number(match[1]))

describe('the FoU-avdrag of a month, over a real PostgREST', () => {
  const client = createToolPgClient()
  let companyId: string
  let ownerId: string
  let annaId: string
  let boId: string

  async function insertEmployee(firstName: string, personnummer: string, monthlySalary: number, rdDeduction: boolean): Promise<string> {
    const id = randomUUID()
    // Sidoinkomst: 30 % tax, so no tax table is fetched from Skatteverket.
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, email,
          employment_type, employment_start, employment_degree, salary_type, monthly_salary, is_sidoinkomst, rd_deduction)
       VALUES ($1, $2, $3, $4, 'Anställd', $5, right($5, 4), $6, 'employee', '2025-01-01', 100, 'monthly', $7, true, $8)`,
      [id, companyId, ownerId, firstName, personnummer, `${firstName}-${randomUUID()}@test.invalid`, monthlySalary, rdDeduction],
    )
    return id
  }

  const calculate = (salaryRunId: string) =>
    runSalaryCalculation({ supabase: client, companyId, salaryRunId, log, requestId: 'tool-pg' })
  const answer = async (salaryRunId: string, answers: Record<string, RdMonthAnswer | null>): Promise<RdMonthAnswersData> =>
    done(
      await setRdMonthAnswers(client, {
        companyId,
        userId: ownerId,
        salaryRunId,
        answers: Object.entries(answers).map(([employee_id, value]) => ({ employee_id, answer: value })),
      }),
    )
  const payOn = async (salaryRunId: string, paymentDate: string) =>
    done(await updateDraftSalaryRun(client, { companyId, salaryRunId, patch: { payment_date: paymentDate } }))
  const deductedFor = async (salaryRunId: string): Promise<string[]> => {
    const { rows } = await getPool().query<{ params: { salary_rd_deduction?: { employee_ids?: string[] } } | null }>(
      `SELECT calculation_params AS params FROM public.salary_runs WHERE id = $1`,
      [salaryRunId],
    )
    return rows[0]?.params?.salary_rd_deduction?.employee_ids ?? []
  }
  const booked = async (salaryRunId: string): Promise<Record<string, number>> => {
    const { rows } = await getPool().query<{ account_number: string; net: string }>(
      `SELECT l.account_number, sum(l.debit_amount - l.credit_amount) AS net
         FROM public.salary_runs r
         JOIN public.journal_entries e ON e.id IN (r.salary_entry_id, r.avgifter_entry_id)
         JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE r.id = $1 GROUP BY 1`,
      [salaryRunId],
    )
    return Object.fromEntries(rows.map((row) => [row.account_number, Number(row.net)]))
  }

  beforeAll(async () => {
    ;({ companyId, userId: ownerId } = await seedCompany())
    await getPool().query(`UPDATE public.companies SET entity_type = 'aktiebolag', org_number = '5560000001' WHERE id = $1`, [companyId])
    await getPool().query(
      `INSERT INTO public.company_settings
         (user_id, company_id, company_name, org_number, entity_type, accounting_method, tax_contact_name, tax_contact_phone, tax_contact_email)
       VALUES ($1, $2, 'Forskarna AB', '5560000001', 'aktiebolag', 'accrual', 'Anna Anställd', '0701234567', 'anna@test.invalid')`,
      [ownerId, companyId],
    )
    annaId = await insertEmployee('Anna', '199001012385', 50000, true)
    boId = await insertEmployee('Bo', '198406012388', 40000, true)
    await insertEmployee('Cecilia', '198501012383', 30000, false)
  })

  /** The boxes of the month's declaration, as the XML states them. */
  const declared = async (salaryRunId: string) => {
    const result = await generateAgiDeclaration({
      supabase: client,
      companyId,
      userId: ownerId,
      userEmail: null,
      salaryRunId,
      log,
      requestId: 'tool-pg',
    })
    if (!result.ok) throw new Error(`refused: ${result.code}`)
    return { 470: field(result.xml, '470'), 475: field(result.xml, '475'), 487: field(result.xml, '487'), 497: field(result.xml, '497') }
  }
  const book = async (salaryRunId: string) =>
    done(await advanceAndBookSalaryRun(client, { companyId, userId: ownerId, salaryRunId, log, confirmPaymentDateAhead: true }))

  /** The year's avgifter in the lönejournal, and what the avdrag leave of them: the balance on 7510. */
  const inJournal = async () => {
    const { totals, avgifterDeductions } = await generateSalaryJournal(client, companyId, 2026)
    const { employerCostAfterDeductions, ...avgifter } = avgifterDeductions!
    expect(employerCostAfterDeductions).toBe(totals.totalEmployerCost - avgifter.rdDeduction)
    return [totals.avgifterAmount, avgifter]
  }

  let runId: string

  it('is made for the one answered for, and names the one nobody answered for', async () => {
    const created = await createSalaryRunWithEmployees(client, companyId, ownerId, {
      periodYear: 2026,
      periodMonth: 11,
      paymentDate: '2026-11-25',
    })
    runId = created.run.id as string

    expect(await answer(runId, { [annaId]: 'hours_met' })).toMatchObject({
      month: '2026-11',
      answers: [{ employee_id: annaId, previous: null, answer: 'hours_met' }],
    })

    const calculated = await calculate(runId)
    if (!calculated.ok) throw new Error(`refused: ${calculated.code}`)
    expect(calculated.warnings).toEqual([expect.stringContaining('FoU-avdrag görs inte för Bo Anställd')])
    expect(await deductedFor(runId)).toEqual([annaId])
  })

  it('does not follow the run to another payout month, and stands again when it moves back', async () => {
    await payOn(runId, '2026-12-22')
    expect(await calculate(runId)).toMatchObject({ ok: true })
    expect(await deductedFor(runId)).toEqual([])

    await payOn(runId, '2026-11-25')
    expect(await calculate(runId)).toMatchObject({ ok: true })
    expect(await deductedFor(runId)).toEqual([annaId])
  })

  it('is one amount in the verifikat, the declaration, the avgifter report and the lönejournal', async () => {
    // 31,42 % of 120 000 is 37 704; 20 % of Anna's 50 000 comes off.
    await book(runId)
    expect(await booked(runId)).toEqual({ 1930: -84000, 2710: -36000, 2731: -27704, 7210: 120000, 7510: 27704 })
    expect(await declared(runId)).toEqual({ 470: [50000], 475: [10000], 487: [27704], 497: [36000] })
    expect((await generateAvgifterBasis(client, companyId, 2026)).totals).toMatchObject({ totalAmount: 27704, rdDeduction: 10000 })
    expect(await inJournal()).toEqual([37704, { rdDeduction: 10000, regionalSupportDeduction: 0, avgifterAfterDeductions: 27704 }])
  })

  it('is corrected by a correction run that keeps the answers and takes the one forgotten', async () => {
    const corrected = await correctSalaryRun(client, { companyId, userId: ownerId, runId })
    if (!corrected.ok) throw new Error(`refused: ${corrected.code}`)
    const correctionId = corrected.correctionRun.id as string

    expect(await answer(correctionId, { [annaId]: 'hours_met', [boId]: 'hours_met' })).toMatchObject({
      month: '2026-11',
      answers: [
        { employee_id: annaId, previous: 'hours_met', answer: 'hours_met' },
        { employee_id: boId, previous: null, answer: 'hours_met' },
      ],
    })
    expect(await calculate(correctionId)).toMatchObject({ ok: true, warnings: [] })
    await book(correctionId)

    // 20 % of Bo's 40 000 more; tax and net pay stay as they were.
    expect(await booked(correctionId)).toEqual({ 1930: -84000, 2710: -36000, 2731: -19704, 7210: 120000, 7510: 19704 })
    expect(await declared(correctionId)).toEqual({ 470: [90000], 475: [18000], 487: [19704], 497: [36000] })
    expect((await generateAvgifterBasis(client, companyId, 2026)).totals).toMatchObject({ totalAmount: 19704, rdDeduction: 18000 })
    // The corrected run is out of the journal, avgifter and avdrag both.
    expect(await inJournal()).toEqual([37704, { rdDeduction: 18000, regionalSupportDeduction: 0, avgifterAfterDeductions: 19704 }])
  })
})
