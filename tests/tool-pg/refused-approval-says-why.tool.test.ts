/**
 * Why an approval failed, over a real PostgREST and Postgres: what the agent
 * that approved it is answered, what the row keeps, what it is answered when
 * it asks again, and the reason the history shows a person. The unit tests
 * vouch for the wording with a mocked executor; here the refusals are the
 * engine's and the database's own.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { looksLikeUserFacingSwedish } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { closedByRefusalReason } from '@/lib/pending-operations/approval-refusal'
import { insertCashAccount, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }

type Company = Awaited<ReturnType<typeof seedCompany>>

async function company(): Promise<Company> {
  const seeded = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type) VALUES ($1, $2, 'Lön AB', 'aktiebolag')`,
    [seeded.userId, seeded.companyId],
  )
  return seeded
}

async function call(c: Company, name: string, args: Record<string, unknown>) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`no MCP tool named ${name}`)
  return (await tool.execute(args, c.companyId, c.userId, supabase as never, actor)) as Record<string, unknown>
}

/** The agent approves the proposal twice: the answer, the one it is given again, and the row as it was left. */
async function approve(c: Company, operationId: string) {
  const args = { operation_id: operationId, confirmed: true }
  const answer = await call(c, 'gnubok_approve_pending_operation', args)
  const again = await call(c, 'gnubok_approve_pending_operation', args)
  const { data, error } = await supabase
    .from('pending_operations')
    .select('status, rejection_category, result_data')
    .eq('id', operationId)
    .single()
  if (error) throw error
  return { answer, again, row: data as Parameters<typeof closedByRefusalReason>[0] }
}

async function salaryRun(c: Company, run: { status: string; salaryEntryId?: string; id?: string }): Promise<string> {
  const id = run.id ?? randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status, salary_entry_id)
     VALUES ($1, $2, $3, 2026, 10, '2026-10-25', $4, $5)`,
    [id, c.companyId, c.userId, run.status, run.salaryEntryId ?? null],
  )
  return id
}

const setRunStatus = (runId: string, status: string) =>
  getPool().query(`UPDATE public.salary_runs SET status = $2 WHERE id = $1`, [runId, status])

/** A run taken back to draft with its bank payment cancelled: before it was sent, or at the bank. */
async function draftRunWithCancelledPayment(c: Company, cancelled: 'unsent' | 'at the bank'): Promise<string> {
  const debtor = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }
  const cashAccountId = await insertCashAccount({ companyId: c.companyId, ledgerAccount: '1930', iban: debtor.iban, source: 'enable_banking' })
  const runId = await salaryRun(c, { status: 'approved' })
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        clearing_number, bank_account_number)
     VALUES ($1, $2, $3, 'Anna', 'Andersson', $4, '0000', '2026-01-01', '6000', '123456789')`,
    [employeeId, c.companyId, c.userId, `enc-${employeeId}`],
  )
  await getPool().query(
    `INSERT INTO public.salary_run_employees (salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree,
        gross_salary, net_salary, tax_withheld)
     VALUES ($1, $2, $3, 'monthly', 35000, 100, 35000, 28291, 6709)`,
    [runId, employeeId, c.companyId],
  )
  const { rows } = await getPool().query(
    `SELECT public.create_salary_payment_orders($1, $2, $3, $4::jsonb, '2026-10-27'::date, 'Lön 2026-10', $5, false, $6) AS result`,
    [c.companyId, runId, cashAccountId, JSON.stringify(debtor), randomUUID(), c.userId],
  )
  expect(rows[0].result).toMatchObject({ ok: true })
  if (cancelled === 'at the bank') {
    for (const set of [
      `status = 'approved'`,
      `status = 'submitted', submitted_at = now(), provider = 'open_payments', provider_payment_id = 'pay-' || id::text`,
      `status = 'cancelled', cancelled_at = now()`,
    ]) {
      await getPool().query(`UPDATE public.payment_orders SET ${set} WHERE salary_run_id = $1`, [runId])
    }
  }
  await setRunStatus(runId, 'review')
  await setRunStatus(runId, 'draft')
  return runId
}

