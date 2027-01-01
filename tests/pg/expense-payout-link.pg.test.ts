import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import {
  insertAuthUser,
  insertCashAccount,
  insertCompanyMember,
  insertDraftJournalEntry,
  insertPostedBankJournalEntry,
  insertPostedJournalEntry,
  insertTransaction,
  seedCompany,
  type PostedJournalEntryLine,
} from './fixtures'
import { getClient, getPool, runAsServiceRole } from './setup'

/**
 * Covers 20261228165000_expense_payout_links_booked_verifikat and
 * 20270101113916_expense_claim_paid_by_own_verifikat.
 *
 * Registered utlägg are marked paid by a verifikat that is already booked, and
 * nothing is booked. Which verifikat qualify, that one debit never pays two
 * claims, and that the claims are unpaid again once the verifikat no longer
 * pays them. The door over PostgREST is in
 * tests/tool-pg/expense-payout-link.tool.test.ts.
 */

type Company = Awaited<ReturnType<typeof seedCompany>>

/** Begins a transaction as the signed-in user. */
async function signIn(client: PoolClient, userId: string) {
  await client.query('BEGIN')
  await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: userId, role: 'authenticated' })])
  await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId])
  await client.query('SET LOCAL ROLE authenticated')
}

/** A signed-in user's session that commits: each statement is one the app sends. */
async function asUser<T>(userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await signIn(client, userId)
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function company(): Promise<Company> {
  const c = await seedCompany()
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, name, left(n, 1)::int, atype, nbal, true
       FROM (VALUES
         ('1930', 'Företagskonto',                       'asset',     'debit'),
         ('2820', 'Kortfristiga skulder till anställda', 'liability', 'credit'),
         ('2893', 'Skulder till närstående personer',    'liability', 'credit'),
         ('5410', 'Förbrukningsinventarier',             'expense',   'debit')
       ) AS t(n, name, atype, nbal)`,
    [c.userId, c.companyId],
  )
  return c
}

async function claim(
  c: Company,
  amount: number,
  opts: { liability?: string; name?: string; date?: string; entryId?: string; employeeId?: string } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.expense_claims
       (id, company_id, user_id, claimant_name, description, expense_date, amount_sek, vat_sek, expense_account, liability_account, journal_entry_id,
        employee_id)
     VALUES ($1, $2, $3, $4, 'Kvitto', $5::date, $6, 0, '5410', $7, $8, $9)`,
    [
      id,
      c.companyId,
      c.userId,
      opts.name ?? 'Ägare',
      opts.date ?? '2026-05-20',
      amount,
      opts.liability ?? '2893',
      opts.entryId ?? null,
      opts.employeeId ?? null,
    ],
  )
  return id
}

const debit = (accountNumber: string, amount: number): PostedJournalEntryLine => ({ accountNumber, debitAmount: amount, creditAmount: 0 })
const credit = (accountNumber: string, amount: number): PostedJournalEntryLine => ({ accountNumber, debitAmount: 0, creditAmount: amount })

let voucher = 500

/** The claim's own verifikat: the cost against the debt. */
const receipt = (c: Company, amount: number, liability = '2893') =>
  verifikat(c, 0, { sourceType: 'expense_claim', lines: [debit('5410', amount), credit(liability, amount)] })

/** A repayment booked by hand: the debt against the bank. */
async function verifikat(
  c: Company,
  amount: number,
  opts: { sourceType?: string; sourceId?: string; date?: string; lines?: PostedJournalEntryLine[] } = {},
): Promise<string> {
  return insertPostedJournalEntry({
    userId: c.userId,
    companyId: c.companyId,
    fiscalPeriodId: c.fiscalPeriodId,
    entryDate: opts.date ?? '2026-05-31',
    description: 'Återbetalning',
    voucherNumber: voucher++,
    sourceType: opts.sourceType ?? 'manual',
    sourceId: opts.sourceId,
    lines: opts.lines ?? [debit('2893', amount), credit('1930', amount)],
  })
}

type Answer = {
  ok: boolean
  code?: string
  batch_id?: string
  journal_entry_id?: string
  voucher_number?: number
  entry_date?: string
  claimant_name?: string
  total_sek?: number
  claim_count?: number
  details?: { accounts?: unknown }
}

async function linkOn(client: PoolClient, c: Company, claimIds: string[], entryId: string, dryRun = false): Promise<Answer> {
  const { rows } = await client.query<{ r: Answer }>(
    `SELECT public.${dryRun ? 'expense_payout_link_verdict' : 'link_expense_claims_to_verifikat'}($1, $2::uuid[], $3) AS r`,
    [c.companyId, claimIds, entryId],
  )
  return rows[0]!.r
}

const link = (c: Company, claimIds: string[], entryId: string, opts: { userId?: string; dryRun?: boolean } = {}): Promise<Answer> =>
  asUser(opts.userId ?? c.userId, (client) => linkOn(client, c, claimIds, entryId, opts.dryRun))

/**
 * Does the second while the first is not committed: it must wait for it.
 * `between` commits on its own before the second is asked.
 */
