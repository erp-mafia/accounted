import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { EarlierPayAnswer } from '@/lib/payments/orders/status'
import { earlierPayUnknown, paidBeforeFromChain, payableAmount } from '@/lib/salary/payment/payable'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCashAccount, insertCompanyMember, seedCompany } from './fixtures'

// pg-real coverage for 20261027213117_salary_correction_pays_difference.sql
// and 20261224043700_correction_asks_about_pay_that_did_not_come.sql:
// salary_run_payable_amounts (an ordinary run pays its effective net; a
// correction run pays the difference against what the chain of runs it
// replaces already paid, the largest effective net on the chain; a new
// employee in full; an overpaid or removed employee a negative amount; a
// broken chain nothing), its agreement with lib/salary/payment/payable.ts,
// create_salary_payment_orders paying only a positive payable, and
// salary_run_paid_by_bank moving a correction to paid once every positive
// payable is executed. And for the pay of an earlier run that a bank payment
// speaks for: paid when it is executed or still on its way, asked about when
// it ended without paying, never counted as paid on a guess; what a payment
// file pays each employee (salary_payment_files.payouts); and the person's
// answer (answer_earlier_salary_pay).

const DEBTOR = {
  iban: 'SE3550000000054910000003',
  bic: 'ESSESESS',
  name: 'Företagskonto',
  currency: 'SEK',
  bank_name: 'SEB',
}

type Figures = { net: number; tax: number; taxOverride?: number | null }

interface Company {
  companyId: string
  userId: string
  cashAccountId: string
  annaId: string
  bertilId: string
  ceciliaId: string
  davidId: string
}

async function insertEmployee(companyId: string, userId: string, first: string, last: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        clearing_number, bank_account_number)
     VALUES ($1, $2, $3, $4, $5, $6, '0000', '2026-01-01', '6000', '123456789')`,
    [id, companyId, userId, first, last, `enc-${id}`],
  )
  return id
}

async function seed(): Promise<Company> {
  const ctx = await seedCompany()
  const cashAccountId = await insertCashAccount({
    companyId: ctx.companyId,
    ledgerAccount: '1930',
    iban: DEBTOR.iban,
    source: 'enable_banking',
  })
  return {
    ...ctx,
    cashAccountId,
    annaId: await insertEmployee(ctx.companyId, ctx.userId, 'Anna', 'Andersson'),
    bertilId: await insertEmployee(ctx.companyId, ctx.userId, 'Bertil', 'Berg'),
    ceciliaId: await insertEmployee(ctx.companyId, ctx.userId, 'Cecilia', 'Ceder'),
    davidId: await insertEmployee(ctx.companyId, ctx.userId, 'David', 'Dahl'),
  }
}

/** A run with its roster; `corrects` makes it a correction run of that run. */
async function insertRun(
  c: Company,
  status: string,
  roster: Record<string, Figures>,
  corrects: string | null = null,
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs
       (id, company_id, user_id, period_year, period_month, payment_date, status, is_correction, corrects_run_id)
     VALUES ($1, $2, $3, 2026, 10, '2026-10-25', $4, $5, $6)`,
    [id, c.companyId, c.userId, status, corrects !== null, corrects],
  )
  for (const [employeeId, f] of Object.entries(roster)) {
    await getPool().query(
      `INSERT INTO public.salary_run_employees
         (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree,
          gross_salary, net_salary, tax_withheld, tax_withheld_override, override_reason)
       VALUES ($1, $2, $3, $4, 'monthly', 35000, 100, 35000, $5, $6, $7, $8)`,
      [
        randomUUID(),
        id,
        employeeId,
        c.companyId,
        f.net,
        f.tax,
        f.taxOverride ?? null,
        f.taxOverride === undefined || f.taxOverride === null ? null : 'Jämkning',
      ],
    )
  }
  return id
}

async function payables(c: Company, runId: string) {
  const { rows } = await getPool().query(
    `SELECT employee_id, effective_net::text, paid_before::text, payable::text
       FROM public.salary_run_payable_amounts($1, $2)`,
    [c.companyId, runId],
  )
  return Object.fromEntries(
    rows.map((r) => [r.employee_id, { effective_net: r.effective_net, paid_before: r.paid_before, payable: r.payable }]),
  ) as Record<string, { effective_net: string; paid_before: string; payable: string | null }>
}

async function createOrders(c: Company, runId: string, confirmed = false) {
  const { rows } = await getPool().query<{ result: { ok: boolean; code?: string; details?: Record<string, unknown>; orders?: Array<Record<string, unknown>> } }>(
    `SELECT public.create_salary_payment_orders($1, $2, $3, $4::jsonb, '2026-10-27'::date, 'Lön 2026-10', $5, $6, $7) AS result`,
    [c.companyId, runId, c.cashAccountId, JSON.stringify(DEBTOR), randomUUID(), confirmed, c.userId],
  )
  return rows[0]!.result
}

