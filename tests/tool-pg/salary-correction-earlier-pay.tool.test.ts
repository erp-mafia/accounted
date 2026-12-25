/**
 * What a correction pays when the bank payments of the earlier salary did not
 * pay all of it, over a real PostgREST and Postgres: the amounts the
 * application shows and writes to a payment file (lib/salary/payment/payable.ts)
 * are the ones the database prepares bank payments by
 * (salary_run_payable_amounts), before and after what a person says
 * (lib/salary/payment/earlier-pay.ts). The unit and pg-real tests vouch for
 * the rule on each side; this one for the reads both rest on, and for the
 * answer on its way through.
 */
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

import { createLogger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'
import { answerEarlierPay, correctedSalariesToSettle, readEarlierPay } from '@/lib/salary/payment/earlier-pay'
import { earlierPayUnknown, loadCorrectionPaidBefore, payableAmount } from '@/lib/salary/payment/payable'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const DEBTOR = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }

/** What became of a salary's bank payment, by the way there; null had none. */
const BECAME = [null, 'executed', 'accepted', 'rejected', 'cancelled'] as const
const WAY_TO_THE_BANK = [
  `status = 'approved'`,
  `status = 'submitted', provider = 'open_payments', provider_payment_id = 'pay-' || id::text`,
]

it('leaves the same amounts to pay in the application and in the database, before and after what a person says', async () => {
  const { companyId, userId } = await seedCompany()
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', iban: DEBTOR.iban, source: 'enable_banking' })
  const staff = BECAME.flatMap((original) => BECAME.map((first) => ({ id: randomUUID(), original, first })))
  for (const { id } of staff) {
    await getPool().query(
      `INSERT INTO public.employees (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start, clearing_number, bank_account_number)
       VALUES ($1, $2, $3, 'Anna', 'Andersson', $4, '0000', '2026-01-01', '6000', '123456789')`,
      [id, companyId, userId, `enc-${id}`],
    )
  }

  async function run(status: string, corrects: string | null, net: number): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status, is_correction, corrects_run_id)
       VALUES ($1, $2, $3, 2026, 10, '2026-10-25', $4, $5::uuid IS NOT NULL, $5)`,
      [id, companyId, userId, status, corrects],
    )
    await getPool().query(
      `INSERT INTO public.salary_run_employees (salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree, gross_salary, net_salary, tax_withheld)
       SELECT $1, employee_id, $2, 'monthly', 40000, 100, 40000, $3, 9000 FROM unnest($4::uuid[]) AS employee_id`,
      [id, companyId, net, staff.map((employee) => employee.id)],
    )
    return id
  }
  async function pay(runId: string, employeeId: string, amount: number, became: (typeof BECAME)[number]) {
    if (!became) return
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.payment_orders
         (id, company_id, user_id, purpose, salary_run_id, employee_id, amount, requested_execution_date, cash_account_id, debtor_snapshot,
          payee_type, payee_clearing, payee_account, payee_name, payee_source, reference_type, reference, idempotency_key)
       VALUES ($1::uuid, $2, $3, 'salary', $4, $5, $6, '2026-10-23', $7, $8::jsonb,
          'bank_account', '6000', '123456789', 'Anna Andersson', 'employee', 'message', 'Lön 2026-10', $1::text)`,
      [id, companyId, userId, runId, employeeId, amount, cashAccountId, JSON.stringify(DEBTOR)],
    )
    const ended = { executed: ', executed_at = now()', accepted: '', rejected: '', cancelled: ', cancelled_at = now(), cancelled_by = user_id' }[became]
    for (const set of [...WAY_TO_THE_BANK, `status = '${became}'${ended}`]) await getPool().query(`UPDATE public.payment_orders SET ${set} WHERE id = $1`, [id])
  }

  const original = await run('corrected', null, 30000)
  const first = await run('corrected', original, 31000)
  const second = await run('approved', first, 31500.5)
  for (const employee of staff) {
    await pay(original, employee.id, 30000, employee.original)
    await pay(first, employee.id, 1000, employee.first)
  }

  const leftToPay = async (): Promise<Array<[string, number | null]>> => {
    const { rows } = await getPool().query<{ employee_id: string; payable: number | null }>(
      `SELECT employee_id, payable::float8 AS payable FROM public.salary_run_payable_amounts($1, $2)`,
      [companyId, second],
    )
    const inDatabase = new Map(rows.map((row) => [row.employee_id, row.payable]))
    const chain = await loadCorrectionPaidBefore(supabase, companyId, { id: second, corrects_run_id: first })
    if (!chain.ok) throw chain.error
    const inApplication = staff.map(({ id }): [string, number | null] => {
      const row = { employee_id: id, net_salary: 31500.5, tax_withheld: 9000, tax_withheld_override: null }
      return [id, earlierPayUnknown([row], chain.paidBefore).length > 0 ? null : payableAmount(row, id, chain.paidBefore)]
    })
    expect(inApplication).toEqual(staff.map(({ id }) => [id, inDatabase.get(id)]))
    return inApplication
  }
  const ctx = { supabase, companyId, userId, log: createLogger('tool-pg') } as unknown as OperationContext

  // Asked of each but those whom the bank has paid both, or still may: 5 x 5 pairs but the 2 x 2.
  const unknown = (await leftToPay()).flatMap(([id, amount]) => (amount === null ? [id] : []))
  expect(unknown).toHaveLength(21)
  const { asked } = (await readEarlierPay(ctx, second))!
  expect(asked.map((employee) => employee.employee_id).sort()).toEqual([...unknown].sort())

  // Never less than the bank has paid, or still may.
  const said = asked.map(({ by_bank }, i) => Math.max([0, 1000, 30000, 31500.5, 40000][i % 5]!, by_bank))
  // The page they answer on tells of a payment file, and of nobody's answer.
  await getPool().query(`UPDATE public.salary_runs SET payment_file_generated_at = now() - interval '1 minute' WHERE id = $1`, [second])
  const { file_made_at: fileMadeAt } = (await readEarlierPay(ctx, second))!
  // Of each payment that ended, or of the employee where none did.
  const answersOn = (page: typeof asked) =>
    page.map(({ employee_id, ended, said: before }, i) => ({ payments: ended.length > 0 ? ended : [{ employee_id, answered_at: before?.at ?? null }], amount: said[i]! }))
  const answer = (page: typeof asked) => answerEarlierPay(ctx, { salaryRunId: second, fileMadeAt, answers: answersOn(page) })
  expect(await answer(asked)).toMatchObject({ ok: true })
  // On the page as it was before that, no answer is taken; as it is now, to the microsecond, one is.
  expect(await answer(asked)).toMatchObject({ ok: false, code: 'CONFLICT' })
  const answered = await answer((await readEarlierPay(ctx, second))!.asked)
  if (!answered.ok || answered.dryRun) throw new Error('the answers were not taken')

  const left = new Map(await leftToPay())
  const told = answered.data.asked.map(({ employee_id, ended, said: given, left: rest }) => ({ employee_id, ended: ended.length > 0, given: given!.amount, rest }))
  expect(told).toEqual(asked.map(({ employee_id, ended }, i) => ({ employee_id, ended: ended.length > 0, given: said[i], rest: left.get(employee_id) })))
  // Att göra names those of them whose payment ended.
  const { salaries } = await correctedSalariesToSettle(supabase, companyId, [original, first])
  expect(salaries.map(({ employee_id, amount }) => [employee_id, amount]).sort()).toEqual(told.flatMap(({ employee_id, ended, rest }) => (ended && rest! > 0 ? [[employee_id, rest]] : [])).sort())
})
