import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompanyMember,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from './fixtures'

// pg-real coverage for 20261207003000_employee_absence_logins: an employee
// with a login of their own is never a company member, so their session
// reads nothing of the company (their own employee row and requests
// included: the server reads those for them), writes nothing, and passes no
// membership check. Members read the new tables; writers decide a pending
// request as themselves, once.

interface Seed {
  companyId: string
  otherCompanyId: string
  owner: string
  member: string
  viewer: string
  otherOwner: string
  employeeUser: string
  colleagueUser: string
  invitedUser: string
  employeeId: string
  colleagueId: string
  otherEmployeeId: string
  loginId: string
  colleagueLoginId: string
  requestId: string
  colleagueRequestId: string
  otherRequestId: string
}

let seed: Seed

/** Tables the employee must read nothing of, in either company. */
const DENIED_TABLES = [
  'journal_entries',
  'invoices',
  'customers',
  'employees',
  'salary_runs',
  'salary_absence_days',
  'employee_absence_requests',
  'employee_logins',
  'company_members',
] as const

async function countRows(client: PoolClient, table: string, companyId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.${table} WHERE company_id = $1`,
    [companyId],
  )
  return rows[0].n
}

/** Run one statement as the user, expecting it to fail, without aborting the transaction. */
async function expectRefused(client: PoolClient, sql: string, params: unknown[]): Promise<string> {
  await client.query('SAVEPOINT refused')
  try {
    await client.query(sql, params)
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT refused')
    return (err as Error).message
  }
  await client.query('ROLLBACK TO SAVEPOINT refused')
  throw new Error(`expected the statement to be refused: ${sql}`)
}

async function insertEmployee(companyId: string, createdBy: string, firstName: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start, monthly_salary, email)
     VALUES ($1, $2, $3, $4, 'Anställd', $6, '0000', '2026-01-01', 30000, $5)`,
    [id, companyId, createdBy, firstName, `${firstName.toLowerCase()}-${id}@test.invalid`, `enc-payload-${id}`],
  )
  return id
}

async function insertLogin(params: {
  companyId: string
  employeeId: string
  invitedBy: string
  userId: string | null
}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employee_logins
       (id, company_id, employee_id, email, user_id, invited_by, token_hash, token_expires_at, accepted_at)
     VALUES ($1, $2, $3, $4, $5::uuid, $6,
             CASE WHEN $5::uuid IS NULL THEN $7 END,
             CASE WHEN $5::uuid IS NULL THEN now() + interval '1 day' END,
             CASE WHEN $5::uuid IS NULL THEN NULL ELSE now() END)`,
    [id, params.companyId, params.employeeId, `login-${id}@test.invalid`, params.userId, params.invitedBy, 'ab'.repeat(32)],
  )
  return id
}

async function insertRequest(params: {
  companyId: string
  employeeId: string
  loginId: string
  requestedBy: string
  /** Left out: a whole scheduled day. */
  hoursPerDay?: number
  /** Left out: a Tuesday, the day after date_from. */
  dateTo?: string
}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employee_absence_requests
       (id, company_id, employee_id, login_id, requested_by, date_from, date_to, absence_type, hours_per_day)
     VALUES ($1, $2, $3, $4, $5, '2026-11-02', $6, 'sick', $7)`,
    [
      id,
      params.companyId,
      params.employeeId,
      params.loginId,
      params.requestedBy,
      params.dateTo ?? '2026-11-03',
      params.hoursPerDay ?? null,
    ],
  )
  return id
}

beforeAll(async () => {
  const pool = getPool()
  const { userId: owner, companyId, fiscalPeriodId } = await seedCompany()
  const { userId: otherOwner, companyId: otherCompanyId } = await seedCompany()

  const member = await insertAuthUser()
  const viewer = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: member, role: 'member' })
  await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
  for (const user of [owner, member, viewer]) await setActiveCompany(user, companyId)
  await setActiveCompany(otherOwner, otherCompanyId)

  const employeeUser = await insertAuthUser()
  const colleagueUser = await insertAuthUser()
  const invitedUser = await insertAuthUser()

  // The books, invoicing and payroll of the company.
  await insertPostedJournalEntry({ userId: owner, companyId, fiscalPeriodId })
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [customerId, owner, companyId],
  )
  await pool.query(
    `INSERT INTO public.invoices (user_id, company_id, customer_id, invoice_date, due_date, currency)
     VALUES ($1, $2, $3, '2026-10-01', '2026-10-31', 'SEK')`,
    [owner, companyId, customerId],
  )
  await pool.query(
    `INSERT INTO public.salary_runs (company_id, user_id, period_year, period_month, payment_date)
     VALUES ($1, $2, 2026, 9, '2026-09-25')`,
    [companyId, owner],
  )

  const employeeId = await insertEmployee(companyId, owner, 'Anna')
  const colleagueId = await insertEmployee(companyId, owner, 'Bo')
  const invitedId = await insertEmployee(companyId, owner, 'Cia')
  const otherEmployeeId = await insertEmployee(otherCompanyId, otherOwner, 'Dan')

  for (const id of [employeeId, colleagueId]) {
    await pool.query(
      `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
       VALUES ($1, $2, '2026-10-05', 'sick', 8)`,
      [companyId, id],
    )
  }

  const loginId = await insertLogin({ companyId, employeeId, invitedBy: owner, userId: employeeUser })
  const colleagueLoginId = await insertLogin({ companyId, employeeId: colleagueId, invitedBy: owner, userId: colleagueUser })
  await insertLogin({ companyId, employeeId: invitedId, invitedBy: owner, userId: null })
  // The same person also works for the other company.
  const otherLoginId = await insertLogin({
    companyId: otherCompanyId,
    employeeId: otherEmployeeId,
    invitedBy: otherOwner,
    userId: employeeUser,
  })

  const requestId = await insertRequest({ companyId, employeeId, loginId, requestedBy: employeeUser })
  const colleagueRequestId = await insertRequest({
    companyId,
    employeeId: colleagueId,
    loginId: colleagueLoginId,
    requestedBy: colleagueUser,
  })
  const otherRequestId = await insertRequest({
    companyId: otherCompanyId,
    employeeId: otherEmployeeId,
    loginId: otherLoginId,
    requestedBy: employeeUser,
  })

  seed = {
    companyId,
    otherCompanyId,
    owner,
    member,
    viewer,
    otherOwner,
    employeeUser,
    colleagueUser,
    invitedUser,
    employeeId,
    colleagueId,
    otherEmployeeId,
    loginId,
    colleagueLoginId,
    requestId,
    colleagueRequestId,
    otherRequestId,
  }
})

