/**
 * Two jobs done over the v1 API alone, against a real PostgREST and Postgres.
 *
 * Paying salaries: POST /salary-runs/{id}/payment-orders makes the drafts
 * with the amounts of the run and the accounts of the employee cards, and
 * they are approved over the API. For a run that may be paid already the same
 * call is refused and writes nothing; staged with ?stage=true it waits for a
 * person, whom no key can stand in for.
 *
 * The vacation liability at year-end: the lines GET
 * /fiscal-periods/{id}/accruals-proposal answers are booked as they are with
 * POST /journal-entries and its /commit, and nothing is then left to propose.
 *
 * The mocked route tests vouch for each door; this one for the reads, the
 * database function and the answers of one door being accepted by the next.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ userId: '', companyId: '', scopes: [] as string[] }))

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})
// A key a person created, on the service role: the owner of the seeded company.
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => createToolPgClient(),
    validateApiKey: async () => ({
      userId: session.userId,
      companyId: session.companyId,
      apiKeyId: null,
      apiKeyName: 'Payroll integration',
      scopes: session.scopes,
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      serviceAccount: null,
    }),
  }
})

import { GET as accrualsProposal } from '@/app/api/v1/companies/[companyId]/fiscal-periods/[id]/accruals-proposal/route'
import { POST as commitEntry } from '@/app/api/v1/companies/[companyId]/journal-entries/[id]/commit/route'
import { POST as draftEntry } from '@/app/api/v1/companies/[companyId]/journal-entries/route'
import { POST as approveOrders } from '@/app/api/v1/companies/[companyId]/payment-orders/approve/route'
import { POST as approveOperation } from '@/app/api/v1/companies/[companyId]/pending-operations/[id]/approve/route'
import { POST as prepareSalaries } from '@/app/api/v1/companies/[companyId]/salary-runs/[id]/payment-orders/route'
import { whenInitialized } from '@/lib/initialized'
import {
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const PAYER_IBAN = 'SE4550000000058398257466'
const previousPilot = process.env.OPENPAYMENTS_COMPANY_IDS

beforeAll(async () => {
  await whenInitialized()
  process.env.OPENPAYMENTS_COMPANY_IDS = '*'
  resetPaymentInitiationProviders()
  // Only that bank payments are on: any call to the bank fails the test.
  registerPaymentInitiationProvider({ id: 'open_payments', isAvailableFor: () => true } as unknown as PaymentInitiationProvider)
}, 180_000)

afterAll(() => {
  resetPaymentInitiationProviders()
  if (previousPilot === undefined) delete process.env.OPENPAYMENTS_COMPANY_IDS
  else process.env.OPENPAYMENTS_COMPANY_IDS = previousPilot
})

type Door = (request: Request, params: { params: Promise<never> }) => Promise<Response>

async function call(door: unknown, method: 'GET' | 'POST', path: string, params: Record<string, string> = {}, body?: unknown) {
  const response = await (door as Door)(
    new Request(`http://localhost/api/v1/companies/${session.companyId}/${path}`, {
      method,
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ companyId: session.companyId, ...params } as never) },
  )
  const answer = await response.json()
  return { status: response.status, data: answer.data, error: answer.error }
}

async function company(scopes: string[]) {
  const seeded = await seedCompany()
  Object.assign(session, { userId: seeded.userId, companyId: seeded.companyId, scopes })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type) VALUES ($1, $2, 'Lön AB', 'aktiebolag')`,
    [seeded.userId, seeded.companyId],
  )
  return seeded
}

async function employee(firstName: string, account: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        clearing_number, bank_account_number, monthly_salary, vacation_rule, vacation_days_per_year)
     VALUES ($1, $2, $3, $4, 'Andersson', $5, '0000', '2024-01-01', '6000', $6, 40000, 'sammaloneregeln', 25)`,
    [id, session.companyId, session.userId, firstName, `enc-${id}`, account],
  )
  return id
}

describe('salaries paid from the bank over REST', () => {
  let cashAccountId: string
  let staff: string[]

  beforeAll(async () => {
    await company(['payroll:write', 'suppliers:write', 'pending_operations:approve'])
    cashAccountId = await insertCashAccount({ companyId: session.companyId, ledgerAccount: '1930', iban: PAYER_IBAN, source: 'enable_banking' })
    staff = [await employee('Anna', '123456789'), await employee('Bo', '987654321')]
  })

  async function run(status: 'draft' | 'approved' | 'booked', month: number): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status) VALUES ($1, $2, $3, 2026, $4, current_date + 20, $5)`,
      [id, session.companyId, session.userId, month, status],
    )
    for (const [i, employeeId] of staff.entries()) {
      await getPool().query(
        `INSERT INTO public.salary_run_employees (salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree, gross_salary, net_salary, tax_withheld)
         VALUES ($1, $2, $3, 'monthly', 40000, 100, 40000, $4, 9000)`,
        [id, employeeId, session.companyId, [31000.5, 30500.25][i]],
      )
    }
    return id
  }
  const prepare = (runId: string, query = '') =>
    call(prepareSalaries, 'POST', `salary-runs/${runId}/payment-orders${query}`, { id: runId }, { cash_account_id: cashAccountId })
  async function orders(runId: string) {
    const { rows } = await getPool().query<{ status: string; amount: number; payee_account: string }>(
      `SELECT status, amount::float8 AS amount, payee_account FROM public.payment_orders WHERE salary_run_id = $1 ORDER BY amount DESC`,
      [runId],
    )
    return rows
  }

  it('previews without a trace, makes one draft per employee, and the drafts are approved over the API', async () => {
    const runId = await run('approved', 1)
    const preview = await prepare(runId, '?dry_run=true')
    expect(preview).toMatchObject({ status: 200, data: { dry_run: true, preview: { total: 61500.75, confirmation_required: null } } })
    expect(await orders(runId)).toEqual([])

    const created = await prepare(runId)
    expect(created).toMatchObject({ status: 201, data: { salary_run_id: runId, total: 61500.75 } })
    expect(await orders(runId)).toEqual([
      { status: 'draft', amount: 31000.5, payee_account: '123456789' },
      { status: 'draft', amount: 30500.25, payee_account: '987654321' },
    ])
    // The first salary to an account nobody has paid before: a key a person created approves it.
    const ids = created.data.payment_orders.map((order: { payment_order_id: string }) => order.payment_order_id)
    expect(created.data.payment_orders.map((order: { payee: { check: string } }) => order.payee.check)).toEqual(['unchecked', 'unchecked'])
    const approved = await call(approveOrders, 'POST', 'payment-orders/approve', {}, { payment_order_ids: ids })
    expect(approved.status).toBe(200)
    expect(approved.data.approved_payment_order_ids.sort()).toEqual([...ids].sort())
    // Nobody is paid twice: every salary of the run now has a payment.
    expect(await prepare(runId)).toMatchObject({ error: { code: 'SALARY_RUN_BANK_PAYMENT_NOTHING_TO_PAY' } })
  })

  it('refuses a booked run until a person has confirmed it in Accounted', async () => {
    const runId = await run('booked', 2)
    expect(await prepare(runId)).toMatchObject({
      status: 409,
      error: { code: 'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED', recovery_hint: expect.stringContaining('?stage=true') },
    })
    const staged = await prepare(runId, '?stage=true')
    expect(staged).toMatchObject({ status: 202, data: { status: 'pending', operation_type: 'prepare_salary_payment_orders' } })
    const operationId = staged.data.pending_operation_id as string

    // The key that staged it cannot answer for the person, and does not use the proposal up.
    const byKey = await call(approveOperation, 'POST', `pending-operations/${operationId}/approve`, { id: operationId }, {})
    expect(byKey).toMatchObject({ error: { code: 'SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED' } })
    expect(await orders(runId)).toEqual([])

    const { data: operation } = await supabase.from('pending_operations').select('*').eq('id', operationId).single()
    expect(operation).toMatchObject({ status: 'pending' })
    const byPerson = await commitPendingOperation(supabase as never, session.userId, session.companyId, operation as PendingOperation, {
      commitMethod: 'user_accept',
      keepFixableRefusals: true,
      acknowledgedWarnings: ['SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED'],
    })
    expect(byPerson.status).toBe('committed')
    expect((await orders(runId)).map((order) => order.status)).toEqual(['draft', 'draft'])
  })

  it("answers neither a run that is not approved nor another company's", async () => {
    expect(await prepare(await run('draft', 3))).toMatchObject({ error: { code: 'SALARY_RUN_BANK_PAYMENT_NOT_READY' } })
    const runId = await run('approved', 4)
    const own = { ...session }
    const other = await seedCompany()
    Object.assign(session, { userId: other.userId, companyId: other.companyId })
    expect(await prepare(runId)).toMatchObject({ status: 404, error: { code: 'SALARY_RUN_NOT_FOUND' } })
    Object.assign(session, own)
    expect(await orders(runId)).toEqual([])
  })
})

describe('the vacation liability at year-end over REST', () => {
  it('books the proposed lines as they are, and nothing is left to propose', async () => {
    const { fiscalPeriodId } = await company(['reports:read', 'payroll:read', 'bookkeeping:write'])
    await employee('Anna', '123456789')
    const read = () => call(accrualsProposal, 'GET', `fiscal-periods/${fiscalPeriodId}/accruals-proposal`, { id: fiscalPeriodId })

    const before = await read()
    expect(before.status).toBe(200)
    expect(before.data.proposals).toHaveLength(1)
    const [proposal] = before.data.proposals
    expect(proposal).toMatchObject({ kind: 'vacation_liability_change', reverses_on: null, computation: { current_2920: 0 } })
    // Payroll data stays at payroll's own door, also for a key that reads it.
    expect(proposal.computation).not.toHaveProperty('employees')
    expect(JSON.stringify(before.data)).not.toContain('Andersson')
    const sum = (side: 'debit_amount' | 'credit_amount') => proposal.lines.reduce((total: number, line: Record<typeof side, number>) => total + line[side], 0)
    expect(sum('debit_amount')).toBe(proposal.amount)
    expect(sum('credit_amount')).toBe(proposal.amount)

    const draft = await call(draftEntry, 'POST', 'journal-entries', {}, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: before.data.fiscal_period.period_end,
      description: proposal.label,
      lines: proposal.lines,
    })
    expect(draft).toMatchObject({ status: 201, data: { status: 'draft' } })
    // Still proposed while it is a draft.
    expect((await read()).data.proposals).toEqual([proposal])
    const posted = await call(commitEntry, 'POST', `journal-entries/${draft.data.id}/commit`, { id: draft.data.id })
    expect(posted.error).toBeUndefined()
    expect((await read()).data).toMatchObject({ proposals: [], notices: [] })

    const other = await seedCompany()
    expect(await call(accrualsProposal, 'GET', `fiscal-periods/${other.fiscalPeriodId}/accruals-proposal`, { id: other.fiscalPeriodId })).toMatchObject({
      status: 404,
      error: { code: 'PERIOD_NOT_FOUND' },
    })
  })
})