async function overlapping<A, B>(
  c: Company,
  first: (client: PoolClient) => Promise<A>,
  second: (client: PoolClient) => Promise<B>,
  between: () => Promise<void> = async () => {},
): Promise<[A, B]> {
  const one = await getClient()
  const two = await getClient()
  try {
    await signIn(one, c.userId)
    const done = await first(one)
    await between()
    await signIn(two, c.userId)
    const { rows } = await two.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    const waiting = second(two)
    await waitForBlock(rows[0]!.pid)
    await one.query('COMMIT')
    const waited = await waiting
    await two.query('COMMIT')
    return [done, waited]
  } finally {
    for (const client of [one, two]) {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  }
}

async function waitForBlock(pid: number) {
  for (let n = 0; n < 1000; n++) {
    const { rows } = await getPool().query<{ blocked: boolean }>('SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked', [pid])
    if (rows[0]!.blocked) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('the second did not wait for the first')
}

const candidates = (c: Company, claimIds: string[], userId = c.userId) =>
  asUser(userId, async (client) => {
    const { rows } = await client.query<{ journal_entry_id: string; debited_sek: string; total_count: number }>(
      'SELECT * FROM public.expense_payout_link_candidates($1, $2::uuid[])',
      [c.companyId, claimIds],
    )
    return rows
  })

const release = (c: Company, batchId: string, userId = c.userId): Promise<number> =>
  asUser(userId, async (client) => {
    const { rows } = await client.query<{ n: number }>(
      'SELECT public.release_expense_payout_links($1, ARRAY[$2::uuid]) AS n',
      [c.companyId, batchId],
    )
    return rows[0]!.n
  })

async function postAgainst(
  c: Company,
  entryId: string,
  kind: 'storno' | 'correction',
  lines?: PostedJournalEntryLine[],
): Promise<string> {
  const id = randomUUID()
  await asUser(c.userId, async (client) => {
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_series, voucher_number, entry_date, description, source_type, reverses_id, correction_of_id, status)
       SELECT $1, user_id, company_id, fiscal_period_id, voucher_series, 0, entry_date, 'Rättelse', $3,
              CASE WHEN $3 = 'storno' THEN id END, CASE WHEN $3 = 'correction' THEN id END, 'draft'
         FROM public.journal_entries WHERE id = $2`,
      [id, entryId, kind],
    )
    if (lines) {
      for (const [index, line] of lines.entries()) {
        await client.query(
          `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, line.accountNumber, line.debitAmount, line.creditAmount, index],
        )
      }
    } else {
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
         SELECT $1, account_number, credit_amount, debit_amount, sort_order FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
        [id, entryId],
      )
    }
    await client.query('SELECT public.commit_journal_entry($1::uuid, $2::uuid)', [c.companyId, id])
  })
  return id
}

const markReversedOn = (client: PoolClient, entryId: string, stornoId: string) =>
  client.query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [entryId, stornoId])

const markReversed = (c: Company, entryId: string, stornoId: string) =>
  asUser(c.userId, (client) => markReversedOn(client, entryId, stornoId))

/** What reverseEntry writes. */
async function storno(c: Company, entryId: string): Promise<string> {
  const id = await postAgainst(c, entryId, 'storno')
  await markReversed(c, entryId, id)
  return id
}

/** What correctEntry writes, in its order: storno, corrected verifikat, original marked reversed. */
async function correct(c: Company, entryId: string, lines: PostedJournalEntryLine[]): Promise<string> {
  const stornoId = await postAgainst(c, entryId, 'storno')
  const id = await postAgainst(c, entryId, 'correction', lines)
  await markReversed(c, entryId, stornoId)
  return id
}

/** What correctEntry writes for a verifikat in a locked period: the original stays posted. */
async function correctInLaterPeriod(c: Company, entryId: string, lines: PostedJournalEntryLine[]): Promise<string> {
  await postAgainst(c, entryId, 'storno')
  return postAgainst(c, entryId, 'correction', lines)
}

/** Strikes every line of the verifikat and puts these in their place. */
async function correctInline(
  c: Company,
  entryId: string,
  lines: PostedJournalEntryLine[],
  db: Pick<PoolClient, 'query'> = getPool(),
) {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1', [entryId])
  await db.query('SELECT public.correct_entry_lines_inline($1, $2, $3::uuid[], $4::jsonb, $5)', [
    c.companyId,
    entryId,
    rows.map((r) => r.id),
    JSON.stringify(lines.map((l) => ({ account_number: l.accountNumber, debit_amount: l.debitAmount, credit_amount: l.creditAmount }))),
    c.userId,
  ])
}

async function claims(ids: string[]) {
  const { rows } = await getPool().query<{ status: string; payout_batch_id: string | null }>(
    'SELECT status, payout_batch_id FROM public.expense_claims WHERE id = ANY($1::uuid[]) ORDER BY amount_sek',
    [ids],
  )
  return rows
}

async function batches(c: Company) {
  const { rows } = await getPool().query(
    `SELECT id, journal_entry_id, linked_entry, cash_account, liability_account, total_sek::float8 AS total_sek,
            to_char(payout_date, 'YYYY-MM-DD') AS payout_date
       FROM public.expense_payout_batches WHERE company_id = $1 ORDER BY created_at`,
    [c.companyId],
  )
  return rows
}

const entryCount = async (c: Company) =>
  Number((await getPool().query('SELECT count(*) AS n FROM public.journal_entries WHERE company_id = $1', [c.companyId])).rows[0].n)

const OPEN = { status: 'registered', payout_batch_id: null }