async function setStatus(orderId: string, status: string, extra = '') {
  await getPool().query(`UPDATE public.payment_orders SET status = $2 ${extra} WHERE id = $1`, [orderId, status])
}

async function execute(orderId: string) {
  await setStatus(orderId, 'approved')
  await setStatus(orderId, 'submitted', `, provider = 'open_payments', provider_payment_id = 'pay-' || id::text`)
  await setStatus(orderId, 'executed', `, executed_at = now()`)
}

async function runStatus(runId: string): Promise<string> {
  const { rows } = await getPool().query(`SELECT status FROM public.salary_runs WHERE id = $1`, [runId])
  return rows[0].status as string
}

const AT_BANK = `, provider = 'open_payments', provider_payment_id = 'pay-' || id::text`

/** What became of a salary's bank payment, taken there the way the app takes it. */
const BECAME = {
  draft: async () => {},
  executed: execute,
  accepted: async (id: string) => {
    await setStatus(id, 'approved')
    await setStatus(id, 'submitted', AT_BANK)
    await setStatus(id, 'accepted', `, provider_status = 'ACSP'`)
  },
  unknown: async (id: string) => {
    await setStatus(id, 'approved')
    await setStatus(id, 'submitted', `, provider = 'open_payments', outcome_unknown_at = now()`)
  },
  rejected: async (id: string) => {
    await setStatus(id, 'approved')
    await setStatus(id, 'submitted', AT_BANK)
    await setStatus(id, 'rejected', `, provider_status = 'RJCT'`)
  },
  failed: async (id: string) => {
    await setStatus(id, 'approved')
    await setStatus(id, 'failed', `, provider_error_code = 'FORMAT_ERROR'`)
  },
  cancelled: async (id: string) => {
    await setStatus(id, 'approved')
    await setStatus(id, 'cancelled', `, cancelled_at = now(), cancelled_by = user_id`)
  },
} satisfies Record<string, (id: string) => Promise<void>>

type Became = keyof typeof BECAME

/** Pays an approved run through the bank and takes each employee's payment to what became of it. Their order ids. */
async function payThroughBank(c: Company, runId: string, became: Record<string, Became>): Promise<Record<string, string>> {
  const { orders } = await createOrders(c, runId, true)
  const idOf = Object.fromEntries(orders!.map((o) => [o.employee_id as string, o.id as string]))
  for (const [employeeId, how] of Object.entries(became)) await BECAME[how](idOf[employeeId]!)
  return idOf
}

/** Books and corrects the run: a correction of it can follow. */
async function corrected(runId: string): Promise<string> {
  await getPool().query(`UPDATE public.salary_runs SET status = 'corrected' WHERE id = $1`, [runId])
  return runId
}

/** A person's answer, given on a correction, about a payment that ended without paying. */
async function answer(c: Company, correctionId: string, orderId: string, said: EarlierPayAnswer, userId = c.userId) {
  const { rows } = await getPool().query<{ result: { ok: boolean; code?: string; details?: unknown } }>(
    `SELECT public.answer_earlier_salary_pay($1, $2, $3::uuid[], $4, $5) AS result`,
    [c.companyId, correctionId, [orderId], said, userId],
  )
  return rows[0]!.result
}

