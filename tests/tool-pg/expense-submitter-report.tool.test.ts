/**
 * An association's member who is not employed, from the invite to the booked
 * expense, over a real PostgREST and Postgres: the company puts them on its
 * list (lib/expenses/expense-submitters.ts), they accept with the invited
 * email, their report is listed for the approver by name, and approving it
 * registers one claim owed to them by name on the association's own
 * settlement account, with its verifikat and receipt. Taken off the list,
 * their login reaches nothing more and what they reported stays.
 *
 * What a mock cannot vouch for here is PostgREST's: the filters on the two
 * person columns, the unique keys answered by name, and the claimant's name
 * reaching the trigger that compares it
 * (expense_claims_employee_report_claim_held, migration 20261217172300).
 *
 * The harness's service-role client stands in for the member's session, as
 * in employee-expense-report-approval.tool.test.ts; RLS is in the pg-real
 * suite (tests/pg/expense-submitters.pg.test.ts).
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { decideEmployeeExpenseReport, listPendingEmployeeExpenseReports } from '@/lib/expenses/employee-expense-reports'
import {
  addExpenseSubmitter,
  inviteExpenseSubmitter,
  listExpenseSubmitters,
  removeExpenseSubmitter,
} from '@/lib/expenses/expense-submitters'
import { createLogger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'
import { whenInitialized } from '@/lib/initialized'
import {
  acceptEmployeeLogin,
  inviteEmployeeLogin,
  listEmploymentsForUser,
  resolveEmploymentForUser,
  resolveExpenseReporterForUser,
} from '@/lib/salary/employee-logins'
import { insertAuthUser, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { serviceRpcOnPg } from './service-rpc'

/** The two server-only functions the approval calls, each run on the pg harness's service role. */
function decisionService(): SupabaseClient {
  const decide = serviceRpcOnPg('decide_employee_expense_report')
  const state = serviceRpcOnPg('employee_expense_report_claim_state')
  return {
    rpc: (name: string, args: Record<string, unknown>) =>
      (name === 'employee_expense_report_claim_state' ? state : decide).rpc(name, args),
  } as unknown as SupabaseClient
}