describe('employee absence logins (pg)', () => {
  it('the owner sees every seeded row, so the zero counts below are real', async () => {
    const counts = await withUserContext(seed.owner, async (client) => {
      const out: Record<string, number> = {}
      for (const table of DENIED_TABLES) out[table] = await countRows(client, table, seed.companyId)
      return out
    })
    for (const table of DENIED_TABLES) expect(counts[table], table).toBeGreaterThan(0)
  })

  it('the employee reads nothing of either company, their own rows included', async () => {
    const counts = await withUserContext(seed.employeeUser, async (client) => {
      const out: Record<string, number> = {}
      for (const table of DENIED_TABLES) {
        out[`${table}@company`] = await countRows(client, table, seed.companyId)
        out[`${table}@other`] = await countRows(client, table, seed.otherCompanyId)
      }
      const own = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.employees WHERE id = $1`,
        [seed.employeeId],
      )
      out.ownEmployeeRow = own.rows[0].n
      const companies = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.companies WHERE id = ANY($1::uuid[])`,
        [[seed.companyId, seed.otherCompanyId]],
      )
      out.companies = companies.rows[0].n
      return out
    })
    for (const [key, n] of Object.entries(counts)) expect(n, key).toBe(0)
  })

  it('the employee writes nothing and passes no membership check', async () => {
    const messages = await withUserContext(seed.employeeUser, async (client) => [
      await expectRefused(
        client,
        `INSERT INTO public.employee_absence_requests
           (company_id, employee_id, login_id, requested_by, date_from, date_to, absence_type)
         VALUES ($1, $2, $3, $4, '2026-11-10', '2026-11-10', 'sick')`,
        [seed.companyId, seed.employeeId, seed.loginId, seed.employeeUser],
      ),
      await expectRefused(
        client,
        `INSERT INTO public.employee_logins (company_id, employee_id, email, invited_by)
         VALUES ($1, $2, 'self@test.invalid', $3)`,
        [seed.companyId, seed.colleagueId, seed.employeeUser],
      ),
      await expectRefused(client, `UPDATE public.employee_logins SET revoked_at = now() WHERE id = $1`, [
        seed.colleagueLoginId,
      ]),
      await expectRefused(
        client,
        `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
         VALUES ($1, $2, '2026-11-11', 'sick', 8)`,
        [seed.companyId, seed.employeeId],
      ),
      // A definer function whose membership check names no role: a
      // membership row of any role would pass it.
      await expectRefused(client, `SELECT public.generate_delivery_note_number($1)`, [seed.companyId]),
    ])
    for (const message of messages) {
      expect(message).toMatch(/permission denied|row-level security|not a member|unauthorized/i)
    }

    // No session holds UPDATE on the requests, nor the decision function.
    const decided = await withUserContext(seed.employeeUser, async (client) => [
      await expectRefused(
        client,
        `UPDATE public.employee_absence_requests
            SET status = 'approved', decided_by = $2, decided_at = now()
          WHERE id = $1`,
        [seed.requestId, seed.employeeUser],
      ),
      await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`,
        [seed.companyId, seed.requestId, seed.employeeUser],
      ),
    ])
    for (const message of decided) expect(message).toMatch(/permission denied/i)
  })

  it('caller_has_employee_login answers for the caller only, and only for an accepted live link', async () => {
    const ask = (user: string) =>
      withUserContext(user, async (client) => {
        const { rows } = await client.query<{ ok: boolean }>(`SELECT public.caller_has_employee_login() AS ok`)
        return rows[0].ok
      })
    expect(await ask(seed.employeeUser)).toBe(true)
    expect(await ask(seed.invitedUser)).toBe(false)
    expect(await ask(seed.owner)).toBe(false)

    await getPool().query(
      `UPDATE public.employee_logins SET revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [seed.colleagueLoginId, seed.owner],
    )
    expect(await ask(seed.colleagueUser)).toBe(false)
  })

  it('members read both tables of their own company and nothing of another', async () => {
    const own = await withUserContext(seed.viewer, async (client) => ({
      logins: await countRows(client, 'employee_logins', seed.companyId),
      requests: await countRows(client, 'employee_absence_requests', seed.companyId),
    }))
    expect(own.logins).toBe(3)
    expect(own.requests).toBe(2)

    const other = await withUserContext(seed.otherOwner, async (client) => {
      const out: Record<string, number> = {}
      for (const table of DENIED_TABLES) out[table] = await countRows(client, table, seed.companyId)
      return out
    })
    for (const [table, n] of Object.entries(other)) expect(n, table).toBe(0)
  })

  it('no member session decides a request: no UPDATE, no decision function', async () => {
    for (const user of [seed.member, seed.owner, seed.viewer]) {
      const messages = await withUserContext(user, async (client) => [
        await expectRefused(
          client,
          `UPDATE public.employee_absence_requests
              SET status = 'approved', decided_by = $2, decided_at = now()
            WHERE id = $1`,
          [seed.requestId, user],
        ),
        await expectRefused(
          client,
          `SELECT public.decide_employee_absence_request($1, $2, $3, 'reject')`,
          [seed.companyId, seed.requestId, user],
        ),
      ])
      for (const message of messages) expect(message).toMatch(/permission denied/i)
    }
  })

  it('a request is bound to the link, employee and company it was made through', async () => {
    const message = await runAsServiceRole(async (client) =>
      expectRefused(
        client,
        `INSERT INTO public.employee_absence_requests
           (company_id, employee_id, login_id, requested_by, date_from, date_to, absence_type)
         VALUES ($1, $2, $3, $4, '2026-11-10', '2026-11-10', 'sick')`,
        [seed.companyId, seed.colleagueId, seed.loginId, seed.employeeUser],
      ),
    )
    expect(message).toMatch(/foreign key/i)
  })

  it('the service role withdraws a pending request; a decided one stays decided', async () => {
    const result = await runAsServiceRole(async (client) => {
      const withdrawn = await client.query(
        `UPDATE public.employee_absence_requests SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [seed.colleagueRequestId],
      )
      const decided = await expectRefused(
        client,
        `UPDATE public.employee_absence_requests SET status = 'pending' WHERE id = $1`,
        [seed.colleagueRequestId],
      )
      return { withdrawn: withdrawn.rowCount, decided }
    })
    expect(result.withdrawn).toBe(1)
    expect(result.decided).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DECIDED/)
  })

  // ── Deciding: decide_employee_absence_request, server only, under a lock ──

  async function freshRequest(reported: { hoursPerDay?: number; dateTo?: string } = {}): Promise<string> {
    return insertRequest({
      companyId: seed.companyId,
      employeeId: seed.employeeId,
      loginId: seed.loginId,
      requestedBy: seed.employeeUser,
      ...reported,
    })
  }

  async function statusOf(id: string): Promise<{ status: string; decided_by: string | null; decided_at: string | null }> {
    const { rows } = await getPool().query<{ status: string; decided_by: string | null; decided_at: string | null }>(
      `SELECT status, decided_by, decided_at::text FROM public.employee_absence_requests WHERE id = $1`,
      [id],
    )
    return rows[0]
  }

  async function decide(
    client: PoolClient,
    args: { request: string; actor: string; action: string; claimedAt?: string | null; company?: string },
  ): Promise<{ status: string; decided_at: string; took_over: boolean }> {
    const { rows } = await client.query<{ result: { status: string; decided_at: string; took_over: boolean } }>(
      `SELECT public.decide_employee_absence_request($1, $2, $3, $4, $5::timestamptz) AS result`,
      [args.company ?? seed.companyId, args.request, args.actor, args.action, args.claimedAt ?? null],
    )
    return rows[0].result
  }

  it('approves in two steps around the days, as the person deciding, and only once', async () => {
    const id = await freshRequest()
    const result = await runAsServiceRole(async (client) => {
      const claimed = await decide(client, { request: id, actor: seed.member, action: 'claim' })
      const wrongClaim = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'approve', now())`,
        [seed.companyId, id, seed.member],
      )
      const someoneElse = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'approve', $4::timestamptz)`,
        [seed.companyId, id, seed.owner, claimed.decided_at],
      )
      const approved = await decide(client, { request: id, actor: seed.member, action: 'approve', claimedAt: claimed.decided_at })
      const again = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'reject')`,
        [seed.companyId, id, seed.owner],
      )
      return { claimed: claimed.status, wrongClaim, someoneElse, approved: approved.status, again }
    })
    expect(result.claimed).toBe('approving')
    expect(result.wrongClaim).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect(result.someoneElse).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect(result.approved).toBe('approved')
    expect(result.again).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DECIDED/)
    expect(await statusOf(id)).toMatchObject({ status: 'approved', decided_by: seed.member })
  })

  it('race: a withdraw or a reject never reaches a request being approved', async () => {
    const id = await freshRequest()
    const outcome = await runAsServiceRole(async (client) => {
      await decide(client, { request: id, actor: seed.member, action: 'claim' })
      // The employee's withdraw (the server's conditional update) finds nothing pending.
      const withdrawn = await client.query(
        `UPDATE public.employee_absence_requests SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [id],
      )
      const rejected = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'reject')`,
        [seed.companyId, id, seed.owner],
      )
      const secondClaim = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`,
        [seed.companyId, id, seed.owner],
      )
      return { withdrawn: withdrawn.rowCount, rejected, secondClaim }
    })
    expect(outcome.withdrawn).toBe(0)
    expect(outcome.rejected).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect(outcome.secondClaim).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect((await statusOf(id)).status).toBe('approving')
  })

  it('race: once withdrawn or rejected, a request cannot be claimed for approval', async () => {
    const withdrawnId = await freshRequest()
    const rejectedId = await freshRequest()
    const outcome = await runAsServiceRole(async (client) => {
      await client.query(
        `UPDATE public.employee_absence_requests SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [withdrawnId],
      )
      await decide(client, { request: rejectedId, actor: seed.owner, action: 'reject' })
      return [
        await expectRefused(client, `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`, [
          seed.companyId,
          withdrawnId,
          seed.member,
        ]),
        await expectRefused(client, `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`, [
          seed.companyId,
          rejectedId,
          seed.member,
        ]),
      ]
    })
    for (const message of outcome) expect(message).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DECIDED/)
    expect((await statusOf(withdrawnId)).status).toBe('withdrawn')
    expect(await statusOf(rejectedId)).toMatchObject({ status: 'rejected', decided_by: seed.owner })
  })

  it('a released claim waits again; a lapsed claim is taken by the next approver and the old one is refused', async () => {
    const released = await freshRequest()
    await runAsServiceRole(async (client) => {
      const claimed = await decide(client, { request: released, actor: seed.member, action: 'claim' })
      await decide(client, { request: released, actor: seed.member, action: 'release', claimedAt: claimed.decided_at })
    })
    expect(await statusOf(released)).toMatchObject({ status: 'pending', decided_by: null, decided_at: null })

    const lapsed = await freshRequest()
    const first = await runAsServiceRole((client) => decide(client, { request: lapsed, actor: seed.member, action: 'claim' }))
    await getPool().query(
      `UPDATE public.employee_absence_requests SET decided_at = decided_at - interval '3 minutes' WHERE id = $1`,
      [lapsed],
    )
    const outcome = await runAsServiceRole(async (client) => {
      const retaken = await decide(client, { request: lapsed, actor: seed.owner, action: 'claim' })
      const oldApprove = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'approve', $4::timestamptz)`,
        [seed.companyId, lapsed, seed.member, first.decided_at],
      )
      const approved = await decide(client, { request: lapsed, actor: seed.owner, action: 'approve', claimedAt: retaken.decided_at })
      return { oldApprove, approved: approved.status }
    })
    expect(outcome.oldApprove).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect(outcome.approved).toBe('approved')
  })

  // 20261207140000: the lapsed claim may have registered the days, so the
  // claim that takes it over is never released back to pending.
  it('a claim that takes over a lapsed one says so, and is never released, rejected or withdrawn', async () => {
    const id = await freshRequest()
    const lapse = () =>
      getPool().query(
        `UPDATE public.employee_absence_requests SET decided_at = decided_at - interval '3 minutes' WHERE id = $1`,
        [id],
      )
    const takenOverAt = async () =>
      (
        await getPool().query<{ taken_over_at: string | null }>(
          `SELECT taken_over_at::text FROM public.employee_absence_requests WHERE id = $1`,
          [id],
        )
      ).rows[0].taken_over_at

    const first = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'claim' }))
    await lapse()
    const outcome = await runAsServiceRole(async (client) => {
      const retaken = await decide(client, { request: id, actor: seed.owner, action: 'claim' })
      const release = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'release', $4::timestamptz)`,
        [seed.companyId, id, seed.owner, retaken.decided_at],
      )
      const reject = await expectRefused(
        client,
        `SELECT public.decide_employee_absence_request($1, $2, $3, 'reject')`,
        [seed.companyId, id, seed.member],
      )
      // The employee's withdraw (the server's conditional update) finds nothing pending.
      const withdrawn = await client.query(
        `UPDATE public.employee_absence_requests SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`,
        [id],
      )
      // Nor does a direct write put it back in pending.
      const pendingAgain = await expectRefused(
        client,
        `UPDATE public.employee_absence_requests SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE id = $1`,
        [id],
      )
      return { retaken, release, reject, withdrawn: withdrawn.rowCount, pendingAgain }
    })
    expect(first).toMatchObject({ status: 'approving', took_over: false })
    expect(outcome.retaken).toMatchObject({ status: 'approving', took_over: true })
    expect(outcome.release).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect(outcome.reject).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect(outcome.withdrawn).toBe(0)
    expect(outcome.pendingAgain).toMatch(/employee_absence_requests_taken_over_kept/)
    expect(await statusOf(id)).toMatchObject({ status: 'approving', decided_by: seed.owner })
    const firstTakeover = await takenOverAt()
    expect(firstTakeover).not.toBeNull()

    // A takeover that lapses too is taken over again, keeps the first
    // takeover's time, and is approved once the days are registered.
    await lapse()
    const approved = await runAsServiceRole(async (client) => {
      const again = await decide(client, { request: id, actor: seed.member, action: 'claim' })
      const done = await decide(client, { request: id, actor: seed.member, action: 'approve', claimedAt: again.decided_at })
      return { tookOver: again.took_over, status: done.status }
    })
    expect(approved).toEqual({ tookOver: true, status: 'approved' })
    expect(await takenOverAt()).toBe(firstTakeover)
    expect(await statusOf(id)).toMatchObject({ status: 'approved', decided_by: seed.member })
  })

  it('a claim of a pending request is no takeover and is still released', async () => {
    const id = await freshRequest()
    const outcome = await runAsServiceRole(async (client) => {
      const claimed = await decide(client, { request: id, actor: seed.member, action: 'claim' })
      const released = await decide(client, { request: id, actor: seed.member, action: 'release', claimedAt: claimed.decided_at })
      return { claimed: claimed.took_over, released }
    })
    expect(outcome.claimed).toBe(false)
    expect(outcome.released).toMatchObject({ status: 'pending', took_over: false })
  })

  // 20261207170000: a taken-over report none of whose days is in the
  // calendar can be rejected, once its claim has lapsed too.
  async function lapseClaim(id: string): Promise<void> {
    await getPool().query(
      `UPDATE public.employee_absence_requests SET decided_at = decided_at - interval '3 minutes' WHERE id = $1`,
      [id],
    )
  }

  async function takenOverRequest(): Promise<string> {
    const id = await freshRequest()
    await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'claim' }))
    await lapseClaim(id)
    const retaken = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.owner, action: 'claim' }))
    expect(retaken.took_over).toBe(true)
    return id
  }

  async function insertAbsenceDay(date: string, type: string): Promise<string> {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
       VALUES ($1, $2, $3, $4, 8) RETURNING id`,
      [seed.companyId, seed.employeeId, date, type],
    )
    return rows[0].id
  }

  const rejectSql = `SELECT public.decide_employee_absence_request($1, $2, $3, 'reject')`

  it('a taken-over report with none of its days in the calendar is rejected once its claim has lapsed', async () => {
    const id = await takenOverRequest()
    // Days that are not the report's: another type in its range, its type outside it.
    const otherDays = [await insertAbsenceDay('2026-11-02', 'study'), await insertAbsenceDay('2026-11-04', 'sick')]
    try {
      const live = await runAsServiceRole((client) => expectRefused(client, rejectSql, [seed.companyId, id, seed.member]))
      expect(live).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)

      await lapseClaim(id)
      const rejected = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'reject' }))
      expect(rejected).toMatchObject({ status: 'rejected', took_over: true })
      expect(await statusOf(id)).toMatchObject({ status: 'rejected', decided_by: seed.member })

      // Rejected is final, as for a pending report.
      const again = await runAsServiceRole((client) => expectRefused(client, rejectSql, [seed.companyId, id, seed.owner]))
      expect(again).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DECIDED/)
    } finally {
      await getPool().query(`DELETE FROM public.salary_absence_days WHERE id = ANY($1::uuid[])`, [otherDays])
    }
  })

  it('a taken-over report with any of its days in the calendar is not rejected', async () => {
    const id = await takenOverRequest()
    await lapseClaim(id)
    const day = await insertAbsenceDay('2026-11-03', 'sick')
    try {
      const refused = await runAsServiceRole((client) => expectRefused(client, rejectSql, [seed.companyId, id, seed.member]))
      expect(refused).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED/)
      expect((await statusOf(id)).status).toBe('approving')
    } finally {
      await getPool().query(`DELETE FROM public.salary_absence_days WHERE id = $1`, [day])
    }
  })

  it('a claim that never took over is not rejected, even lapsed, and the table refuses it directly too', async () => {
    const id = await freshRequest()
    await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'claim' }))
    await lapseClaim(id)
    const outcome = await runAsServiceRole(async (client) => ({
      reject: await expectRefused(client, rejectSql, [seed.companyId, id, seed.owner]),
      direct: await expectRefused(
        client,
        `UPDATE public.employee_absence_requests SET status = 'rejected', decided_by = $2 WHERE id = $1`,
        [id, seed.owner],
      ),
    }))
    expect(outcome.reject).toMatch(/EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS/)
    expect(outcome.direct).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DECIDED/)
    expect((await statusOf(id)).status).toBe('approving')
  })

  it('refuses a person who does not write in the company, another company and a direct caller', async () => {
    const id = await freshRequest()
    const outcome = await runAsServiceRole(async (client) => [
      await expectRefused(client, `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`, [
        seed.companyId,
        id,
        seed.viewer,
      ]),
      await expectRefused(client, `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`, [
        seed.companyId,
        id,
        seed.employeeUser,
      ]),
      await expectRefused(client, `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`, [
        seed.otherCompanyId,
        id,
        seed.otherOwner,
      ]),
    ])
    expect(outcome[0]).toMatch(/FORBIDDEN/)
    expect(outcome[1]).toMatch(/FORBIDDEN/)
    expect(outcome[2]).toMatch(/EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND/)
    expect((await statusOf(id)).status).toBe('pending')

    // Without the service role (a direct database caller), the function refuses too.
    await expect(
      getPool().query(`SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`, [seed.companyId, id, seed.member]),
    ).rejects.toThrow(/FORBIDDEN/)
  })

  it('a writer of the company who reported absence through their own employee login decides none of it', async () => {
    const memberEmployeeId = await insertEmployee(seed.companyId, seed.owner, 'Mia')
    const memberLoginId = await insertLogin({
      companyId: seed.companyId,
      employeeId: memberEmployeeId,
      invitedBy: seed.owner,
      userId: seed.member,
    })
    const own = await insertRequest({
      companyId: seed.companyId,
      employeeId: memberEmployeeId,
      loginId: memberLoginId,
      requestedBy: seed.member,
    })
    const refused = await runAsServiceRole(async (client) => ({
      claim: await expectRefused(client, `SELECT public.decide_employee_absence_request($1, $2, $3, 'claim')`, [
        seed.companyId,
        own,
        seed.member,
      ]),
      reject: await expectRefused(client, rejectSql, [seed.companyId, own, seed.member]),
    }))
    expect(refused.claim).toMatch(/EMPLOYEE_ABSENCE_REQUEST_OWN/)
    expect(refused.reject).toMatch(/EMPLOYEE_ABSENCE_REQUEST_OWN/)
    expect(await statusOf(own)).toMatchObject({ status: 'pending', decided_by: null })

    // Another writer of the company decides it, and the reporter takes no
    // step of that claim either.
    const claimed = await runAsServiceRole((client) => decide(client, { request: own, actor: seed.owner, action: 'claim' }))
    expect(claimed.status).toBe('approving')
    const ownStep = await runAsServiceRole((client) =>
      expectRefused(client, `SELECT public.decide_employee_absence_request($1, $2, $3, 'approve', $4::timestamptz)`, [
        seed.companyId,
        own,
        seed.member,
        claimed.decided_at,
      ]),
    )
    expect(ownStep).toMatch(/EMPLOYEE_ABSENCE_REQUEST_OWN/)
  })

  it("the approval's write of the days goes through only while its claim is the request's", async () => {
    const id = await freshRequest()
    const claimTime = async () =>
      (
        await getPool().query<{ t: string }>(`SELECT decided_at::text AS t FROM public.employee_absence_requests WHERE id = $1`, [
          id,
        ])
      ).rows[0].t
    /**
     * The member's own write of one day, as the approval sends it: on their
     * session, with the claim header PostgREST hands over as request.headers.
     * Rolled back either way.
     */
    const write = (claimedAt: string | null, day: { date?: string; type?: string } = {}) =>
      withUserContext(seed.member, async (client) => {
        if (claimedAt !== null) {
          await client.query(`SELECT set_config('request.headers', $1, true)`, [
            JSON.stringify({ 'x-accounted-absence-claim': `${id} ${claimedAt}` }),
          ])
        }
        await client.query('SAVEPOINT w')
        try {
          await client.query(
            `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
             VALUES ($1, $2, $3, $4, 8)
             ON CONFLICT (employee_id, absence_date, absence_type) DO UPDATE SET hours = EXCLUDED.hours`,
            [seed.companyId, seed.employeeId, day.date ?? '2026-11-03', day.type ?? 'sick'],
          )
          return 'written'
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT w')
          return (err as Error).message
        }
      })

    await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'claim' }))
    const first = await claimTime()
    expect(await write(first)).toBe('written')
    // A day outside the request's range, another type, or not a claim of the request: refused.
    expect(await write(first, { date: '2026-11-04' })).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)
    expect(await write(first, { type: 'vab' })).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)
    expect(await write('2026-01-01 00:00:00+00')).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)

    // The claim lapses: its write, however late, is refused, and still after a colleague takes it over.
    await lapseClaim(id)
    const lapsed = await claimTime()
    expect(await write(lapsed)).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)
    const retaken = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.owner, action: 'claim' }))
    expect(retaken.took_over).toBe(true)
    expect(await write(lapsed)).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)
    const second = await claimTime()
    expect(await write(second)).toBe('written')

    // The takeover lapses too and the request is rejected (none of its days is
    // in the calendar): no claim writes them any more.
    await lapseClaim(id)
    const lapsedAgain = await claimTime()
    const rejected = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'reject' }))
    expect(rejected.status).toBe('rejected')
    expect(await write(lapsedAgain)).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)

    // A write without the header, the calendar's own, is not touched, even
    // when the request's headers do not parse.
    expect(await write(null)).toBe('written')
    const unparsed = await withUserContext(seed.member, async (client) => {
      await client.query(`SELECT set_config('request.headers', 'not json', true)`)
      await client.query(
        `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
         VALUES ($1, $2, '2026-11-05', 'sick', 4)`,
        [seed.companyId, seed.employeeId],
      )
      return 'written'
    })
    expect(unparsed).toBe('written')
  })

  it("a write of the claim holds the request until it ends, and the claim covers only the request's own employee and company", async () => {
    const id = await freshRequest()
    const claimed = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'claim' }))
    const header = JSON.stringify({ 'x-accounted-absence-claim': `${id} ${claimed.decided_at}` })
    const insertDay = `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
                       VALUES ($1, $2, '2026-11-03', 'sick', 8)`

    // The approval's write is under way, its transaction still open: a step a
    // colleague takes on the request meanwhile waits for it (here until its
    // lock timeout), so a reject can never miss a day that write registers.
    const waited = await withUserContext(seed.member, async (client) => {
      await client.query(`SELECT set_config('request.headers', $1, true)`, [header])
      await client.query(insertDay, [seed.companyId, seed.employeeId])
      return runAsServiceRole(async (colleague) => {
        await colleague.query(`SET LOCAL lock_timeout = '200ms'`)
        return expectRefused(colleague, `SELECT public.decide_employee_absence_request($1, $2, $3, 'reject')`, [
          seed.companyId,
          id,
          seed.owner,
        ])
      })
    })
    expect(waited).toMatch(/lock timeout/)

    // The claim names one employee's days in one company: the same day of
    // another employee, or in another company, is refused.
    const refused = await runAsServiceRole(async (client) => {
      await client.query(`SELECT set_config('request.headers', $1, true)`, [header])
      return {
        colleague: await expectRefused(client, insertDay, [seed.companyId, seed.colleagueId]),
        otherCompany: await expectRefused(client, insertDay, [seed.otherCompanyId, seed.employeeId]),
      }
    })
    expect(refused.colleague).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)
    expect(refused.otherCompany).toMatch(/EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST/)
  })

  // 20261211010200: a claim is not released while the reported days are in the
  // calendar: its write went through, and only the answer was lost.
  const releaseSql = `SELECT public.decide_employee_absence_request($1, $2, $3, 'release', $4::timestamptz)`

  type Day = { date: string; type?: string; hours?: number; of?: 'colleague' | 'another company' }
  const MONDAY = '2026-11-02'
  const TUESDAY = '2026-11-03'

  async function registerDays(days: Day[]): Promise<void> {
    for (const day of days) {
      // In another company the person is that company's own employee (seed).
      const [companyId, employeeId] =
        day.of === 'another company'
          ? [seed.otherCompanyId, seed.otherEmployeeId]
          : [seed.companyId, day.of === 'colleague' ? seed.colleagueId : seed.employeeId]
      await getPool().query(
        `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
         VALUES ($1, $2, $3, $4, $5)`,
        [companyId, employeeId, day.date, day.type ?? 'sick', day.hours ?? 8],
      )
    }
  }

  /**
   * A request, for Monday and Tuesday unless given, that the member claims
   * with some days in the calendar before and some after: what the release
   * of the claim answers.
   */
  async function releaseWith(given: {
    reported?: { hoursPerDay?: number; dateTo?: string }
    before?: Day[]
    after?: Day[]
  }): Promise<{ id: string; claimedAt: string; answer: string }> {
    const id = await freshRequest(given.reported)
    await registerDays(given.before ?? [])
    const claimed = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'claim' }))
    await registerDays(given.after ?? [])
    const answer = await runAsServiceRole((client) =>
      decide(client, { request: id, actor: seed.member, action: 'release', claimedAt: claimed.decided_at }),
    ).then(
      (released) => released.status,
      (err: Error) => err.message,
    )
    return { id, claimedAt: claimed.decided_at, answer }
  }

  async function clearDays(): Promise<void> {
    await getPool().query(
      `DELETE FROM public.salary_absence_days
        WHERE employee_id = ANY($1::uuid[]) AND absence_date BETWEEN '2026-11-01' AND '2026-11-30'`,
      [[seed.employeeId, seed.colleagueId, seed.otherEmployeeId]],
    )
  }

  it.each<[string, Parameters<typeof releaseWith>[0]]>([
    ['whole days, written since the claim', { after: [{ date: MONDAY }, { date: TUESDAY }] }],
    [
      'the reported hours, written since the claim',
      { reported: { hoursPerDay: 4 }, after: [{ date: MONDAY, hours: 4 }, { date: TUESDAY, hours: 4 }] },
    ],
    [
      'the reported hours, there before the claim',
      { reported: { hoursPerDay: 4 }, before: [{ date: MONDAY, hours: 4 }, { date: TUESDAY, hours: 4 }] },
    ],
    [
      'every weekday of a range with a weekend in it',
      {
        reported: { dateTo: '2026-11-09' },
        after: ['02', '03', '04', '05', '06', '09'].map((day) => ({ date: `2026-11-${day}` })),
      },
    ],
  ])('a claim is not released with its days in the calendar, and the request is approved: %s', async (_name, given) => {
    try {
      const { id, claimedAt, answer } = await releaseWith(given)
      expect(answer).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED/)
      expect((await statusOf(id)).status).toBe('approving')
      const approved = await runAsServiceRole((client) =>
        decide(client, { request: id, actor: seed.member, action: 'approve', claimedAt }),
      )
      expect(approved.status).toBe('approved')
    } finally {
      await clearDays()
    }
  })

  it.each<[string, Parameters<typeof releaseWith>[0]]>([
    ['none', {}],
    ['only one of them', { after: [{ date: MONDAY }] }],
    ['another type', { after: [{ date: MONDAY, type: 'vab' }, { date: TUESDAY, type: 'vab' }] }],
    ["a colleague's", { after: [{ date: MONDAY, of: 'colleague' }, { date: TUESDAY, of: 'colleague' }] }],
    ["another company's", { after: [{ date: MONDAY, of: 'another company' }, { date: TUESDAY, of: 'another company' }] }],
    ['other hours than reported', { reported: { hoursPerDay: 4 }, after: [{ date: MONDAY, hours: 4 }, { date: TUESDAY }] }],
    // Reported without hours, so the database cannot tell whether these hold a whole day.
    ['days without reported hours, there before the claim', { before: [{ date: MONDAY, hours: 2 }, { date: TUESDAY, hours: 2 }] }],
    ['one of those before it and one since', { before: [{ date: MONDAY }], after: [{ date: TUESDAY }] }],
    [
      'a weekday missing in a longer range',
      { reported: { dateTo: '2026-11-09' }, after: ['02', '03', '04', '05', '06'].map((day) => ({ date: `2026-11-${day}` })) },
    ],
  ])('a claim is released when its days are not in the calendar as reported: %s', async (_name, given) => {
    try {
      const { id, answer } = await releaseWith(given)
      expect(answer).toBe('pending')
      expect(await statusOf(id)).toMatchObject({ status: 'pending', decided_by: null })
    } finally {
      await clearDays()
    }
  })

  it('a write still under way when its claim is released ends first, and the claim is then kept', async () => {
    const id = await freshRequest()
    const claimed = await runAsServiceRole((client) => decide(client, { request: id, actor: seed.member, action: 'claim' }))
    // The approval's own write, on the member's session with the claim named:
    // its transaction is still open when the server gives up on it.
    const write = await getClient()
    try {
      await write.query('BEGIN')
      await write.query(
        `SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true),
                set_config('request.headers', $3, true)`,
        [
          JSON.stringify({ sub: seed.member, role: 'authenticated' }),
          seed.member,
          JSON.stringify({ 'x-accounted-absence-claim': `${id} ${claimed.decided_at}` }),
        ],
      )
      await write.query('SET LOCAL ROLE authenticated')
      await write.query(
        `INSERT INTO public.salary_absence_days (company_id, employee_id, absence_date, absence_type, hours)
         VALUES ($1, $2, $3, 'sick', 8), ($1, $2, $4, 'sick', 8)`,
        [seed.companyId, seed.employeeId, MONDAY, TUESDAY],
      )

      let releasedBy = (_pid: number) => {}
      const pid = new Promise<number>((resolve) => {
        releasedBy = resolve
      })
      const release = runAsServiceRole(async (client) => {
        releasedBy((await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid)
        return expectRefused(client, releaseSql, [seed.companyId, id, seed.member, claimed.decided_at])
      })
      await waitsForLock(await pid)
      await write.query('COMMIT')
      expect(await release).toMatch(/EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED/)
      expect((await statusOf(id)).status).toBe('approving')
    } finally {
      await write.query('ROLLBACK').catch(() => {})
      write.release()
      await clearDays()
    }
  })

  /** Until the session waits for another one's lock. */
  async function waitsForLock(pid: number): Promise<void> {
    for (let i = 0; i < 250; i += 1) {
      const { rows } = await getPool().query<{ wait_event_type: string | null }>(
        `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
        [pid],
      )
      if (rows[0]?.wait_event_type === 'Lock') return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`session ${pid} never waited for a lock`)
  }

  it('an employee made inactive loses the login: the link is revoked and caller_has_employee_login says no', async () => {
    const leaverUser = await insertAuthUser()
    const leaverId = await insertEmployee(seed.companyId, seed.owner, 'Eva')
    const leaverLogin = await insertLogin({ companyId: seed.companyId, employeeId: leaverId, invitedBy: seed.owner, userId: leaverUser })
    const ask = () =>
      withUserContext(leaverUser, async (client) => {
        const { rows } = await client.query<{ ok: boolean }>(`SELECT public.caller_has_employee_login() AS ok`)
        return rows[0].ok
      })
    expect(await ask()).toBe(true)

    // The soft delete every door uses, on a member's own session: the member
    // holds no write on employee_logins, the trigger revokes it all the same.
    const onSession = await withUserContext(seed.member, async (client) => {
      const updated = await client.query(`UPDATE public.employees SET is_active = false WHERE id = $1`, [leaverId])
      const { rows } = await client.query<{ revoked: boolean; revoked_by: string | null }>(
        `SELECT revoked_at IS NOT NULL AS revoked, revoked_by FROM public.employee_logins WHERE id = $1`,
        [leaverLogin],
      )
      return { updated: updated.rowCount, ...rows[0] }
    })
    expect(onSession).toEqual({ updated: 1, revoked: true, revoked_by: seed.member })

    // The same write persisted (the session one rolled back with its test transaction).
    await getPool().query(`UPDATE public.employees SET is_active = false WHERE id = $1`, [leaverId])

    const { rows } = await getPool().query<{ revoked: boolean; token_hash: string | null }>(
      `SELECT revoked_at IS NOT NULL AS revoked, token_hash FROM public.employee_logins WHERE id = $1`,
      [leaverLogin],
    )
    expect(rows[0]).toEqual({ revoked: true, token_hash: null })
    expect(await ask()).toBe(false)
  })
})