/** A bank payment of an employee's pay on a run, of the amount given, whatever the run says. */
async function insertPayment(c: Company, runId: string, employeeId: string, amount: number): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.payment_orders
       (company_id, user_id, purpose, salary_run_id, employee_id, amount, requested_execution_date, cash_account_id, debtor_snapshot,
        payee_type, payee_clearing, payee_account, payee_name, payee_source, reference_type, reference, idempotency_key)
     VALUES ($1, $2, 'salary', $3, $4, $5, '2026-10-27', $6, $7::jsonb,
        'bank_account', '6000', '123456789', 'Anna Andersson', 'employee', 'message', 'Lön 2026-10', $8)
     RETURNING id`,
    [c.companyId, c.userId, runId, employeeId, amount, c.cashAccountId, JSON.stringify(DEBTOR), randomUUID()],
  )
  return rows[0]!.id
}

/** A payment file of the run that pays each employee this; null: one from before files said so. */
async function makeFile(c: Company, runId: string, payouts: Record<string, number> | null, when = '0') {
  await getPool().query(
    `INSERT INTO public.salary_payment_files
       (company_id, salary_run_id, user_id, format, filename, content_type, charset, content, sha256, byte_size,
        payment_date, employee_count, total_amount, payouts, generated_at)
     VALUES ($1, $2, $3, 'bg_lb', 'lon_2026-10.txt', 'text/plain', 'iso-8859-1', 'LB', repeat('0', 64), 2,
        '2026-10-25', 1, 1000, $4::jsonb, now() + $5::interval)`,
    [c.companyId, runId, c.userId, payouts && JSON.stringify(payouts), when],
  )
  await getPool().query(
    `UPDATE public.salary_runs
        SET payment_file_generated_at = (SELECT max(f.generated_at) FROM public.salary_payment_files f WHERE f.salary_run_id = $1)
      WHERE id = $1`,
    [runId],
  )
}

describe('salary_run_payable_amounts', () => {
  it('pays an ordinary run its effective net, the figure create_salary_payment_orders paid before', async () => {
    const c = await seed()
    const run = await insertRun(c, 'approved', {
      [c.annaId]: { net: 28291, tax: 6709 },
      [c.bertilId]: { net: 27866, tax: 7134, taxOverride: 7000 },
      [c.ceciliaId]: { net: 0, tax: 0 },
    })
    expect(await payables(c, run)).toEqual({
      [c.annaId]: { effective_net: '28291.00', paid_before: '0', payable: '28291.00' },
      [c.bertilId]: { effective_net: '28000.00', paid_before: '0', payable: '28000.00' },
      [c.ceciliaId]: { effective_net: '0.00', paid_before: '0', payable: '0.00' },
    })
  })

  it('pays a correction the difference: raised, unchanged, lowered, new and removed employees', async () => {
    const c = await seed()
    const original = await insertRun(c, 'corrected', {
      [c.annaId]: { net: 28291, tax: 6709 },
      [c.bertilId]: { net: 27866, tax: 7134, taxOverride: 7000 },
      [c.ceciliaId]: { net: 20000, tax: 5000 },
    })
    const correction = await insertRun(
      c,
      'approved',
      {
        [c.annaId]: { net: 29491.5, tax: 6709 }, // up 1 200,50
        [c.bertilId]: { net: 27866, tax: 7134, taxOverride: 7000 }, // unchanged
        [c.davidId]: { net: 15000, tax: 3000 }, // new
        // Cecilia removed.
      },
      original,
    )
    expect(await payables(c, correction)).toEqual({
      [c.annaId]: { effective_net: '29491.50', paid_before: '28291.00', payable: '1200.50' },
      [c.bertilId]: { effective_net: '28000.00', paid_before: '28000.00', payable: '0.00' },
      [c.davidId]: { effective_net: '15000.00', paid_before: '0', payable: '15000.00' },
      [c.ceciliaId]: { effective_net: '0', paid_before: '20000.00', payable: '-20000.00' },
    })
  })

  it('over a chain of two corrections counts the most the chain paid, never what a lowering correction kept back', async () => {
    const c = await seed()
    const original = await insertRun(c, 'corrected', {
      [c.annaId]: { net: 30000, tax: 9000 },
      [c.bertilId]: { net: 28000, tax: 7000 },
    })
    // Anna up to 31 000 (paid 1 000); Bertil down to 27 000 (nothing paid back).
    const first = await insertRun(c, 'corrected', { [c.annaId]: { net: 31000, tax: 9000 }, [c.bertilId]: { net: 27000, tax: 7000 } }, original)
    const second = await insertRun(c, 'approved', { [c.annaId]: { net: 31500, tax: 9000 }, [c.bertilId]: { net: 28100, tax: 7000 } }, first)
    const result = await payables(c, second)
    expect(result[c.annaId]).toEqual({ effective_net: '31500.00', paid_before: '31000.00', payable: '500.00' })
    expect(result[c.bertilId]).toEqual({ effective_net: '28100.00', paid_before: '28000.00', payable: '100.00' })
  })

  it('agrees with lib/salary/payment/payable.ts on every employee of a chain', async () => {
    const c = await seed()
    const rosters: Array<Record<string, Figures>> = [
      { [c.annaId]: { net: 30000.4, tax: 9000 }, [c.bertilId]: { net: 28000, tax: 7134, taxOverride: 7000 }, [c.ceciliaId]: { net: 100, tax: 0 } },
      { [c.annaId]: { net: 29999.99, tax: 9000 }, [c.bertilId]: { net: 28500.25, tax: 7134 }, [c.davidId]: { net: 50, tax: 0 } },
      { [c.annaId]: { net: 30100.01, tax: 9000, taxOverride: 8999.99 }, [c.bertilId]: { net: 27000.75, tax: 7134 }, [c.davidId]: { net: 75.5, tax: 0 } },
    ]
    const original = await insertRun(c, 'corrected', rosters[0]!)
    const first = await insertRun(c, 'corrected', rosters[1]!, original)
    const second = await insertRun(c, 'approved', rosters[2]!, first)

    const toInput = (employeeId: string, f: Figures) => ({
      employee_id: employeeId,
      name: employeeId,
      net_salary: f.net,
      tax_withheld: f.tax,
      tax_withheld_override: f.taxOverride ?? null,
    })
    const chain = [rosters[1]!, rosters[0]!].map((r) => Object.entries(r).map(([id, f]) => toInput(id, f)))
    const paidBefore = { correctsRunId: first, chainRunIds: [first, original], ...paidBeforeFromChain(chain) }

    const sql = await payables(c, second)
    for (const [employeeId, f] of Object.entries(rosters[2]!)) {
      expect([employeeId, Number(sql[employeeId]!.payable)]).toEqual([employeeId, payableAmount(toInput(employeeId, f), employeeId, paidBefore)])
    }
    // Cecilia is on the chain only: the SQL names the overpayment the TS names.
    expect(Number(sql[c.ceciliaId]!.payable)).toBe(-100)
  })

  // A pay without a bank payment was made by hand, or by a payment file that says what it pays (0: it leaves the employee out).
  it.each(['by hand', 'by payment file'] as const)('agrees with lib/salary/payment/payable.ts whatever became of the bank payments of a chain, its other pays made %s', async (others) => {
    const c = await seed()
    type Pay = { became: 'executed' | 'accepted' | 'rejected'; amount: number; said: EarlierPayAnswer | null } | { filed: number } | null
    const endings = [
      { became: 'executed', said: null },
      { became: 'accepted', said: null },
      { became: 'rejected', said: null },
      { became: 'rejected', said: 'paid_elsewhere' },
      { became: 'rejected', said: 'not_paid' },
    ] as const
    const paysOf = (...amounts: number[]): Pay[] => [
      ...(others === 'by hand' ? [null] : [0, ...amounts].map((filed) => ({ filed }))),
      ...amounts.flatMap((amount) => endings.map((ending) => ({ ...ending, amount }))),
    ]
    const NETS = { original: 30000, first: 31000, second: 32000 }
    // One employee for each pair: the whole net on the first run, the difference or the whole net on its correction.
    const cases: Array<{ employeeId: string; pays: { original: Pay; first: Pay } }> = []
    for (const original of paysOf(NETS.original)) {
      for (const first of paysOf(NETS.first - NETS.original, NETS.first)) {
        cases.push({ employeeId: await insertEmployee(c.companyId, c.userId, 'Anna', 'Andersson'), pays: { original, first } })
      }
    }
    const rosterOf = (net: number) => Object.fromEntries(cases.map(({ employeeId }) => [employeeId, { net, tax: 9000 }]))
    const original = await insertRun(c, 'corrected', rosterOf(NETS.original))
    const first = await insertRun(c, 'corrected', rosterOf(NETS.first), original)
    const second = await insertRun(c, 'approved', rosterOf(NETS.second), first)
    const filedOf = (pay: Pay) => (pay && 'filed' in pay ? pay.filed : 0)
    if (others === 'by payment file') {
      // Made before the bank payments, which speak for the pays they were made of.
      for (const [run, runId] of [['original', original], ['first', first]] as const) {
        const paid = cases.map(({ employeeId, pays }) => [employeeId, filedOf(pays[run])] as const).filter(([, amount]) => amount > 0)
        await makeFile(c, runId, Object.fromEntries(paid), '-1 day')
      }
    }

    const expected: Record<string, number | null> = {}
    for (const { employeeId, pays } of cases) {
      const rowOf = async (runId: string, net: number, pay: Pay) => {
        const filed = others === 'by payment file' ? filedOf(pay) : null
        const row = { employee_id: employeeId, name: 'Anna Andersson', net_salary: net, tax_withheld: 9000, tax_withheld_override: null, filed }
        if (!pay || 'filed' in pay) return row
        const id = await insertPayment(c, runId, employeeId, pay.amount)
        await BECAME[pay.became](id)
        if (pay.said) expect(await answer(c, second, id, pay.said)).toEqual({ ok: true })
        return { ...row, payment: { id, salary_run_id: runId, status: pay.became, amount: pay.amount, answer_lost: false, answer: pay.said } }
      }
      const chain = [[await rowOf(first, NETS.first, pays.first)], [await rowOf(original, NETS.original, pays.original)]]
      const paidBefore = { correctsRunId: first, chainRunIds: [first, original], ...paidBeforeFromChain(chain) }
      const input = { employee_id: employeeId, net_salary: NETS.second, tax_withheld: 9000, tax_withheld_override: null }
      expected[employeeId] = earlierPayUnknown([input], paidBefore).length > 0 ? null : payableAmount(input, employeeId, paidBefore)
    }

    const sql = await payables(c, second)
    const said = ({ employeeId, pays }: (typeof cases)[number], payable: number | null) => ({ ...pays, employeeId, payable })
    expect(cases.map((one) => said(one, sql[one.employeeId]!.payable === null ? null : Number(sql[one.employeeId]!.payable)))).toEqual(
      cases.map((one) => said(one, expected[one.employeeId]!)),
    )
    expect(new Set(Object.values(expected))).toEqual(new Set([null, 1000, 2000, 31000, 32000]))
  })

  it('pays nothing on a guess when the corrected run is not in the company', async () => {
    const c = await seed()
    const other = await seed()
    const elsewhere = await insertRun(other, 'corrected', { [other.annaId]: { net: 1000, tax: 0 } })
    const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 30000, tax: 9000 } }, elsewhere)
    expect((await payables(c, correction))[c.annaId]!.payable).toBeNull()
    expect(await createOrders(c, correction)).toMatchObject({ ok: false, code: 'earlier_pay_unknown' })
  })

  it('is the service role\'s alone to execute, as is what marks a run paid', async () => {
    for (const name of ['salary_run_payable_amounts', 'mark_salary_run_paid_by_bank']) {
      const { rows } = await getPool().query(
        `SELECT r.rolname, has_function_privilege(r.rolname, ('public.' || $1 || '(uuid, uuid)')::regprocedure, 'EXECUTE') AS can
           FROM pg_roles r
          WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
          ORDER BY r.rolname`,
        [name],
      )
      expect(rows).toEqual([
        { rolname: 'anon', can: false },
        { rolname: 'authenticated', can: false },
        { rolname: 'service_role', can: true },
      ])
    }
    const c = await seed()
    await expect(
      withUserContext(c.userId, (client) =>
        client.query(`SELECT * FROM public.salary_run_payable_amounts($1, $2)`, [c.companyId, randomUUID()]),
      ),
    ).rejects.toThrow(/permission denied for function/)
  })
})

describe('create_salary_payment_orders on a correction run', () => {
  it('pays only a positive difference, a new employee in full, and never an overpaid or removed employee', async () => {
    const c = await seed()
    const original = await insertRun(c, 'corrected', {
      [c.annaId]: { net: 28291, tax: 6709 },
      [c.bertilId]: { net: 27866, tax: 7134, taxOverride: 7000 },
      [c.ceciliaId]: { net: 20000, tax: 5000 },
    })
    const correction = await insertRun(
      c,
      'approved',
      {
        [c.annaId]: { net: 29491, tax: 6709 }, // up 1 200
        [c.bertilId]: { net: 27500, tax: 7134, taxOverride: 7000 }, // down 366: overpaid
        [c.davidId]: { net: 15000, tax: 3000 }, // new
      },
      original,
    )

    const result = await createOrders(c, correction)
    expect(result.ok).toBe(true)
    const amounts = Object.fromEntries(result.orders!.map((o) => [o.employee_id as string, Number(o.amount)]))
    expect(amounts).toEqual({ [c.annaId]: 1200, [c.davidId]: 15000 })
  })

  it('has nothing to pay when the correction raises nobody', async () => {
    const c = await seed()
    const original = await insertRun(c, 'corrected', { [c.annaId]: { net: 28291, tax: 6709 } })
    const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 28000, tax: 6709 } }, original)
    expect(await createOrders(c, correction)).toMatchObject({ ok: false, code: 'nothing_to_pay', details: { in_payment: 0 } })
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM public.payment_orders WHERE salary_run_id = $1`, [correction])
    expect(rows[0].n).toBe(0)
  })

  it('moves the correction to paid once every positive difference is executed, without waiting for the unchanged', async () => {
    const c = await seed()
    const original = await insertRun(c, 'corrected', {
      [c.annaId]: { net: 28291, tax: 6709 },
      [c.bertilId]: { net: 27866, tax: 7134 },
    })
    const correction = await insertRun(
      c,
      'approved',
      { [c.annaId]: { net: 29291, tax: 6709 }, [c.bertilId]: { net: 27866, tax: 7134 } },
      original,
    )
    const result = await createOrders(c, correction)
    expect(result.orders!.map((o) => o.employee_id)).toEqual([c.annaId])
    await execute(result.orders![0]!.id as string)
    expect(await runStatus(correction)).toBe('paid')
  })

  it('still pays and settles an ordinary run as before', async () => {
    const c = await seed()
    const run = await insertRun(c, 'approved', {
      [c.annaId]: { net: 28291, tax: 6709 },
      [c.bertilId]: { net: 27866, tax: 7134, taxOverride: 7000 },
      [c.ceciliaId]: { net: 0, tax: 0 },
    })
    const result = await createOrders(c, run)
    const amounts = Object.fromEntries(result.orders!.map((o) => [o.employee_id as string, Number(o.amount)]))
    expect(amounts).toEqual({ [c.annaId]: 28291, [c.bertilId]: 28000 })

    await execute(result.orders!.find((o) => o.employee_id === c.annaId)!.id as string)
    expect(await runStatus(run)).toBe('approved')
    await execute(result.orders!.find((o) => o.employee_id === c.bertilId)!.id as string)
    expect(await runStatus(run)).toBe('paid')
  })
})