describe('a member who is not employed reports an expense, over a real PostgREST', () => {
  const client = createToolPgClient()
  let companyId: string
  let ownerId: string

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    ownerId = seed.userId
    const pool = getPool()
    await pool.query(`UPDATE public.companies SET entity_type = 'ideell_forening', name = 'Byalaget' WHERE id = $1`, [companyId])
    await pool.query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method, entity_type)
       VALUES ($1, $2, 'Byalaget', 'accrual', 'ideell_forening')`,
      [ownerId, companyId],
    )
    await pool.query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, '4000', 'Inköp till verksamheten', 4, 'expense', 'debit'),
              ($1, $2, '2890', 'Övriga kortfristiga skulder', 2, 'liability', 'credit')`,
      [ownerId, companyId],
    )
    await whenInitialized()
  }, 180_000)

  const add = (name: string, email: string) => addExpenseSubmitter(client, { companyId, name, email, invitedBy: ownerId })

  it('is invited, reports, and is owed the approved expense by name, with no employee made', async () => {
    const email = `mia-${randomUUID()}@test.invalid`
    const invited = await add('Mia Medlem', email)
    if (!invited.ok) throw new Error(invited.code)
    expect(await add('Mia Igen', email)).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_EMAIL_TAKEN' })
    expect(await add('mia medlem', `annan-${email}`)).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_NAME_TAKEN' })

    const user = await insertAuthUser()
    const accepted = await acceptEmployeeLogin(client, { token: invited.data.token, userId: user, userEmail: email })
    expect(accepted).toMatchObject({ ok: true, data: { companyId, proof: 'email' } })

    const list = await listExpenseSubmitters(client, companyId)
    if (!list.ok) throw new Error(list.code)
    expect(list.data).toEqual([{ id: expect.any(String), name: 'Mia Medlem', email, state: 'active' }])
    const submitterId = list.data[0].id
    const loginId = invited.data.loginId

    // Their page: this association, and its expense doors only.
    expect(await listEmploymentsForUser(client, user)).toMatchObject({
      ok: true,
      data: [{ id: loginId, company_name: 'Byalaget', kind: 'member', employee_name: 'Mia Medlem' }],
    })
    expect(await resolveExpenseReporterForUser(client, user, loginId)).toEqual({
      ok: true,
      data: { id: loginId, companyId, submitterId },
    })
    expect(await resolveEmploymentForUser(client, user, loginId)).toEqual({ ok: true, data: null })

    const reportId = randomUUID()
    const documentId = randomUUID()
    await getPool().query(
      `INSERT INTO public.document_attachments
         (id, user_id, uploaded_by, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash,
          upload_source, doc_type)
       VALUES ($1, $2, $2, $3, 'kvitto.pdf', 'application/pdf', 1024, $4, $5, 'file_upload', 'receipt')`,
      [documentId, user, companyId, `documents/${companyId}/${user}/${documentId}_kvitto.pdf`, randomUUID().replace(/-/g, '').repeat(2)],
    )
    await getPool().query(
      `INSERT INTO public.employee_expense_reports
         (id, company_id, submitter_id, login_id, requested_by, expense_date, amount_sek, description, document_id)
       VALUES ($1, $2, $3, $4, $5, '2026-06-10', 349.50, 'Färg till föreningshuset', $6)`,
      [reportId, companyId, submitterId, loginId, user, documentId],
    )
    expect(await listPendingEmployeeExpenseReports(client, { companyId, userId: ownerId })).toMatchObject({
      ok: true,
      data: [{ id: reportId, employee_id: null, employee_name: 'Mia Medlem', own: false }],
    })

    const decided = await decideEmployeeExpenseReport(
      { supabase: client, companyId, userId: ownerId, log: createLogger('tool-pg') } as OperationContext,
      decisionService(),
      {
        reportId,
        decision: {
          decision: 'approve',
          description: 'Färg till föreningshuset',
          expense_date: '2026-06-10',
          amount: 349.5,
          vat_amount: 0,
          expense_account: '4000',
        },
      },
    )
    expect(decided).toMatchObject({ ok: true, data: { id: reportId, status: 'approved' } })

    const { rows: claims } = await getPool().query(
      `SELECT c.employee_id, c.claimant_name, c.amount_sek::float8 AS amount_sek, c.liability_account, c.status,
              c.document_id, je.status AS entry_status,
              (SELECT json_agg(json_build_array(l.account_number, l.debit_amount::float8, l.credit_amount::float8)
                               ORDER BY l.account_number)
                 FROM public.journal_entry_lines l WHERE l.journal_entry_id = je.id) AS lines
         FROM public.expense_claims c JOIN public.journal_entries je ON je.id = c.journal_entry_id
        WHERE c.company_id = $1`,
      [companyId],
    )
    expect(claims).toEqual([
      {
        employee_id: null,
        claimant_name: 'Mia Medlem',
        amount_sek: 349.5,
        liability_account: '2890',
        status: 'registered',
        document_id: documentId,
        entry_status: 'posted',
        lines: [
          ['2890', 0, 349.5],
          ['4000', 349.5, 0],
        ],
      },
    ])
    const { rows: employees } = await getPool().query(`SELECT id FROM public.employees WHERE company_id = $1`, [companyId])
    expect(employees).toEqual([])

    // Off the list: the login is over, the same person can be put back, and the claim stays.
    expect(await removeExpenseSubmitter(client, { companyId, submitterId, removedBy: ownerId })).toMatchObject({ ok: true })
    expect(await listEmploymentsForUser(client, user)).toEqual({ ok: true, data: [] })
    expect(await resolveExpenseReporterForUser(client, user, loginId)).toEqual({ ok: true, data: null })
    expect(await listExpenseSubmitters(client, companyId)).toEqual({ ok: true, data: [] })
    expect(await inviteExpenseSubmitter(client, { companyId, submitterId, invitedBy: ownerId })).toEqual({
      ok: false,
      code: 'EXPENSE_SUBMITTER_NOT_FOUND',
    })
    // The invite waits out the cooldown since the last mail; the person is on the list meanwhile.
    expect(await add('Mia Medlem', email)).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' })
    expect(await listExpenseSubmitters(client, companyId)).toEqual({
      ok: true,
      data: [{ id: submitterId, name: 'Mia Medlem', email, state: 'none' }],
    })
  })

  it('an address is invited as an employee or as a member, never as both', async () => {
    const employ = async (email: string) => {
      const employeeId = randomUUID()
      await getPool().query(
        `INSERT INTO public.employees
           (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
            salary_type, hourly_rate, email)
         VALUES ($1, $2, $3, 'Anna', 'Anställd', $4, '0000', '2026-01-01', 'hourly', 180, $5)`,
        [employeeId, companyId, ownerId, `enc-payload-${employeeId}`, email],
      )
      return inviteEmployeeLogin(client, { companyId, employeeId, invitedBy: ownerId })
    }
    const employed = `anna-${randomUUID()}@test.invalid`
    expect(await employ(employed)).toMatchObject({ ok: true, data: { email: employed } })
    expect(await add('Anna Anställd', employed)).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_IS_EMPLOYEE' })

    const member = `bo-${randomUUID()}@test.invalid`
    expect(await add('Bo Medlem', member)).toMatchObject({ ok: true })
    expect(await employ(member)).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_IS_SUBMITTER' })
  })
})
