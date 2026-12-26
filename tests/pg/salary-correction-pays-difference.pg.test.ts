import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { earlierPayUnknown, paidBeforeFromChain, payableAmount } from '@/lib/salary/payment/payable'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCashAccount, insertCompanyMember, seedCompany } from './fixtures'

// pg-real coverage for 20261027213117_salary_correction_pays_difference.sql,
// 20261224063700_correction_asks_about_pay_that_did_not_come.sql and
// 20261224120000_correction_asks_about_pay_no_bank_payment_made.sql:
// salary_run_payable_amounts (an ordinary run pays its effective net; a
// correction run pays the difference against what the bank payments of the
// chain of runs it replaces paid; a new employee in full; an overpaid or
// removed employee a negative amount; a broken chain nothing), its agreement
// with lib/salary/payment/payable.ts, create_salary_payment_orders paying only
// a positive payable, and salary_run_paid_by_bank moving a correction to paid
// once every positive payable is executed. And where those bank payments did
// not pay all of it, because one ended without paying or none was made:
// nothing on a guess, then what a person's answer leaves
// (answer_earlier_salary_pay), also by a payment file
// (refuse_salary_payment_file_in_bank_payment).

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

async function createOrders(c: Company, runId: string, confirmed = false, db: Pick<Pool, 'query'> = getPool()) {
  const { rows } = await db.query<{ result: { ok: boolean; code?: string; details?: Record<string, unknown>; orders?: Array<Record<string, unknown>> } }>(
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

/** What a payment file of the run is refused by while the run is paid through the bank, and once it no longer pays what is left. */
const FILE_REFUSED = {
  paidThroughBank: { code: '23514', hint: 'salary_run_in_bank_payment' },
  payableChanged: { code: '23514', hint: 'salary_run_payable_changed' },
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

/** What the correction's page shows now: when its payment file was made, and when each payment, or employee, was last answered about. */
async function seen(correctionId: string, ids: string[]) {
  const { rows } = await getPool().query<{ file_made_at: string | null; answered_at: Record<string, string> | null }>(
    `SELECT (SELECT payment_file_generated_at::text FROM public.salary_runs WHERE id = $1::uuid) AS file_made_at,
            (SELECT jsonb_object_agg(about, answered_at) FROM (
               SELECT coalesce(payment_order_id::text, detail ->> 'employee_id') AS about, max(occurred_at)::text AS answered_at FROM public.payment_order_events
                WHERE event_type = 'earlier_pay_answered' AND detail ->> 'salary_run_id' = $1::text GROUP BY about) last
              WHERE about = ANY($2::text[])) AS answered_at`,
    [correctionId, ids],
  )
  return rows[0]!
}

/** What a person says on a correction that an employee has got, of each payment to them that ended without paying, or of the employee where none did: on what the page shows now, unless they saw it before. */
async function answer(
  c: Company,
  correctionId: string,
  about: string | string[],
  amount: unknown,
  { of = 'payment_order_id', userId = c.userId, saw, db = getPool() }: { of?: 'payment_order_id' | 'employee_id'; userId?: string; saw?: Awaited<ReturnType<typeof seen>>; db?: Pick<Pool, 'query'> } = {},
) {
  const ids = [about].flat()
  const { file_made_at, answered_at } = saw ?? (await seen(correctionId, ids))
  const answers = ids.map((id) => ({ [of]: id, answered_at: answered_at?.[id] ?? null, amount }))
  const { rows } = await db.query<{ result: { ok: boolean; code?: string } }>(
    `SELECT public.answer_earlier_salary_pay($1, $2, $3::timestamptz, $4::jsonb, $5) AS result`,
    [c.companyId, correctionId, file_made_at, JSON.stringify(answers), userId],
  )
  return rows[0]!.result
}

/** A bank payment of an employee's pay on a run, of the amount given, whatever the run says. */
async function insertPayment(c: Company, runId: string, employeeId: string, amount: number): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.payment_orders
       (company_id, user_id, purpose, salary_run_id, employee_id, amount, requested_execution_date, cash_account_id, debtor_snapshot,
        payee_type, payee_clearing, payee_account, payee_name, payee_source, reference_type, reference, idempotency_key)
     VALUES ($1, $2, 'salary', $3, $4, $5::numeric(12, 2), '2026-10-27', $6, $7::jsonb,
        'bank_account', '6000', '123456789', 'Anna Andersson', 'employee', 'message', 'Lön 2026-10', $8)
     RETURNING id`,
    [c.companyId, c.userId, runId, employeeId, amount, c.cashAccountId, JSON.stringify(DEBTOR), randomUUID()],
  )
  return rows[0]!.id
}

/** Pays each employee this much of the run through the bank, whatever the run says. */
async function paidByBank(c: Company, runId: string, amounts: Record<string, number>) {
  for (const [employeeId, amount] of Object.entries(amounts)) await execute(await insertPayment(c, runId, employeeId, amount))
}

/** Archives a payment file of the run that pays this much in all. */
async function archiveFile(c: Company, runId: string, total: number, db: Pick<Pool, 'query'> = getPool()) {
  await db.query(
    `INSERT INTO public.salary_payment_files
       (company_id, salary_run_id, user_id, format, filename, content_type, charset, content, sha256, byte_size,
        payment_date, employee_count, total_amount)
     VALUES ($1, $2, $3, 'bg_lb', 'lon_2026-10.txt', 'text/plain', 'iso-8859-1', 'LB', repeat('0', 64), 2, '2026-10-25', 1, $4)`,
    [c.companyId, runId, c.userId, total],
  )
}

/** Poll until the backend waits for a lock another transaction holds. */
async function waitUntilBlockedOnLock(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const { rows } = await getPool().query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Backend ${pid} never blocked on a lock`)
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
    await paidByBank(c, original, { [c.annaId]: 28291, [c.bertilId]: 28000, [c.ceciliaId]: 20000 })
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
    await paidByBank(c, original, { [c.annaId]: 30000, [c.bertilId]: 28000 })
    // Anna up to 31 000 (paid 1 000); Bertil down to 27 000 (nothing paid back).
    const first = await insertRun(c, 'corrected', { [c.annaId]: { net: 31000, tax: 9000 }, [c.bertilId]: { net: 27000, tax: 7000 } }, original)
    await paidByBank(c, first, { [c.annaId]: 1000 })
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
    // What brought each of them to their net, to the öre.
    const paid: Array<Record<string, number>> = [
      { [c.annaId]: 30000.4, [c.bertilId]: 28134, [c.ceciliaId]: 100 },
      { [c.bertilId]: 366.25, [c.davidId]: 50 },
    ]
    await paidByBank(c, original, paid[0]!)
    await paidByBank(c, first, paid[1]!)

    const toInput = (employeeId: string, f: Figures) => ({
      employee_id: employeeId,
      name: employeeId,
      net_salary: f.net,
      tax_withheld: f.tax,
      tax_withheld_override: f.taxOverride ?? null,
    })
    const chain = [1, 0].map((i) =>
      Object.entries(rosters[i]!).map(([id, f]) => {
        const amount = paid[i]![id]
        const payment = amount === undefined ? null : { id: randomUUID(), salary_run_id: [original, first][i]!, status: 'executed' as const, amount, created_at: '2026-10-27T08:00:00Z', answer_lost: false, said: null }
        return { ...toInput(id, f), payment }
      }),
    )
    const paidBefore = { correctsRunId: first, chainRunIds: [first, original], ...paidBeforeFromChain(chain) }

    const sql = await payables(c, second)
    for (const [employeeId, f] of Object.entries(rosters[2]!)) {
      expect([employeeId, Number(sql[employeeId]!.payable)]).toEqual([employeeId, payableAmount(toInput(employeeId, f), employeeId, paidBefore)])
    }
    expect([c.annaId, c.bertilId, c.davidId].map((id) => sql[id]!.payable)).toEqual(['99.62', '-1499.50', '25.50'])
    // Cecilia is on the chain only: the SQL names the overpayment the TS names.
    expect(Number(sql[c.ceciliaId]!.payable)).toBe(-100)
  })

  it('agrees with lib/salary/payment/payable.ts whatever became of the bank payments of a chain and whatever a person has said', async () => {
    const c = await seed()
    type Pay = { became: 'executed' | 'accepted' | 'rejected'; amount: number; said: number | null } | null
    const SAID = [null, 0, 30000, 45678.9]
    const paysOf = (...amounts: number[]): Pay[] => [
      null,
      ...amounts.flatMap((amount) => [
        { became: 'executed' as const, amount, said: null },
        { became: 'accepted' as const, amount, said: null },
        ...SAID.map((said) => ({ became: 'rejected' as const, amount, said })),
      ]),
    ]
    const NETS = { original: 30000, first: 31000 }
    // One employee for each pair: the whole net on the first run, the difference or the whole net on its correction.
    // Of the employee as well: each answer where no payment ended, and one that does not count where one did.
    // The second correction pays every other one more, and the rest what the first run did.
    const cases: Array<{ employeeId: string; net: number; pays: { original: Pay; first: Pay }; said: number | null }> = []
    const pairs = paysOf(NETS.original).flatMap((original) => paysOf(NETS.first - NETS.original, NETS.first).map((first) => ({ original, first })))
    for (const [i, pays] of pairs.entries()) {
      const ended = [pays.original, pays.first].some((pay) => pay?.became === 'rejected')
      for (const [j, said] of (ended ? [SAID[i % SAID.length]!] : SAID).entries()) {
        const net = (i + j) % 2 === 0 ? 32000.5 : NETS.original
        cases.push({ employeeId: await insertEmployee(c.companyId, c.userId, 'Anna', 'Andersson'), net, pays, said })
      }
    }
    const rosterOf = (netOf: (one: (typeof cases)[number]) => number) => Object.fromEntries(cases.map((one) => [one.employeeId, { net: netOf(one), tax: 9000 }]))
    const original = await insertRun(c, 'corrected', rosterOf(() => NETS.original))
    const first = await insertRun(c, 'corrected', rosterOf(() => NETS.first), original)
    const second = await insertRun(c, 'approved', rosterOf(({ net }) => net), first)

    const expected: Record<string, number | null> = {}
    for (const { employeeId, net, pays, said: ofEmployee } of cases) {
      const rowOf = async (runId: string, of: number, pay: Pay) => {
        const row = { employee_id: employeeId, name: 'Anna Andersson', net_salary: of, tax_withheld: 9000, tax_withheld_override: null }
        if (!pay) return row
        const id = await insertPayment(c, runId, employeeId, pay.amount)
        await BECAME[pay.became](id)
        if (pay.said !== null) expect(await answer(c, second, id, pay.said)).toEqual({ ok: true })
        const said = pay.said === null ? null : { amount: pay.said, at: '2026-10-28T08:00:00Z' }
        const created_at = '2026-10-27T08:00:00Z'
        return { ...row, payment: { id, salary_run_id: runId, status: pay.became, amount: pay.amount, created_at, answer_lost: false, said } }
      }
      const chain = [[await rowOf(first, NETS.first, pays.first)], [await rowOf(original, NETS.original, pays.original)]]
      const answers = new Map(ofEmployee === null ? [] : [[employeeId, { amount: ofEmployee, at: '2026-10-28T08:00:00Z' }]])
      if (ofEmployee !== null) expect(await answer(c, second, employeeId, ofEmployee, { of: 'employee_id' })).toEqual({ ok: true })
      const paidBefore = { correctsRunId: first, chainRunIds: [first, original], ...paidBeforeFromChain(chain, answers) }
      const input = { employee_id: employeeId, net_salary: net, tax_withheld: 9000, tax_withheld_override: null }
      expected[employeeId] = earlierPayUnknown([input], paidBefore).length > 0 ? null : payableAmount(input, employeeId, paidBefore)
    }

    const sql = await payables(c, second)
    const seen = (payableOf: (employeeId: string) => number | null) => cases.map((one) => ({ ...one, payable: payableOf(one.employeeId) }))
    expect(seen((id) => (sql[id]!.payable === null ? null : Number(sql[id]!.payable)))).toEqual(seen((id) => expected[id]!))
    expect(Object.values(expected)).toEqual(expect.arrayContaining([null, 0, 32000.5, 1000.5, 2000.5, 30000, -13678.4]))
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
    await paidByBank(c, original, { [c.annaId]: 28291, [c.bertilId]: 28000, [c.ceciliaId]: 20000 })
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
    await paidByBank(c, original, { [c.annaId]: 28291 })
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
    await paidByBank(c, original, { [c.annaId]: 28291, [c.bertilId]: 27866 })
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

describe('the pay of a corrected run that no bank payment paid', () => {
  const PAID = { net: 30000, tax: 9000 }
  const RAISED = { net: 31000, tax: 9000 }

  /** A run that was to pay Anna, through the bank unless `became` is null, corrected; and the approved correction that raises her pay by 1 000. */
  async function correctionAfter(became: Became | null) {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: PAID })
    const orderId = became ? (await payThroughBank(c, original, { [c.annaId]: became }))[c.annaId]! : ''
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: RAISED }, original)
    const payable = async () => (await payables(c, correction))[c.annaId]!.payable
    const say = (amount: number) => (became ? answer(c, correction, orderId, amount) : answer(c, correction, c.annaId, amount, { of: 'employee_id' }))
    return { c, original, orderId, correction, payable, say }
  }

  it.each(['executed', 'accepted', 'unknown', 'draft'] as const)('pays the difference when the payment is %s: it paid, or may still pay', async (became) => {
    const { payable } = await correctionAfter(became)
    expect(Number(await payable())).toBe(1000)
  })

  it.each(['rejected', 'failed', 'cancelled', null] as const)('pays nothing after a payment that is %s until a person says how much the employee has got, then the rest', async (became) => {
    const { c, correction, payable, say } = await correctionAfter(became)
    expect(await payable()).toBeNull()
    expect(await createOrders(c, correction)).toEqual({
      ok: false,
      code: 'earlier_pay_unknown',
      details: { employees: [{ employee_id: c.annaId, name: 'Anna Andersson' }] },
    })
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM public.payment_orders WHERE salary_run_id = $1`, [correction])
    expect(rows[0].n).toBe(0)

    // The newest answer is the one that counts.
    for (const [said, left] of [[30000, 1000], [31000, 0], [40000, -9000], [12500.5, 18499.5], [0, 31000]] as const) {
      expect(await say(said)).toEqual({ ok: true })
      expect(Number(await payable())).toBe(left)
    }
    const { orders } = await createOrders(c, correction)
    expect(orders!.map((o) => Number(o.amount))).toEqual([31000])
  })

  it('takes no payment file made since for an answer: nobody knows whether the bank got it', async () => {
    for (const became of ['rejected', null] as const) {
      const { original, payable } = await correctionAfter(became)
      await getPool().query(`UPDATE public.salary_runs SET payment_file_generated_at = now() + interval '1 minute' WHERE id = $1`, [original])
      expect(await payable()).toBeNull()
    }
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

  it('asks again on the correction of a correction, and when one more payment has ended since the answer', async () => {
    const { c, correction, orderId } = await correctionAfter('rejected')
    await answer(c, correction, orderId, 0)
    const secondPay = (await payThroughBank(c, correction, { [c.annaId]: 'accepted' }))[c.annaId]!
    await corrected(correction)
    const second = await insertRun(c, 'approved', { [c.annaId]: { net: 32000, tax: 9000 } }, correction)
    const payable = async () => (await payables(c, second))[c.annaId]!.payable
    expect(await payable()).toBeNull()
    // The correction's payment is still on its way: said to be all she gets.
    await answer(c, second, orderId, 31000)
    expect(Number(await payable())).toBe(1000)
    await setStatus(secondPay, 'rejected', `, provider_status = 'RJCT'`)
    expect(await payable()).toBeNull()
    await answer(c, second, [orderId, secondPay], 0)
    expect(Number(await payable())).toBe(32000)
  })

  it('asks of a salary the bank has paid only the difference of, and again when that payment ends', async () => {
    // Paid by hand, said on the first correction, whose 1 000 are on their way.
    const { c, correction, say } = await correctionAfter(null)
    await say(30000)
    const difference = (await payThroughBank(c, correction, { [c.annaId]: 'accepted' }))[c.annaId]!
    await corrected(correction)
    const second = await insertRun(c, 'approved', { [c.annaId]: { net: 32000, tax: 9000 } }, correction)
    const payable = async () => (await payables(c, second))[c.annaId]!.payable
    expect(await payable()).toBeNull()
    await answer(c, second, c.annaId, 31000, { of: 'employee_id' })
    expect(Number(await payable())).toBe(1000)
    await setStatus(difference, 'rejected', `, provider_status = 'RJCT'`)
    expect(await payable()).toBeNull()
    await answer(c, second, difference, 30000)
    expect(Number(await payable())).toBe(2000)
  })

  it('does not ask of somebody the correction has nothing left to pay, whatever the answer', async () => {
    const { c, correction } = await correctionAfter('executed')
    const difference = (await payThroughBank(c, correction, { [c.annaId]: 'rejected' }))[c.annaId]!
    await corrected(correction)
    // Back to what the first run paid through the bank, and one that removes her.
    const second = await insertRun(c, 'approved', { [c.annaId]: PAID }, correction)
    expect((await payables(c, second))[c.annaId]).toMatchObject({ paid_before: '30000.00', payable: '0.00' })
    await answer(c, second, difference, 31000)
    expect(Number((await payables(c, second))[c.annaId]!.payable)).toBe(-1000)
    await corrected(second)
    const third = await insertRun(c, 'approved', { [c.bertilId]: PAID }, second)
    expect(Number((await payables(c, third))[c.annaId]!.payable)).toBe(-30000)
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
    // Cecilia has the correction's payment and Anna none, and nobody has said how much either has got.
    expect(await runStatus(correction)).toBe('approved')

    // Cecilia has got the 1 000 of the correction and nothing before it.
    await answer(c, correction, orders[c.ceciliaId]!, 0)
    await answer(c, correction, orders[c.annaId]!, 30000)
    expect(await runStatus(correction)).toBe('approved')

    await answer(c, correction, orders[c.annaId]!, 0)
    const { orders: rest } = await createOrders(c, correction)
    expect(rest!.map((o) => [o.employee_id, Number(o.amount)])).toEqual([[c.annaId, 30000]])
    await execute(rest![0]!.id as string)
    // The bank has paid each of them something now, and Cecilia less than she is to get.
    expect(await runStatus(correction)).toBe('approved')
    await answer(c, correction, orders[c.ceciliaId]!, 30000)
    expect(await runStatus(correction)).toBe('paid')
  })

  it('moves the correction to paid with the last answer, when the bank has paid the others and the rest has come another way', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: PAID, [c.bertilId]: PAID })
    const orders = await payThroughBank(c, original, { [c.annaId]: 'rejected', [c.bertilId]: 'accepted' })
    await corrected(original)
    // Neither pay is changed, and David is new.
    const correction = await insertRun(c, 'approved', { [c.annaId]: PAID, [c.bertilId]: PAID, [c.davidId]: PAID }, original)
    await execute(await insertPayment(c, correction, c.davidId, 30000))
    await setStatus(orders[c.bertilId]!, 'rejected', `, provider_status = 'RJCT'`)

    expect(await answer(c, correction, orders[c.annaId]!, 30000)).toEqual({ ok: true })
    expect(await runStatus(correction)).toBe('approved')
    expect(await answer(c, correction, orders[c.bertilId]!, 30000)).toEqual({ ok: true })
    expect(await runStatus(correction)).toBe('paid')
  })

  it('leaves the run where it is when the bank has paid nothing of it', async () => {
    const { c, correction, orderId } = await correctionAfter('rejected')
    await answer(c, correction, orderId, 31000)
    expect(await runStatus(correction)).toBe('approved')
  })
})

describe('answer_earlier_salary_pay', () => {
  /** Anna's and Bertil's 30 000 refused by the bank, and the correction that raises both to 31 000. */
  async function refused() {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: { net: 30000, tax: 9000 }, [c.bertilId]: { net: 30000, tax: 9000 } })
    const orders = await payThroughBank(c, original, { [c.annaId]: 'rejected', [c.bertilId]: 'rejected' })
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 31000, tax: 9000 }, [c.bertilId]: { net: 31000, tax: 9000 } }, original)
    return { c, anna: orders[c.annaId]!, bertil: orders[c.bertilId]!, correction }
  }
  const answersOf = async (orderId: string) =>
    (
      await getPool().query(
        `SELECT actor_user_id, from_status, to_status, detail FROM public.payment_order_events
          WHERE payment_order_id = $1 AND event_type = 'earlier_pay_answered' ORDER BY occurred_at`,
        [orderId],
      )
    ).rows

  it('keeps who said what, and on which correction, on the payment\'s own log', async () => {
    const { c, anna, correction } = await refused()
    expect(await answer(c, correction, anna, 0)).toEqual({ ok: true })
    expect(await answer(c, correction, anna, 12500.5)).toEqual({ ok: true })
    const said = { actor_user_id: c.userId, from_status: null, to_status: null }
    expect(await answersOf(anna)).toEqual([
      { ...said, detail: { salary_run_id: correction, amount: 0 } },
      { ...said, detail: { salary_run_id: correction, amount: 12500.5 } },
    ])
  })

  it('takes away the payments of theirs that the bank does not have yet and that pay by an older answer, and no others', async () => {
    const { c, anna, bertil, correction } = await refused()
    await answer(c, correction, [anna, bertil], 0)
    const paymentsOf = async () => {
      const { rows } = await getPool().query(
        `SELECT employee_id, amount::float8 AS amount, status, cancelled_by FROM public.payment_orders WHERE salary_run_id = $1 ORDER BY created_at, employee_id`,
        [correction],
      )
      return rows
    }
    const { orders } = await createOrders(c, correction)
    expect(orders!.map((o) => Number(o.amount))).toEqual([31000, 31000])

    // Anna turns out to have been paid by hand: the draft of 31 000 can no longer be approved. Bertil's still pays what is left.
    await answer(c, correction, bertil, 0)
    await answer(c, correction, anna, 30000)
    expect(await paymentsOf()).toEqual(
      expect.arrayContaining([
        { employee_id: c.annaId, amount: 31000, status: 'cancelled', cancelled_by: c.userId },
        { employee_id: c.bertilId, amount: 31000, status: 'draft', cancelled_by: null },
      ]),
    )
    const cancelledFrom = async () => {
      const { rows } = await getPool().query(
        `SELECT o.employee_id, e.from_status, e.to_status, e.actor_user_id, e.detail FROM public.payment_order_events e JOIN public.payment_orders o ON o.id = e.payment_order_id
          WHERE o.salary_run_id = $1 AND e.event_type = 'cancelled' ORDER BY e.occurred_at`,
        [correction],
      )
      return rows
    }
    const gone = { to_status: 'cancelled', actor_user_id: c.userId, detail: { reason: 'earlier_pay_answered' } }
    expect(await cancelledFrom()).toEqual([{ ...gone, employee_id: c.annaId, from_status: 'draft' }])

    // An approved one could be signed as it stands, so it goes too.
    const again = await createOrders(c, correction)
    expect(again.orders!.map((o) => Number(o.amount)).sort()).toEqual([1000, 31000])
    const idOf = Object.fromEntries(again.orders!.map((o) => [o.employee_id as string, o.id as string]))
    for (const id of Object.values(idOf)) await setStatus(id, 'approved')
    await answer(c, correction, anna, 12000)
    expect((await cancelledFrom()).at(-1)).toEqual({ ...gone, employee_id: c.annaId, from_status: 'approved' })
    // One the bank has taken stands: only the bank can end it.
    await setStatus(idOf[c.bertilId]!, 'submitted', AT_BANK)
    await setStatus(idOf[c.bertilId]!, 'accepted', `, provider_status = 'ACSP'`)
    expect(await answer(c, correction, bertil, 5000)).toEqual({ ok: true })
    expect((await paymentsOf()).filter((o) => !['cancelled', 'draft'].includes(o.status))).toEqual([{ employee_id: c.bertilId, amount: 31000, status: 'accepted', cancelled_by: null }])
  })

  it('takes no answer about somebody while a payment of the correction to them waits for a BankID: it would be signed as it is, or come back so', async () => {
    const { c, anna, bertil, correction } = await refused()
    await answer(c, correction, [anna, bertil], 0)
    const { orders } = await createOrders(c, correction)
    const annas = orders!.find((o) => o.employee_id === c.annaId)!.id as string
    await setStatus(annas, 'approved')
    for (const status of ['submitted', 'awaiting_signature']) {
      await setStatus(annas, status, AT_BANK)
      expect(await answer(c, correction, anna, 30000)).toEqual({ ok: false, code: 'in_signing' })
    }
    expect((await answersOf(anna)).map(({ detail }) => detail.amount)).toEqual([0])
    // It holds up nobody else's.
    expect(await answer(c, correction, bertil, 30000)).toEqual({ ok: true })

    // Not signed, it comes back and can go.
    const { rows } = await getPool().query(`SELECT public.release_payment_order($1, $2, NULL, $3, 'CANC', 'SIGNING_STOPPED') AS result`, [c.companyId, annas, `pay-${annas}`])
    expect(rows[0].result).toEqual({ ok: true, status: 'approved' })
    expect(await answer(c, correction, anna, 30000)).toEqual({ ok: true })
    const { rows: after } = await getPool().query(`SELECT status FROM public.payment_orders WHERE id = $1`, [annas])
    expect(after).toEqual([{ status: 'cancelled' }])
  })

  it('waits for a payment that is being taken to its BankID, and is then not taken', async () => {
    const { c, anna, bertil, correction } = await refused()
    await answer(c, correction, [anna, bertil], 0)
    const { orders } = await createOrders(c, correction)
    const annas = orders!.find((o) => o.employee_id === c.annaId)!.id as string
    await setStatus(annas, 'approved')
    const signing = await getPool().connect()
    const answering = await getPool().connect()
    try {
      await signing.query('BEGIN')
      await signing.query(`UPDATE public.payment_orders SET status = 'submitted' ${AT_BANK} WHERE id = $1`, [annas])
      const { rows } = await answering.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const answered = answer(c, correction, anna, 30000, { db: answering })
      await waitUntilBlockedOnLock(rows[0]!.pid)
      await signing.query('COMMIT')
      expect(await answered).toEqual({ ok: false, code: 'in_signing' })
    } finally {
      await signing.query('ROLLBACK')
      signing.release()
      answering.release()
    }
  })

  it('takes no answer on what has changed since the person saw it: another answer, or a payment file', async () => {
    const { c, anna, correction } = await refused()
    const before = await seen(correction, [anna])
    expect(await answer(c, correction, anna, 30000)).toEqual({ ok: true })
    const answeredSince = { ok: false, code: 'changed' }
    expect(await answer(c, correction, anna, 0, { saw: before })).toEqual(answeredSince)
    const beforeTheFile = await seen(correction, [anna])
    await getPool().query(`UPDATE public.salary_runs SET payment_file_generated_at = now() WHERE id = $1`, [correction])
    expect(await answer(c, correction, anna, 0, { saw: beforeTheFile })).toEqual(answeredSince)
    expect((await answersOf(anna)).map(({ detail }) => detail.amount)).toEqual([30000])
    expect(await answer(c, correction, anna, 0)).toEqual({ ok: true })

    // What was said on the correction before is no answer on this one.
    await corrected(correction)
    const second = await insertRun(c, 'approved', { [c.annaId]: { net: 32000, tax: 9000 } }, correction)
    expect(await answer(c, second, anna, 0, { saw: { file_made_at: null, answered_at: null } })).toEqual({ ok: true })
  })

  it('takes no answer on a correction that has been corrected: the one that corrects it asks', async () => {
    const { c, anna, correction } = await refused()
    await corrected(correction)
    expect(await answer(c, correction, anna, 0)).toEqual({ ok: false, code: 'run_corrected' })
    expect(await answersOf(anna)).toEqual([])
  })

  it('writes nothing about a payment that is not over, nor for a run it does not know or an amount that is none', async () => {
    const c = await seed()
    const original = await insertRun(c, 'approved', { [c.annaId]: { net: 30000, tax: 9000 } })
    const orderId = (await payThroughBank(c, original, { [c.annaId]: 'accepted' }))[c.annaId]!
    await corrected(original)
    const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 31000, tax: 9000 } }, original)
    await answer(c, correction, orderId, 0)
    expect(await answersOf(orderId)).toEqual([])
    expect(await answer(c, randomUUID(), orderId, 0)).toEqual({ ok: false, code: 'run_not_found' })
    for (const amount of [-1, 0.001, null]) expect(await answer(c, correction, orderId, amount)).toMatchObject({ ok: false, code: 'invalid_payload' })
    expect(await answer(c, correction, [], 0)).toMatchObject({ ok: false, code: 'invalid_payload' })
  })

  describe('about an employee no bank payment was made to', () => {
    /** A run nobody was paid through the bank, and the correction that raises Anna and Bertil to 31 000. */
    async function unpaid() {
      const c = await seed()
      const original = await insertRun(c, 'corrected', { [c.annaId]: { net: 30000, tax: 9000 }, [c.bertilId]: { net: 30000, tax: 9000 } })
      const correction = await insertRun(c, 'approved', { [c.annaId]: { net: 31000, tax: 9000 }, [c.bertilId]: { net: 31000, tax: 9000 } }, original)
      const say = (employees: string | string[], amount: number, saw?: Awaited<ReturnType<typeof seen>>) => answer(c, correction, employees, amount, { of: 'employee_id', saw })
      const said = async () => {
        const { rows } = await getPool().query(
          `SELECT payment_order_id, batch_id, actor_user_id, detail FROM public.payment_order_events
            WHERE company_id = $1 AND event_type = 'earlier_pay_answered' ORDER BY occurred_at`,
          [c.companyId],
        )
        return rows
      }
      return { c, correction, say, said }
    }

    it('keeps who said what of whom, and takes no answer that is behind another', async () => {
      const { c, correction, say, said } = await unpaid()
      const before = await seen(correction, [c.annaId])
      expect(await say(c.annaId, 0)).toEqual({ ok: true })
      expect(await say(c.annaId, 30000, before)).toEqual({ ok: false, code: 'changed' })
      expect(await say(c.annaId, 12500.5)).toEqual({ ok: true })
      const about = { payment_order_id: null, batch_id: null, actor_user_id: c.userId }
      expect(await said()).toEqual([0, 12500.5].map((amount) => ({ ...about, detail: { salary_run_id: correction, employee_id: c.annaId, amount } })))
      // It is of her alone.
      const after = await payables(c, correction)
      expect([c.annaId, c.bertilId].map((id) => after[id]!.payable)).toEqual(['18499.50', null])
    })

    it('takes away the payment that pays by an older answer, and waits for one that waits for a BankID', async () => {
      const { c, correction, say } = await unpaid()
      await say([c.annaId, c.bertilId], 0)
      const { orders } = await createOrders(c, correction)
      expect(orders!.map((o) => Number(o.amount))).toEqual([31000, 31000])
      await say(c.annaId, 30000)
      const { rows } = await getPool().query(`SELECT employee_id, status FROM public.payment_orders WHERE salary_run_id = $1`, [correction])
      expect(Object.fromEntries(rows.map((o) => [o.employee_id, o.status]))).toEqual({ [c.annaId]: 'cancelled', [c.bertilId]: 'draft' })

      const bertils = orders!.find((o) => o.employee_id === c.bertilId)!.id as string
      await setStatus(bertils, 'approved')
      await setStatus(bertils, 'submitted', AT_BANK)
      expect(await say(c.bertilId, 30000)).toEqual({ ok: false, code: 'in_signing' })
      expect(await say(c.annaId, 31000)).toEqual({ ok: true })
    })

    it('writes nothing of another company\'s employee, nor of a payment and an employee at once or neither', async () => {
      const { c, correction, say, said } = await unpaid()
      await say((await seed()).annaId, 0)
      for (const about of [{}, { payment_order_id: randomUUID(), employee_id: c.annaId }]) {
        const { rows } = await getPool().query(`SELECT public.answer_earlier_salary_pay($1, $2, NULL, $3::jsonb, $4) AS result`, [c.companyId, correction, JSON.stringify([{ ...about, answered_at: null, amount: 0 }]), c.userId])
        expect(rows[0].result).toMatchObject({ ok: false, code: 'invalid_payload' })
      }
      expect(await said()).toEqual([])
    })

    it('is the only event that is about neither a payment nor a signing', async () => {
      const { c, correction } = await unpaid()
      const insert = (type: string, detail: Record<string, string>) =>
        getPool().query(`INSERT INTO public.payment_order_events (company_id, event_type, detail) VALUES ($1, $2, $3::jsonb)`, [c.companyId, type, JSON.stringify(detail)])
      const detail = { salary_run_id: correction, employee_id: c.annaId }
      const refused = { code: '23514', constraint: 'payment_order_events_subject' }
      await expect(insert('approved', detail)).rejects.toMatchObject(refused)
      await expect(insert('earlier_pay_answered', { salary_run_id: correction })).rejects.toMatchObject(refused)
      await insert('earlier_pay_answered', detail)
    })
  })

  it('refuses a viewer, a non-member and any browser session; EXECUTE is the service role\'s alone', async () => {
    const { c, anna, correction } = await refused()
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: c.companyId, userId: viewer, role: 'viewer' })
    await expect(answer(c, correction, anna, 0, { userId: viewer })).rejects.toThrow(/no write role/)
    await expect(answer(c, correction, anna, 0, { userId: await insertAuthUser() })).rejects.toThrow(/no write role/)
    await expect(
      withUserContext(c.userId, (client) =>
        client.query(`SELECT public.answer_earlier_salary_pay($1, $2, NULL, $3::jsonb)`, [c.companyId, correction, JSON.stringify([{ payment_order_id: anna, amount: 0 }])]),
      ),
    ).rejects.toThrow(/permission denied for function/)
    expect(await answersOf(anna)).toEqual([])
  })

  it('leaves no payment file that pays by an older answer: one is archived only when it pays what is left', async () => {
    const { c, anna, bertil, correction } = await refused()
    await answer(c, correction, anna, 0)
    // Nobody has said how much Bertil has got.
    await expect(archiveFile(c, correction, 31000)).rejects.toMatchObject(FILE_REFUSED.payableChanged)
    await answer(c, correction, bertil, 40000)
    await archiveFile(c, correction, 31000)
    // Worked out before this answer.
    await answer(c, correction, anna, 30000)
    await expect(archiveFile(c, correction, 31000)).rejects.toMatchObject(FILE_REFUSED.payableChanged)
    await archiveFile(c, correction, 1000)
    // An ordinary run's file is its own to work out.
    const other = await seed()
    await archiveFile(other, await insertRun(other, 'approved', { [other.annaId]: { net: 31000, tax: 9000 } }), 12)
  })

  it('keeps no payment file beside bank payments prepared at the same moment', async () => {
    const c = await seed()
    const run = await insertRun(c, 'approved', { [c.annaId]: { net: 30000, tax: 9000 } })
    const preparing = await getPool().connect()
    const filing = await getPool().connect()
    try {
      await preparing.query('BEGIN')
      expect(await createOrders(c, run, false, preparing)).toMatchObject({ ok: true })
      const { rows } = await filing.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const refused = expect(archiveFile(c, run, 30000, filing)).rejects.toMatchObject(FILE_REFUSED.paidThroughBank)
      await waitUntilBlockedOnLock(rows[0]!.pid)
      await preparing.query('COMMIT')
      await refused
    } finally {
      await preparing.query('ROLLBACK')
      preparing.release()
      filing.release()
    }
  })
})