describe('the pay of a corrected run whose bank payment did not pay', () => {
  const PAID = { net: 30000, tax: 9000 }
  const RAISED = { net: 31000, tax: 9000 }

  /** A run that paid Anna through the bank, corrected; and the approved correction that raises her pay by 1 000. */
  async function correctionAfter(became: Became) {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: PAID })
    const orderId = (await payThroughBank(c, original, { [c.annaId]: became }))[c.annaId]!
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: RAISED }, original)
    const payable = async () => (await payables(c, correction))[c.annaId]!.payable
    return { c, original, orderId, correction, payable }
  }

  it.each(['executed', 'accepted', 'unknown', 'draft'] as const)('pays the difference when the payment is %s: it paid, or may still pay', async (became) => {
    const { payable } = await correctionAfter(became)
    expect(Number(await payable())).toBe(1000)
  })

  it.each(['rejected', 'failed', 'cancelled'] as const)('pays nothing until a person says whether the pay of a %s payment came another way, then what is left', async (became) => {
    const { c, correction, orderId, payable } = await correctionAfter(became)
    expect(await payable()).toBeNull()
    expect(await createOrders(c, correction)).toEqual({
      ok: false,
      code: 'earlier_pay_unknown',
      details: { employees: [{ employee_id: c.annaId, name: 'Anna Andersson' }] },
    })
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM public.payment_orders WHERE salary_run_id = $1`, [correction])
    expect(rows[0].n).toBe(0)

    // Paid by hand: only the difference. The newest answer is the one that counts.
    await answer(c, correction, orderId, 'paid_elsewhere')
    expect(Number(await payable())).toBe(1000)
    await answer(c, correction, orderId, 'not_paid')
    expect(Number(await payable())).toBe(31000)
    const { orders } = await createOrders(c, correction)
    expect(orders!.map((o) => Number(o.amount))).toEqual([31000])
  })

  it('counts a payment file made after the payment ended, and not one made before it', async () => {
    const { original, payable } = await correctionAfter('rejected')
    const fileMade = (when: string) =>
      getPool().query(`UPDATE public.salary_runs SET payment_file_generated_at = now() + $2::interval WHERE id = $1`, [original, when])
    await fileMade('-1 day')
    expect(await payable()).toBeNull()
    await fileMade('1 minute')
    expect(Number(await payable())).toBe(1000)
  })

  it('counts the payment made again on the run, not the refused one before it', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: PAID })
    await payThroughBank(c, original, { [c.annaId]: 'rejected' })
    await payThroughBank(c, original, { [c.annaId]: 'executed' })
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: RAISED }, original)
    expect(Number((await payables(c, correction))[c.annaId]!.payable)).toBe(1000)
  })

  it('asks again on a correction of the correction, and a pay not made is not made by a run without a payment either', async () => {
    const { c, correction, orderId } = await correctionAfter('rejected')
    await answer(c, correction, orderId, 'not_paid')
    // Corrected in its turn before anyone paid it.
    await corrected(correction)
    const second = await insertRun(c, 'approved', { [c.annaId]: { net: 32000, tax: 9000 } }, correction)
    expect((await payables(c, second))[c.annaId]!.payable).toBeNull()
    await answer(c, second, orderId, 'not_paid')
    expect(Number((await payables(c, second))[c.annaId]!.payable)).toBe(32000)
    await answer(c, second, orderId, 'paid_elsewhere')
    expect(Number((await payables(c, second))[c.annaId]!.payable)).toBe(1000)
  })

  it('adds up what the payments of a chain paid: the difference of a correction, and not the pay it was counted against', async () => {
    const { c, original, orderId, correction } = await correctionAfter('accepted')
    await payThroughBank(c, correction, { [c.annaId]: 'executed' }) // the difference, 1 000
    await corrected(correction)
    // Only now the bank refuses the first payment.
    await setStatus(orderId, 'rejected', `, provider_status = 'RJCT'`)
    const second = await insertRun(c, 'approved', { [c.annaId]: { net: 32000, tax: 9000 } }, correction)
    await answer(c, second, orderId, 'not_paid')
    expect(await runStatus(original)).toBe('corrected')
    expect(Number((await payables(c, second))[c.annaId]!.payable)).toBe(31000)
  })

  it('adds what a payment file paid of a chain: the difference alone, or the whole net, after which nobody is asked or paid again', async () => {
    for (const [paid, left] of [[1000, 31000], [31000, 1000]] as const) {
      const { c, orderId, correction } = await correctionAfter('rejected')
      await answer(c, correction, orderId, 'not_paid')
      await makeFile(c, correction, { [c.annaId]: paid })
      await corrected(correction)
      const second = await insertRun(c, 'approved', { [c.annaId]: { net: 32000, tax: 9000 } }, correction)
      const payable = async () => (await payables(c, second))[c.annaId]!.payable
      if (paid === 1000) {
        expect(await payable()).toBeNull()
        await answer(c, second, orderId, 'not_paid')
      }
      expect(Number(await payable())).toBe(left)
      const { orders } = await createOrders(c, second)
      expect(orders!.map((o) => Number(o.amount))).toEqual([left])
    }
  })

  it('takes a file from before files said what they pay for no trace of having paid what was missing, and refuses one that says it wrong', async () => {
    const { c, orderId, correction } = await correctionAfter('rejected')
    await makeFile(c, correction, null)
    await corrected(correction)
    const second = await insertRun(c, 'approved', { [c.annaId]: { net: 32000, tax: 9000 } }, correction)
    await answer(c, second, orderId, 'not_paid')
    expect(Number((await payables(c, second))[c.annaId]!.payable)).toBe(32000)
    await expect(makeFile(c, second, [1000] as never)).rejects.toThrow(/salary_payment_files_payouts_check/)
  })

  it('does not let the correction count as paid while an earlier pay waits for its answer', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: PAID, [c.bertilId]: PAID, [c.ceciliaId]: PAID })
    const orders = await payThroughBank(c, original, { [c.annaId]: 'accepted', [c.bertilId]: 'executed', [c.ceciliaId]: 'accepted' })
    await corrected(original)
    // Anna's pay is unchanged; Bertil and Cecilia get 1 000 more.
    const correction = await insertRun(c, 'approved', { [c.annaId]: PAID, [c.bertilId]: RAISED, [c.ceciliaId]: RAISED }, original)
    const prepared = await createOrders(c, correction)
    const idOf = Object.fromEntries(prepared.orders!.map((o) => [o.employee_id as string, o.id as string]))
    expect(Object.keys(idOf).sort()).toEqual([c.bertilId, c.ceciliaId].sort())

    // The bank refuses two of the first run's payments after the correction was prepared.
    for (const employeeId of [c.annaId, c.ceciliaId]) await setStatus(orders[employeeId]!, 'rejected', `, provider_status = 'RJCT'`)
    await execute(idOf[c.ceciliaId]!)
    await execute(idOf[c.bertilId]!)
    // Cecilia has the correction's payment; Anna has none, and nobody has said whether her pay came.
    expect(await runStatus(correction)).toBe('approved')

    await answer(c, correction, orders[c.annaId]!, 'not_paid')
    const { orders: rest } = await createOrders(c, correction)
    expect(rest!.map((o) => [o.employee_id, Number(o.amount)])).toEqual([[c.annaId, 30000]])
    await execute(rest![0]!.id as string)
    expect(await runStatus(correction)).toBe('paid')
  })

  it('moves the correction to paid with the answer, when the bank has paid the others and the pay came another way', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: PAID, [c.bertilId]: PAID })
    const orders = await payThroughBank(c, original, { [c.annaId]: 'rejected', [c.bertilId]: 'accepted' })
    await corrected(original)
    // Neither pay is changed, and David is new.
    const correction = await insertRun(c, 'approved', { [c.annaId]: PAID, [c.bertilId]: PAID, [c.davidId]: PAID }, original)
    await execute(await insertPayment(c, correction, c.davidId, 30000))
    await setStatus(orders[c.bertilId]!, 'rejected', `, provider_status = 'RJCT'`)

    expect(await answer(c, correction, orders[c.annaId]!, 'paid_elsewhere')).toEqual({ ok: true })
    expect(await runStatus(correction)).toBe('approved')
    expect(await answer(c, correction, orders[c.bertilId]!, 'paid_elsewhere')).toEqual({ ok: true })
    expect(await runStatus(correction)).toBe('paid')
  })

  it('leaves the run where it is when the bank has paid nothing of it', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: PAID })
    const orderId = (await payThroughBank(c, original, { [c.annaId]: 'rejected' }))[c.annaId]!
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: PAID }, original)
    await answer(c, correction, orderId, 'paid_elsewhere')
    expect(await runStatus(correction)).toBe('approved')
  })
})

describe('answer_earlier_salary_pay', () => {
  /** Anna's 30 000 refused by the bank, and the correction that raises it to 31 000. */
  async function refused() {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: { net: 30000, tax: 9000 } })
    const orderId = (await payThroughBank(c, original, { [c.annaId]: 'rejected' }))[c.annaId]!
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 31000, tax: 9000 } }, original)
    return { c, orderId, correction }
  }
  const IN_PAYMENT = (c: Company, paid_by: 'payment' | 'executed' | 'file') => ({
    ok: false,
    code: 'in_payment',
    details: { employees: [{ employee_id: c.annaId, name: 'Anna Andersson', paid_by }] },
  })
  const answersOf = async (orderId: string) =>
    (
      await getPool().query(
        `SELECT event_type, actor_user_id, from_status, to_status, detail FROM public.payment_order_events
          WHERE payment_order_id = $1 AND event_type IN ('paid_elsewhere', 'not_paid') ORDER BY occurred_at`,
        [orderId],
      )
    ).rows

  it('keeps who said what, and on which correction, on the payment\'s own log', async () => {
    const { c, orderId, correction } = await refused()
    expect(await answer(c, correction, orderId, 'not_paid')).toEqual({ ok: true })
    expect(await answer(c, correction, orderId, 'paid_elsewhere')).toEqual({ ok: true })
    const said = { actor_user_id: c.userId, from_status: null, to_status: null, detail: { salary_run_id: correction } }
    expect(await answersOf(orderId)).toEqual([
      { event_type: 'not_paid', ...said },
      { event_type: 'paid_elsewhere', ...said },
    ])
  })

  it('refuses an answer that changes the amount while the correction has a payment on the other one', async () => {
    const { c, orderId, correction } = await refused()
    await answer(c, correction, orderId, 'not_paid')
    const { orders } = await createOrders(c, correction)
    expect(Number(orders![0]!.amount)).toBe(31000)
    expect(await answer(c, correction, orderId, 'paid_elsewhere')).toEqual(IN_PAYMENT(c, 'payment'))
    expect(await answersOf(orderId)).toHaveLength(1)
    // The payment taken away, the answer can change.
    await setStatus(orders![0]!.id as string, 'cancelled', ', cancelled_at = now()')
    expect(await answer(c, correction, orderId, 'paid_elsewhere')).toEqual({ ok: true })
    expect(Number((await payables(c, correction))[c.annaId]!.payable)).toBe(1000)
  })

  it('takes "paid" beside a payment of the difference, which counts on it, and not "not paid"', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: { net: 30000, tax: 9000 } })
    const orderId = (await payThroughBank(c, original, { [c.annaId]: 'accepted' }))[c.annaId]!
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 31000, tax: 9000 } }, original)
    await payThroughBank(c, correction, { [c.annaId]: 'executed' })
    // Refused once the difference had been paid.
    await setStatus(orderId, 'rejected', `, provider_status = 'RJCT'`)
    expect(await answer(c, correction, orderId, 'not_paid')).toEqual(IN_PAYMENT(c, 'executed'))
    expect(await answer(c, correction, orderId, 'paid_elsewhere')).toEqual({ ok: true })
  })

  it('takes "paid" beside a payment file of the difference, and "not paid" only when the file was made on that answer', async () => {
    const { c, orderId, correction } = await refused()
    await makeFile(c, correction, { [c.annaId]: 1000 }, '-1 day')
    expect(await answer(c, correction, orderId, 'not_paid')).toEqual(IN_PAYMENT(c, 'file'))
    expect(await answer(c, correction, orderId, 'paid_elsewhere')).toEqual({ ok: true })
    expect(await answer(c, correction, orderId, 'not_paid')).toEqual(IN_PAYMENT(c, 'file'))

    const asked = await refused()
    await answer(asked.c, asked.correction, asked.orderId, 'not_paid')
    await makeFile(asked.c, asked.correction, { [asked.c.annaId]: 31000 })
    expect(await answer(asked.c, asked.correction, asked.orderId, 'paid_elsewhere')).toEqual({ ok: true })
    expect(await answer(asked.c, asked.correction, asked.orderId, 'not_paid')).toEqual({ ok: true })
  })

  it('takes no answer on a correction that has been corrected: the one that corrects it asks', async () => {
    const { c, orderId, correction } = await refused()
    await corrected(correction)
    expect(await answer(c, correction, orderId, 'not_paid')).toEqual({ ok: false, code: 'run_corrected' })
    expect(await answersOf(orderId)).toEqual([])
  })

  it('writes nothing about a payment that is not over, nor for a run or an answer it does not know', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: { net: 30000, tax: 9000 } })
    const orderId = (await payThroughBank(c, original, { [c.annaId]: 'accepted' }))[c.annaId]!
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 31000, tax: 9000 } }, original)
    await answer(c, correction, orderId, 'not_paid')
    expect(await answersOf(orderId)).toEqual([])
    expect(await answer(c, randomUUID(), orderId, 'not_paid')).toEqual({ ok: false, code: 'run_not_found' })
    expect(await answer(c, correction, orderId, 'cancelled' as never)).toMatchObject({ ok: false, code: 'invalid_payload' })
  })

  it('refuses a viewer, a non-member and any browser session; EXECUTE is the service role\'s alone', async () => {
    const { c, orderId, correction } = await refused()
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: c.companyId, userId: viewer, role: 'viewer' })
    await expect(answer(c, correction, orderId, 'not_paid', viewer)).rejects.toThrow(/no write role/)
    await expect(answer(c, correction, orderId, 'not_paid', await insertAuthUser())).rejects.toThrow(/no write role/)
    await expect(
      withUserContext(c.userId, (client) =>
        client.query(`SELECT public.answer_earlier_salary_pay($1, $2, $3::uuid[], 'not_paid')`, [c.companyId, correction, [orderId]]),
      ),
    ).rejects.toThrow(/permission denied for function/)
    expect(await answersOf(orderId)).toEqual([])
  })
})