describe('an approval that fails says why', () => {
  it('a storno staged before its payroll run was booked, refused by the engine', async () => {
    const c = await company()
    const runId = randomUUID()
    const entryId = await insertPostedJournalEntry({
      ...c,
      voucherNumber: 1,
      entryDate: '2026-10-25',
      sourceType: 'salary_payment',
      sourceId: runId,
      lines: [
        { accountNumber: '7210', debitAmount: 30000, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 30000 },
      ],
    })
    await salaryRun(c, { id: runId, status: 'paid', salaryEntryId: entryId })
    const staged = await call(c, 'gnubok_reverse_journal_entry', { entry_id: entryId })
    await setRunStatus(runId, 'booked')

    const { answer, again, row } = await approve(c, staged.operation_id as string)

    const entry = getErrorEntry('SALARY_RUN_STORNO_BOOKED')!
    const said = {
      status: 'failed',
      operation_status: 'rejected',
      error: entry.message_sv,
      error_code: 'SALARY_RUN_STORNO_BOOKED',
      data: {
        salaryRunId: runId,
        message_en: 'The voucher belongs to a booked payroll run. Correct the payroll run instead.',
        remediation: entry.remediation,
      },
    }
    expect(answer).toMatchObject(said)
    expect(again).toMatchObject({ ...said, status: 'rejected' })
    expect(closedByRefusalReason(row)).toBe(entry.message_sv)
    const { rows } = await getPool().query(`SELECT status FROM public.journal_entries WHERE company_id = $1`, [c.companyId])
    expect(rows).toEqual([{ status: 'posted' }])
  })

  it('a draft payroll run its bank payment keeps, refused by the database', async () => {
    const c = await company()
    const runId = await draftRunWithCancelledPayment(c, 'at the bank')
    const staged = await call(c, 'gnubok_delete_salary_run', { salary_run_id: runId })

    const { answer, again, row } = await approve(c, staged.operation_id as string)

    const entry = getErrorEntry('SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT')!
    const said = { operation_status: 'rejected', error: entry.message_sv, error_code: 'SALARY_RUN_DELETE_BLOCKED_BY_BANK_PAYMENT' }
    expect(answer).toMatchObject({ ...said, status: 'failed', data: { message_en: entry.message_en } })
    expect(again).toMatchObject({ ...said, status: 'rejected' })
    expect(closedByRefusalReason(row)).toBe(entry.message_sv)
    expect(JSON.stringify([answer, again, row])).not.toMatch(/fk_payment_orders|violates/)
  })

  it('nothing when the payments of the draft never reached the bank: they go with it', async () => {
    const c = await company()
    const runId = await draftRunWithCancelledPayment(c, 'unsent')
    const staged = await call(c, 'gnubok_delete_salary_run', { salary_run_id: runId })

    const { answer } = await approve(c, staged.operation_id as string)

    expect(answer).toMatchObject({ status: 'committed', data: { salary_run_id: runId, deleted: true } })
    const left = await getPool().query(
      `SELECT (SELECT count(*)::int FROM public.salary_runs WHERE id = $1) AS runs,
              (SELECT count(*)::int FROM public.payment_orders WHERE salary_run_id = $1) AS orders`,
      [runId],
    )
    expect(left.rows).toEqual([{ runs: 0, orders: 0 }])
  })

  it('an id the database cannot read, in none of the database\'s words', async () => {
    const c = await company()
    const cashAccountId = await insertCashAccount({ companyId: c.companyId, ledgerAccount: '1930' })
    // Staged before the tool asked for an id of the right form.
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.pending_operations (company_id, user_id, operation_type, title, params, risk_level)
       VALUES ($1, $2, 'reconciliation_unmatch', 'Ta bort koppling', $3::jsonb, 'low') RETURNING id`,
      [c.companyId, c.userId, JSON.stringify({ account_key: `bank:${cashAccountId}`, external_id: 'rad 1' })],
    )

    const { answer, again, row } = await approve(c, rows[0]!.id)

    expect(answer).toMatchObject({ status: 'failed', operation_status: 'rejected' })
    expect(answer).not.toHaveProperty('error_code')
    expect(JSON.stringify([answer, again, row])).not.toMatch(/invalid input|uuid/)
    expect(looksLikeUserFacingSwedish(String(answer.error))).toBe(true)
    expect(closedByRefusalReason(row)).toBe(answer.error)
  })
})