describe('linking utlägg to a booked verifikat', () => {
  it('marks the claims paid by a verifikat that repays more than them, and books nothing', async () => {
    const c = await company()
    const ids = [await claim(c, 120), await claim(c, 480)]
    const entryId = await verifikat(c, 0, {
      lines: [debit('2893', 120), debit('2893', 480), debit('2893', 9400), credit('1930', 10000)],
    })
    const before = await entryCount(c)

    const dry = await link(c, ids, entryId, { dryRun: true })
    expect(dry).toMatchObject({ ok: true, total_sek: 600, claim_count: 2 })
    expect(dry).not.toHaveProperty('batch_id')
    expect(await claims(ids)).toEqual([OPEN, OPEN])
    expect(await batches(c)).toEqual([])

    const done = await link(c, ids, entryId)
    expect(done).toMatchObject({
      ok: true,
      journal_entry_id: entryId,
      entry_date: '2026-05-31',
      claimant_name: 'Ägare',
      total_sek: 600,
      claim_count: 2,
    })
    expect(await claims(ids)).toEqual([
      { status: 'paid', payout_batch_id: done.batch_id },
      { status: 'paid', payout_batch_id: done.batch_id },
    ])
    expect(await batches(c)).toEqual([
      {
        id: done.batch_id,
        journal_entry_id: entryId,
        linked_entry: true,
        cash_account: null,
        liability_account: '2893',
        total_sek: 600,
        payout_date: '2026-05-31',
      },
    ])
    expect(await entryCount(c)).toBe(before)
    expect(await link(c, ids, entryId)).toMatchObject({ ok: false, code: 'ALREADY_PAID' })
  })

  it('never lets one debit pay two claims', async () => {
    const c = await company()
    const [first, second, third] = [await claim(c, 300), await claim(c, 200), await claim(c, 0.01)]
    const entryId = await verifikat(c, 500)
    expect((await link(c, [first], entryId)).ok).toBe(true)
    expect((await link(c, [second], entryId)).ok).toBe(true)
    expect(await link(c, [third], entryId)).toMatchObject({
      ok: false,
      code: 'ENTRY_TOO_SMALL',
      details: { accounts: [{ account_number: '2893', claims_sek: 500.01, debited_sek: 500 }] },
    })
  })

  it('counts two links made at the same moment', async () => {
    const c = await company()
    const [first, second] = [await claim(c, 500), await claim(c, 500)]
    const entryId = await verifikat(c, 500)
    const answers = await overlapping(
      c,
      (client) => linkOn(client, c, [first], entryId),
      (client) => linkOn(client, c, [second], entryId),
    )
    expect(answers).toMatchObject([{ ok: true }, { code: 'ENTRY_TOO_SMALL' }])
  })

  it('counts a link made to the verifikat while its rättelse is being linked', async () => {
    const c = await company()
    const [first, second] = [await claim(c, 500), await claim(c, 500)]
    const original = await verifikat(c, 500)
    let corrected = ''
    const answers = await overlapping(
      c,
      (client) => linkOn(client, c, [first], original),
      (client) => linkOn(client, c, [second], corrected),
      async () => {
        corrected = await correctInLaterPeriod(c, original, [debit('2893', 500), credit('1930', 500)])
      },
    )
    expect(answers).toMatchObject([{ ok: true }, { code: 'ENTRY_TOO_SMALL' }])
  })

  it('counts a claim whose debt is being moved to the account another claim is linked on', async () => {
    const c = await company()
    const booked = await receipt(c, 100, '2820')
    const [moved, other] = [await claim(c, 100, { liability: '2820', entryId: booked }), await claim(c, 100)]
    const entryId = await verifikat(c, 0, { lines: [debit('2820', 100), debit('2893', 100), credit('1930', 200)] })
    expect((await link(c, [moved], entryId)).ok).toBe(true)
    const [, answer] = await overlapping(
      c,
      (client) => correctInline(c, booked, [debit('5410', 100), credit('2893', 100)], client),
      (client) => linkOn(client, c, [other], entryId),
    )
    expect(answer.code).toBe('ENTRY_TOO_SMALL')
  })

  it('sees a payout of the same claim that is being booked', async () => {
    const c = await company()
    const id = await claim(c, 100, { entryId: await receipt(c, 100) })
    const entryId = await verifikat(c, 100)
    const [payout, linked] = await overlapping(
      c,
      async (client) => {
        const { rows } = await client.query<{ r: Answer }>(
          `SELECT public.create_expense_payout_batch($1, ARRAY[$2::uuid], '2026-05-31'::date, '1930') AS r`,
          [c.companyId, id],
        )
        return rows[0]!.r
      },
      (client) => linkOn(client, c, [id], entryId),
    )
    expect(payout.ok).toBe(true)
    expect(linked.code).toBe('ALREADY_PAID')
    expect(await batches(c)).toMatchObject([{ linked_entry: false }])
  })

  it('needs the debit on the account each claim is owed on, net of what is credited there', async () => {
    const c = await company()
    const ids = [await claim(c, 100, { liability: '2820' }), await claim(c, 200)]
    const wrongAccount = await verifikat(c, 300)
    expect((await link(c, ids, wrongAccount)).code).toBe('ENTRY_TOO_SMALL')
    const netted = await verifikat(c, 0, {
      lines: [debit('2820', 100), debit('2893', 300), credit('2893', 150), credit('1930', 250)],
    })
    expect(await link(c, ids, netted)).toMatchObject({
      code: 'ENTRY_TOO_SMALL',
      details: { accounts: [{ account_number: '2893', claims_sek: 200, debited_sek: 150 }] },
    })
    const both = await verifikat(c, 0, { lines: [debit('2820', 100), debit('2893', 200), credit('1930', 300)] })
    expect((await link(c, ids, both)).ok).toBe(true)
    expect((await batches(c))[0].liability_account).toBeNull()
  })

  // Before 20261219214500 a rättelse that moved the debt left the claim on the old account.
  it('reads the account the debt is on from the claim\'s own verifikat, in the list, the preview and the link', async () => {
    const c = await company()
    const id = await claim(c, 100, { liability: '2893', entryId: await receipt(c, 100, '2820') })
    const accountOfClaim = async () =>
      (await getPool().query('SELECT liability_account FROM public.expense_claims WHERE id = $1', [id])).rows[0].liability_account
    const stale = await verifikat(c, 100)
    const entryId = await verifikat(c, 0, { lines: [debit('2820', 100), credit('1930', 100)] })
    expect((await candidates(c, [id])).map((r) => r.journal_entry_id)).toEqual([entryId])
    expect((await link(c, [id], stale, { dryRun: true })).code).toBe('ENTRY_TOO_SMALL')
    expect((await link(c, [id], entryId, { dryRun: true })).ok).toBe(true)
    // A refused link writes nothing, the claim's account included.
    expect((await link(c, [id], stale)).code).toBe('ENTRY_TOO_SMALL')
    expect(await accountOfClaim()).toBe('2893')
    expect((await link(c, [id], entryId)).ok).toBe(true)
    expect(await accountOfClaim()).toBe('2820')
    expect((await batches(c))[0].liability_account).toBe('2820')
  })

  it('takes the withdrawal of an enskild firma\'s owner on 2013 for a claim on 2018, not the year-end transfer', async () => {
    const c = await company()
    const id = await claim(c, 100, { liability: '2018' })
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
       SELECT $1, $2, n, name, 2, 'equity', nbal, true
         FROM (VALUES
           ('2010', 'Eget kapital',            'credit'),
           ('2013', 'Övriga egna uttag',       'debit'),
           ('2018', 'Övriga egna insättningar', 'credit')
         ) AS t(n, name, nbal)`,
      [c.userId, c.companyId],
    )
    const transfer = await verifikat(c, 0, { lines: [debit('2018', 100), credit('2010', 100)] })
    expect((await link(c, [id], transfer)).code).toBe('ENTRY_TOO_SMALL')
    const entryId = await verifikat(c, 0, { lines: [debit('2013', 100), credit('1930', 100)] })
    expect((await link(c, [id], entryId)).ok).toBe(true)
  })

  it.each(['inbox_item', 'import'])('takes a verifikat booked as %s', async (sourceType) => {
    const c = await company()
    const id = await claim(c, 100)
    expect((await link(c, [id], await verifikat(c, 100, { sourceType }))).ok).toBe(true)
  })

  it('takes one booked from the bank row', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const transactionId = await insertTransaction({ companyId: c.companyId, userId: c.userId, amount: -100, date: '2026-05-31' })
    const entryId = await insertPostedBankJournalEntry({
      userId: c.userId,
      companyId: c.companyId,
      fiscalPeriodId: c.fiscalPeriodId,
      entryDate: '2026-05-31',
      transactionId,
      lines: [debit('2893', 100), credit('1930', 100)],
    })
    expect((await link(c, [id], entryId)).ok).toBe(true)
  })

  it.each(['opening_balance', 'salary_payment', 'expense_payout', 'year_end'])('refuses one booked as %s', async (sourceType) => {
    const c = await company()
    const id = await claim(c, 100)
    const entryId = await verifikat(c, 100, { sourceType })
    expect((await link(c, [id], entryId)).code).toBe('ENTRY_NOT_ELIGIBLE')
    expect(await candidates(c, [id])).toEqual([])
  })

  it('refuses a storno, a reversed verifikat, a draft and one that is not the company\'s', async () => {
    const c = await company()
    const id = await claim(c, 100)
    expect((await link(c, [id], await storno(c, await receipt(c, 100)))).code).toBe('ENTRY_NOT_ELIGIBLE')

    const reversed = await verifikat(c, 100)
    await storno(c, reversed)
    expect((await link(c, [id], reversed)).code).toBe('ENTRY_NOT_ELIGIBLE')

    // A storno of a verifikat in a locked year leaves the original posted.
    const stillPosted = await verifikat(c, 100)
    await postAgainst(c, stillPosted, 'storno')
    expect((await link(c, [id], stillPosted)).code).toBe('ENTRY_NOT_ELIGIBLE')

    const draft = await insertDraftJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId })
    expect((await link(c, [id], draft)).code).toBe('ENTRY_NOT_ELIGIBLE')

    const other = await company()
    expect((await link(c, [id], await verifikat(other, 100))).code).toBe('ENTRY_NOT_FOUND')
    expect((await link(c, [id], randomUUID())).code).toBe('ENTRY_NOT_FOUND')
    expect(await claims([id])).toEqual([OPEN])
  })

  it('refuses a claim whose own verifikat is reversed: nothing is owed on it', async () => {
    const c = await company()
    const booked = await receipt(c, 100)
    const id = await claim(c, 100, { entryId: booked })
    const entryId = await verifikat(c, 100)
    expect((await link(c, [id], entryId, { dryRun: true })).ok).toBe(true)
    await storno(c, booked)
    expect((await link(c, [id], entryId, { dryRun: true })).code).toBe('CLAIMS_NOT_FOUND')
    expect((await link(c, [id], entryId)).code).toBe('CLAIMS_NOT_FOUND')
    expect(await claims([id])).toEqual([OPEN])
  })

  it('leaves a claim on a payslip, or in a bank payment, to them', async () => {
    const c = await company()
    const employeeId = randomUUID()
    await getPool().query(
      `INSERT INTO public.employees
         (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start, clearing_number, bank_account_number)
       VALUES ($1, $2, $3, 'Anna', 'Andersson', $4, '0000', '2026-01-01', '8327-9', '123 456 789-0')`,
      [employeeId, c.companyId, c.userId, `enc-${employeeId}`],
    )
    const [onPayslip, inPayment] = [await claim(c, 100, { employeeId }), await claim(c, 100, { employeeId })]
    const entryId = await verifikat(c, 200)

    const run = await getPool().query(
      `INSERT INTO public.salary_runs (company_id, user_id, period_year, period_month, payment_date, status)
       VALUES ($1, $2, 2026, 6, '2026-06-25', 'draft') RETURNING id`,
      [c.companyId, c.userId],
    )
    const payslip = await getPool().query(
      `INSERT INTO public.salary_run_employees (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
       VALUES ($1, $2, $3, 100, 30000, 'monthly') RETURNING id`,
      [run.rows[0].id, employeeId, c.companyId],
    )
    await getPool().query(
      `INSERT INTO public.salary_line_items
         (salary_run_employee_id, company_id, item_type, description, amount, is_taxable, is_avgift_basis, is_vacation_basis,
          account_number, source_expense_claim_id)
       VALUES ($1, $2, 'expense_reimbursement', 'Utlägg: Kvitto', 100, false, false, false, '2893', $3)`,
      [payslip.rows[0].id, c.companyId, onPayslip],
    )
    expect((await link(c, [onPayslip], entryId)).code).toBe('ON_PAYSLIP')

    const iban = 'SE4550000000058398257466'
    const cashAccountId = await insertCashAccount({ companyId: c.companyId, ledgerAccount: '1930', iban, source: 'enable_banking' })
    const payment = await getPool().query<{ r: Answer }>(
      `SELECT public.create_expense_payout_payment_order($1, ARRAY[$2::uuid], $3, $4::jsonb, '2026-08-31'::date, 'Utlägg', $5, $6) AS r`,
      [
        c.companyId,
        inPayment,
        cashAccountId,
        JSON.stringify({ iban, bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }),
        randomUUID(),
        c.userId,
      ],
    )
    expect(payment.rows[0]!.r).toMatchObject({ ok: true })
    expect((await link(c, [inPayment], entryId)).code).toBe('IN_BANK_PAYMENT')
    expect(await claims([onPayslip, inPayment])).toEqual([OPEN, OPEN])
  })

  it('takes one person\'s own claims only', async () => {
    const c = await company()
    const other = await company()
    const entryId = await verifikat(c, 1000)
    expect((await link(c, [], entryId)).code).toBe('NO_CLAIMS')
    expect((await link(c, [await claim(c, 1), await claim(c, 1, { name: 'Någon annan' })], entryId)).code).toBe('MIXED_CLAIMANTS')
    expect((await link(c, [await claim(other, 1)], entryId)).code).toBe('CLAIMS_NOT_FOUND')
  })

  it('keeps two companies apart for a person who writes in both', async () => {
    const [a, b] = [await company(), await company()]
    await insertCompanyMember({ userId: a.userId, companyId: b.companyId, role: 'owner' })
    const [claimOfA, claimOfB] = [await claim(a, 100), await claim(b, 100)]
    const [entryOfA, entryOfB] = [await verifikat(a, 100), await verifikat(b, 100)]
    expect((await link(a, [claimOfA], entryOfB)).code).toBe('ENTRY_NOT_FOUND')
    expect((await link(a, [claimOfB], entryOfA)).code).toBe('CLAIMS_NOT_FOUND')
    expect((await link(a, [claimOfA, claimOfB], entryOfA)).code).toBe('CLAIMS_NOT_FOUND')
    expect(await candidates(a, [claimOfB])).toEqual([])

    const { batch_id: batchId } = await link(b, [claimOfB], entryOfB, { userId: a.userId })
    expect(await release(a, batchId!)).toBe(0)
    expect(await claims([claimOfB])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
  })

  it('is closed in an archived company', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const entryId = await verifikat(c, 100)
    await getPool().query('UPDATE public.companies SET archived_at = now() WHERE id = $1', [c.companyId])
    expect((await link(c, [id], entryId)).code).toBe('FORBIDDEN')
    expect((await link(c, [id], entryId, { dryRun: true })).code).toBe('FORBIDDEN')
    expect(await candidates(c, [id])).toEqual([])
  })

  it('lets each role call no more than it uses', async () => {
    const { rows } = await getPool().query<{ proname: string; callers: string[] }>(
      `SELECT p.proname,
              ARRAY(SELECT r FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
                     WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS callers
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.prorettype <> 'trigger'::regtype
          AND (p.proname LIKE 'expense\\_payout\\_link\\_%'
               OR p.proname IN ('link_expense_claims_to_verifikat', 'release_expense_payout_links', 'move_expense_payout_links',
                                'expense_claims_paid_by_own_verifikat'))`,
    )
    expect(Object.fromEntries(rows.map((r) => [r.proname, r.callers]))).toEqual({
      expense_payout_link_caller: [],
      expense_payout_link_chain: [],
      expense_payout_link_shortfall: [],
      expense_payout_link_refusal: [],
      move_expense_payout_links: [],
      expense_payout_link_candidates: ['authenticated'],
      release_expense_payout_links: ['authenticated'],
      expense_payout_link_verdict: ['authenticated', 'service_role'],
      link_expense_claims_to_verifikat: ['authenticated', 'service_role'],
      expense_claims_paid_by_own_verifikat: ['authenticated', 'service_role'],
    })
  })

  it('is the only payout without a bank account', async () => {
    const c = await company()
    const insert = (linked: boolean) =>
      getPool().query(
        `INSERT INTO public.expense_payout_batches (company_id, user_id, claimant_name, payout_date, total_sek, linked_entry)
         VALUES ($1, $2, 'Ägare', '2026-05-31', 100, $3)`,
        [c.companyId, c.userId, linked],
      )
    await expect(insert(false)).rejects.toThrow('expense_payout_batches_cash_account_or_linked')
    await insert(true)
  })

  it('is for those who write in the company', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const entryId = await verifikat(c, 100)
    const [viewer, invoicer, outsider] = [await insertAuthUser(), await insertAuthUser(), await insertAuthUser()]
    await insertCompanyMember({ userId: viewer, companyId: c.companyId, role: 'viewer' })
    await insertCompanyMember({ userId: invoicer, companyId: c.companyId, role: 'invoicer' })
    for (const userId of [viewer, invoicer, outsider]) {
      expect((await link(c, [id], entryId, { userId })).code).toBe('FORBIDDEN')
      expect((await link(c, [id], entryId, { userId, dryRun: true })).code).toBe('FORBIDDEN')
      expect(await candidates(c, [id], userId)).toEqual([])
    }
    // The service role acts for the member it names, and for nobody without one.
    const named = (userId: string | null) =>
      runAsServiceRole(async (client) => {
        const { rows } = await client.query<{ r: Answer }>(
          'SELECT public.link_expense_claims_to_verifikat($1, ARRAY[$2::uuid], $3, $4) AS r',
          [c.companyId, id, entryId, userId],
        )
        return rows[0]!.r
      })
    expect((await named(null)).code).toBe('FORBIDDEN')
    expect((await named(viewer)).code).toBe('FORBIDDEN')
    expect((await named(c.userId)).ok).toBe(true)
  })
})

describe('the verifikat to choose from', () => {
  it('lists those that cover the claims from the first receipt on: the exact amount, then the newest', async () => {
    const c = await company()
    const ids = [await claim(c, 100, { date: '2026-05-20' }), await claim(c, 50, { date: '2026-05-25' })]
    await verifikat(c, 150, { date: '2026-05-19' })
    const exact = await verifikat(c, 150, { date: '2026-05-20' })
    const earlier = await verifikat(c, 800, { date: '2026-06-09' })
    const later = await verifikat(c, 900, { date: '2026-06-10' })
    await verifikat(c, 149, { date: '2026-06-11' })
    await verifikat(c, 0, { date: '2026-06-12', lines: [debit('5410', 150), credit('1930', 150)] })
    expect((await candidates(c, ids)).map((r) => [r.journal_entry_id, Number(r.debited_sek)])).toEqual([
      [exact, 150],
      [later, 900],
      [earlier, 800],
    ])
    expect((await link(c, ids, exact)).ok).toBe(true)
    const next = await claim(c, 10)
    expect((await candidates(c, [next])).map((r) => r.journal_entry_id)).not.toContain(exact)
  })

  it('answers the first 100 and says how many there are', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const oldest = await verifikat(c, 100, { date: '2026-05-21' })
    for (let i = 0; i < 100; i++) await verifikat(c, 100)
    const rows = await candidates(c, [id])
    expect(rows).toHaveLength(100)
    expect(rows[0]!.total_count).toBe(101)
    expect(rows.map((r) => r.journal_entry_id)).not.toContain(oldest)
  })
})

describe('the link follows its verifikat', () => {
  async function linked(amount = 100) {
    const c = await company()
    const id = await claim(c, amount)
    const entryId = await verifikat(c, amount)
    const { batch_id: batchId } = await link(c, [id], entryId)
    return { c, id, entryId, batchId: batchId! }
  }

  it('a storno makes the claims unpaid again', async () => {
    const { c, id, entryId } = await linked()
    await storno(c, entryId)
    expect(await claims([id])).toEqual([OPEN])
    expect(await batches(c)).toEqual([])
  })

  it('a storno made while the claims are being linked lets go of them too', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const entryId = await verifikat(c, 100)
    let stornoId = ''
    const [answer] = await overlapping(
      c,
      (client) => linkOn(client, c, [id], entryId),
      (client) => markReversedOn(client, entryId, stornoId),
      async () => {
        stornoId = await postAgainst(c, entryId, 'storno')
      },
    )
    expect(answer.ok).toBe(true)
    expect(await claims([id])).toEqual([OPEN])
    expect(await batches(c)).toEqual([])
  })

  it('a rättelse that still pays them takes the link along, and a storno of it lets go', async () => {
    const { c, id, entryId, batchId } = await linked()
    const corrected = await correct(c, entryId, [debit('2893', 100), debit('5410', 5), credit('1930', 105)])
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
    expect((await batches(c))[0].journal_entry_id).toBe(corrected)
    await storno(c, corrected)
    expect(await claims([id])).toEqual([OPEN])
  })

  it('a rättelse that no longer pays them lets go', async () => {
    const { c, id, entryId } = await linked()
    const corrected = await correct(c, entryId, [debit('5410', 100), credit('1930', 100)])
    expect(await claims([id])).toEqual([OPEN])
    expect(await batches(c)).toEqual([])
    expect((await link(c, [id], corrected)).code).toBe('ENTRY_TOO_SMALL')
  })

  it('a rättelse that covers only some of them lets the newest link go', async () => {
    const { c, id, entryId, batchId } = await linked()
    const extra = await correct(c, entryId, [debit('2893', 160), credit('1930', 160)])
    const second = await claim(c, 60)
    expect((await link(c, [second], extra)).ok).toBe(true)
    const corrected = await correct(c, extra, [debit('2893', 159), credit('1930', 159)])
    expect(await claims([second, id])).toEqual([OPEN, { status: 'paid', payout_batch_id: batchId }])
    expect(await batches(c)).toMatchObject([{ id: batchId, journal_entry_id: corrected }])
  })

  it('one corrected in a later period keeps its links, and the rättelse counts them', async () => {
    const { c, id, entryId, batchId } = await linked()
    const corrected = await correctInLaterPeriod(c, entryId, [debit('2893', 130), credit('1930', 130)])
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
    expect((await batches(c))[0].journal_entry_id).toBe(entryId)

    const [tooMuch, rest] = [await claim(c, 31), await claim(c, 30)]
    expect(await candidates(c, [tooMuch])).toEqual([])
    expect(await link(c, [tooMuch], corrected)).toMatchObject({
      code: 'ENTRY_TOO_SMALL',
      details: { accounts: [{ account_number: '2893', claims_sek: 131, debited_sek: 130 }] },
    })
    expect((await link(c, [rest], corrected)).ok).toBe(true)

    expect(await release(c, batchId)).toBe(1)
    expect((await link(c, [id], corrected)).ok).toBe(true)
  })

  it('a rättelse of a verifikat can be linked too', async () => {
    const c = await company()
    const id = await claim(c, 100)
    const corrected = await correct(c, await verifikat(c, 90), [debit('2893', 100), credit('1930', 100)])
    expect((await candidates(c, [id])).map((r) => r.journal_entry_id)).toEqual([corrected])
    expect((await link(c, [id], corrected)).ok).toBe(true)
  })

  it('a correction in place keeps the link while the debt is debited, and lets go when it is not', async () => {
    const { c, id, entryId, batchId } = await linked()
    await correctInline(c, entryId, [debit('2893', 60), debit('2893', 40), credit('1930', 100)])
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
    await correctInline(c, entryId, [debit('5410', 100), credit('1930', 100)])
    expect(await claims([id])).toEqual([OPEN])
    expect(await batches(c)).toEqual([])
  })

  it.each(['in place', 'with a new verifikat'])(
    'lets go of the claim whose own verifikat is corrected %s to a debt the verifikat does not debit',
    async (how) => {
      const c = await company()
      const booked = await receipt(c, 100)
      const [moved, stays] = [await claim(c, 100, { entryId: booked }), await claim(c, 150)]
      const entryId = await verifikat(c, 250)
      const { batch_id: batchId } = await link(c, [stays], entryId)
      expect((await link(c, [moved], entryId)).ok).toBe(true)

      const lines = [debit('5410', 100), credit('2820', 100)]
      if (how === 'in place') {
        await correctInline(c, booked, lines)
      } else {
        const corrected = await correct(c, booked, lines)
        await asUser(c.userId, (client) =>
          client.query('UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1', [moved, corrected]),
        )
      }
      expect(await claims([moved, stays])).toEqual([OPEN, { status: 'paid', payout_batch_id: batchId }])
      expect(await batches(c)).toMatchObject([{ id: batchId, journal_entry_id: entryId }])
      // The debit it held pays another claim now.
      expect((await link(c, [await claim(c, 100)], entryId)).ok).toBe(true)
    },
  )

  it('and when the verifikat is being corrected at the same moment', async () => {
    const c = await company()
    const booked = await receipt(c, 100)
    const id = await claim(c, 100, { entryId: booked })
    const entryId = await verifikat(c, 100)
    expect((await link(c, [id], entryId)).ok).toBe(true)
    const moved = await correct(c, booked, [debit('5410', 100), credit('2820', 100)])
    const stornoId = await postAgainst(c, entryId, 'storno')
    await postAgainst(c, entryId, 'correction', [debit('2893', 100), credit('1930', 100)])
    await overlapping(
      c,
      (client) => markReversedOn(client, entryId, stornoId),
      (client) => client.query('UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1', [id, moved]),
    )
    expect(await claims([id])).toEqual([OPEN])
    expect(await batches(c)).toEqual([])
  })

  it('keeps the claim whose debt moves to another account the verifikat debits', async () => {
    const c = await company()
    const booked = await receipt(c, 100)
    const id = await claim(c, 100, { entryId: booked })
    const entryId = await verifikat(c, 0, { lines: [debit('2893', 100), debit('2820', 100), credit('1930', 200)] })
    const { batch_id: batchId } = await link(c, [id], entryId)
    await correctInline(c, booked, [debit('5410', 100), credit('2820', 100)])
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
  })

  it('a date corrected in place is the payout\'s too', async () => {
    const { c, id, entryId, batchId } = await linked()
    await getPool().query(`SELECT public.correct_entry_metadata($1, $2, NULL, '2026-06-02'::date, $3)`, [c.companyId, entryId, c.userId])
    expect(await batches(c)).toMatchObject([{ id: batchId, journal_entry_id: entryId, payout_date: '2026-06-02' }])
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
  })

  it('deleting the verifikat makes the claims unpaid again', async () => {
    const { c, id, entryId } = await linked()
    await asUser(c.userId, (client) => client.query('SELECT public.delete_last_voucher($1::uuid, $2::uuid)', [c.companyId, entryId]))
    expect(await claims([id])).toEqual([OPEN])
    expect(await batches(c)).toEqual([])
  })

  it('the storno deleted again leaves the claims open, to be linked anew', async () => {
    const { c, id, entryId } = await linked()
    // The fixture's verifikat number past the sequence, and the storno is to be the last one.
    await getPool().query(
      `INSERT INTO public.voucher_sequences (company_id, user_id, fiscal_period_id, voucher_series, last_number)
       VALUES ($1, $2, $3, 'A', 100000)`,
      [c.companyId, c.userId, c.fiscalPeriodId],
    )
    const stornoId = await storno(c, entryId)
    await asUser(c.userId, (client) => client.query('SELECT public.delete_last_voucher($1::uuid, $2::uuid)', [c.companyId, stornoId]))
    expect(await claims([id])).toEqual([OPEN])
    expect((await link(c, [id], entryId)).ok).toBe(true)
  })

  it('is taken back by a member, and the verifikat stands', async () => {
    const { c, id, entryId, batchId } = await linked()
    const viewer = await insertAuthUser()
    await insertCompanyMember({ userId: viewer, companyId: c.companyId, role: 'viewer' })
    expect(await release(c, batchId, viewer)).toBe(0)
    expect(await release(c, batchId, await insertAuthUser())).toBe(0)
    expect((await claims([id]))[0]!.status).toBe('paid')

    expect(await release(c, batchId)).toBe(1)
    expect(await claims([id])).toEqual([OPEN])
    expect(await batches(c)).toEqual([])
    const { rows } = await getPool().query('SELECT status FROM public.journal_entries WHERE id = $1', [entryId])
    expect(rows[0].status).toBe('posted')
  })

  it('leaves a payout that booked its own verifikat alone', async () => {
    const c = await company()
    const id = await claim(c, 100, { entryId: await receipt(c, 100) })
    const paid = await asUser(c.userId, async (client) => {
      const { rows } = await client.query<{ r: { ok: boolean; batch_id: string; journal_entry_id: string } }>(
        `SELECT public.create_expense_payout_batch($1, ARRAY[$2::uuid], '2026-05-31'::date, '1930') AS r`,
        [c.companyId, id],
      )
      return rows[0]!.r
    })
    expect(paid.ok).toBe(true)
    expect(await release(c, paid.batch_id)).toBe(0)
    await storno(c, paid.journal_entry_id)
    expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: paid.batch_id }])
    expect(await batches(c)).toMatchObject([{ linked_entry: false, cash_account: '1930' }])
  })
})

describe('a claim its own verifikat pays', () => {
  /** The claim's verifikat gets these lines in one of the ways a person corrects it. Answers the one that then stands. */
  const CORRECTED = {
    'in place': async (c: Company, _claimId: string, entryId: string, lines: PostedJournalEntryLine[]) => {
      await correctInline(c, entryId, lines)
      return entryId
    },
    'with a new verifikat': async (c: Company, claimId: string, entryId: string, lines: PostedJournalEntryLine[]) => {
      const corrected = await correct(c, entryId, lines)
      await asUser(c.userId, (client) =>
        client.query('UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1', [claimId, corrected]),
      )
      return corrected
    },
    // The claim goes on naming the original, which stays posted.
    'in a later period': (c: Company, _claimId: string, entryId: string, lines: PostedJournalEntryLine[]) =>
      correctInLaterPeriod(c, entryId, lines),
  }
  type How = keyof typeof CORRECTED

  const byBank = (amount: number) => [debit('5410', amount), credit('1930', amount)]

  const payOut = (c: Company, claimIds: string[]) =>
    asUser(c.userId, async (client) => {
      const { rows } = await client.query<{ r: Answer }>(
        `SELECT public.create_expense_payout_batch($1, $2::uuid[], '2026-05-31'::date, '1930') AS r`,
        [c.companyId, claimIds],
      )
      return rows[0]!.r
    })

  const paidByOwn = (c: Company, claimIds: string[], userId = c.userId) =>
    asUser(userId, async (client) => {
      const { rows } = await client.query<{ expense_claim_id: string; journal_entry_id: string }>(
        'SELECT * FROM public.expense_claims_paid_by_own_verifikat($1, $2::uuid[])',
        [c.companyId, claimIds],
      )
      return rows
    })

  it.each(Object.keys(CORRECTED) as How[])(
    'is not paid out, and is closed by that verifikat alone, when it is corrected %s to credit the bank',
    async (how) => {
      const c = await company()
      const original = await receipt(c, 100)
      const [id, owed] = [await claim(c, 100, { entryId: original }), await claim(c, 200, { entryId: await receipt(c, 200) })]
      expect(await paidByOwn(c, [id, owed])).toEqual([])
      const own = await CORRECTED[how](c, id, original, byBank(100))

      expect(await paidByOwn(c, [id, owed])).toEqual([{ expense_claim_id: id, journal_entry_id: own }])
      expect(await paidByOwn(c, [id], await insertAuthUser())).toEqual([])
      for (const claimIds of [[id], [id, owed]]) {
        expect(await payOut(c, claimIds)).toEqual({
          ok: false,
          code: 'ALREADY_PAID',
          details: { claim_id: id, journal_entry_id: own },
        })
      }
      expect((await link(c, [id], await verifikat(c, 100))).code).toBe('ENTRY_NOT_ELIGIBLE')
      expect((await link(c, [id, owed], own)).code).toBe('ENTRY_NOT_ELIGIBLE')
      expect(await candidates(c, [id])).toEqual([])
      expect(await claims([id, owed])).toEqual([OPEN, OPEN])

      const before = await entryCount(c)
      const done = await link(c, [id], own)
      expect(done).toMatchObject({ ok: true, journal_entry_id: own, total_sek: 100, claim_count: 1 })
      expect(await claims([id, owed])).toEqual([{ status: 'paid', payout_batch_id: done.batch_id }, OPEN])
      expect(await batches(c)).toMatchObject([{ journal_entry_id: own, linked_entry: true, cash_account: null, total_sek: 100 }])
      expect(await entryCount(c)).toBe(before)

      expect(await release(c, done.batch_id!)).toBe(1)
      expect(await claims([id, owed])).toEqual([OPEN, OPEN])
      expect((await payOut(c, [id])).code).toBe('ALREADY_PAID')
      expect((await payOut(c, [owed])).ok).toBe(true)
    },
  )

  it('is one whose verifikat credits no debt: a part that is still owed is paid out, and another account says nothing', async () => {
    const c = await company()
    const bookedOn = (...lines: PostedJournalEntryLine[]) => verifikat(c, 0, { sourceType: 'expense_claim', lines })
    const partly = await claim(c, 60, { entryId: await bookedOn(debit('5410', 100), credit('1930', 40), credit('2893', 60)) })
    const contributed = await claim(c, 70, { liability: '2018', entryId: await bookedOn(debit('5410', 70), credit('2018', 70)) })
    const unsaid = await claim(c, 80, { entryId: await bookedOn(debit('5410', 80), credit('2440', 80)) })
    expect(await paidByOwn(c, [partly, contributed, unsaid])).toEqual([])
    expect(await payOut(c, [partly])).toMatchObject({ ok: true, total_sek: 60 })
  })

  it('is found by its source when the claim has lost its link', async () => {
    const c = await company()
    const id = await claim(c, 90)
    const own = await verifikat(c, 90, { sourceType: 'expense_claim', sourceId: id, lines: byBank(90) })
    expect(await paidByOwn(c, [id])).toEqual([{ expense_claim_id: id, journal_entry_id: own }])
    expect((await payOut(c, [id])).code).toBe('ALREADY_PAID')
    expect((await link(c, [id], own)).ok).toBe(true)
  })

  it.each(['in place', 'with a new verifikat'] as const)(
    'stays closed through a rättelse that leaves it paid, and is owed what the verifikat credits when one brings the debt back, %s',
    async (how) => {
      const c = await company()
      const original = await receipt(c, 100)
      const id = await claim(c, 100, { entryId: original })
      const own = await CORRECTED[how](c, id, original, byBank(100))
      const { batch_id: batchId } = await link(c, [id], own)

      const still = await CORRECTED[how](c, id, own, byBank(120))
      expect(await claims([id])).toEqual([{ status: 'paid', payout_batch_id: batchId }])
      expect(await batches(c)).toMatchObject([{ id: batchId, journal_entry_id: still }])

      await CORRECTED[how](c, id, still, [debit('5410', 120), credit('2893', 120)])
      expect(await claims([id])).toEqual([OPEN])
      expect(await batches(c)).toEqual([])
      expect(await payOut(c, [id])).toMatchObject({ ok: true, total_sek: 120 })
    },
  )
})
