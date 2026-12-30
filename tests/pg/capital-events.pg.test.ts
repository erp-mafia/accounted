/**
 * pg-real tests for 20261030020000_bolaget_capital.sql (and the VALIDATE in
 * 20261030020100) and the capital migrations after it: RLS keeps the capital registers to their company, a
 * viewer only reads, a dividend is booked together with its split per holder
 * and keeps its figures and that split, the status only moves forward (a booking's claim is released
 * only while no verifikat is written), nothing is deleted, booked
 * tillskott and registered capital changes are frozen, field 570 is unique
 * per year, the staged capital types are accepted, no capital table
 * has a column for a personnummer, and every verifikat a dividend names is
 * a verifikat of its own company.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, insertDraftJournalEntry, insertPostedJournalEntry, seedCompany } from './fixtures'

type Company = { userId: string; companyId: string; fiscalPeriodId: string }

let a: Company
let b: Company

async function party(company: Company, name: string, kind = 'person'): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.parties (id, company_id, user_id, display_name, kind, origin) VALUES ($1, $2, $3, $4, $5, 'bolaget')`,
    [id, company.companyId, company.userId, name, kind],
  )
  return id
}

async function dividend(company: Company, status = 'decided'): Promise<string> {
  const res = await getPool().query<{ id: string }>(
    `INSERT INTO public.dividends
       (company_id, decided_on, decided_by, total_amount, amount_per_share, record_date, record_date_basis, payment_date, created_by)
     VALUES ($1, '2026-05-01', 'arsstamma', 100000, 100, '2026-05-01', 'decision_date', '2026-05-15', $2)
     RETURNING id`,
    [company.companyId, company.userId],
  )
  const id = res.rows[0]!.id
  if (status !== 'decided') {
    await getPool().query(`UPDATE public.dividends SET status = $2, paid_on = CASE WHEN $2 = 'paid' THEN '2026-05-15'::date END WHERE id = $1`, [id, status])
  }
  return id
}

async function distribution(company: Company, dividendId: string, partyId: string, amount = 100000) {
  return getPool().query(
    `INSERT INTO public.dividend_distributions (company_id, dividend_id, party_id, share_count, amount) VALUES ($1, $2, $3, 1000, $4)`,
    [company.companyId, dividendId, partyId, amount],
  )
}

beforeAll(async () => {
  a = await seedCompany()
  b = await seedCompany()
})

describe('dividends: RLS and writer role', () => {
  it('shows a company only its own dividends, lets a member write and a viewer only read', async () => {
    const id = await dividend(a)
    const seenByB = await withUserContext(b.userId, async (client) => (await client.query('SELECT id FROM public.dividends WHERE id = $1', [id])).rowCount)
    const seenByA = await withUserContext(a.userId, async (client) => (await client.query('SELECT id FROM public.dividends WHERE id = $1', [id])).rowCount)
    expect(seenByB).toBe(0)
    expect(seenByA).toBe(1)

    const insert = `INSERT INTO public.dividends (company_id, decided_on, decided_by, total_amount, record_date, record_date_basis, payment_date)
                    VALUES ($1, '2026-05-01', 'arsstamma', 1, '2026-05-01', 'decision_date', '2026-05-01')`
    await expect(withUserContext(b.userId, (client) => client.query(insert, [a.companyId]))).rejects.toMatchObject({ code: '42501' })

    const viewerId = await insertAuthUser()
    await insertCompanyMember({ companyId: a.companyId, userId: viewerId, role: 'viewer' })
    await expect(withUserContext(viewerId, (client) => client.query(insert, [a.companyId]))).rejects.toMatchObject({ code: '42501' })
    expect(await withUserContext(viewerId, async (client) => (await client.query('SELECT id FROM public.dividends WHERE id = $1', [id])).rowCount)).toBe(1)

    expect(await withUserContext(a.userId, async (client) => (await client.query(insert, [a.companyId])).rowCount)).toBe(1)
  })

  it('keeps the other capital registers to their company too', async () => {
    const holder = await party(a, 'Tillskott Person')
    await getPool().query(
      `INSERT INTO public.shareholder_contributions (company_id, party_id, kind, promised_on, amount, conditional) VALUES ($1, $2, 'contribution', '2026-03-01', 500, true)`,
      [a.companyId, holder],
    )
    await getPool().query(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, purpose, target_account)
       VALUES ($1, 'minskning', '2026-06-01', 'extra_stamma', 10, 250, 'fri_fond', '2091')`,
      [a.companyId],
    )
    await getPool().query(`INSERT INTO public.ku31_filings (company_id, income_year, famansforetag) VALUES ($1, 2026, true)`, [a.companyId])
    for (const table of ['shareholder_contributions', 'capital_changes', 'ku31_filings']) {
      const seen = await withUserContext(b.userId, async (client) => (await client.query(`SELECT 1 FROM public.${table} WHERE company_id = $1`, [a.companyId])).rowCount)
      expect(seen, table).toBe(0)
    }
  })
})

describe('dividends: frozen once booked', () => {
  it('lets the split change while decided, and freezes figures and split once booked', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Utdelning')
    const bo = await party(a, 'Bo Utdelning')
    await distribution(a, id, anna, 60000)
    await distribution(a, id, bo, 40000)
    // While decided: the split is refreshed by delete and insert.
    await getPool().query(`DELETE FROM public.dividend_distributions WHERE dividend_id = $1 AND party_id = $2`, [id, bo])
    await distribution(a, id, bo, 40000)

    await getPool().query(`UPDATE public.dividends SET status = 'booked', source_account = '2098' WHERE id = $1`, [id])
    await expect(getPool().query(`UPDATE public.dividends SET total_amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    await expect(getPool().query(`UPDATE public.dividends SET record_date = '2026-05-02' WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    await expect(getPool().query(`UPDATE public.dividend_distributions SET amount = 1 WHERE dividend_id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    await expect(getPool().query(`DELETE FROM public.dividend_distributions WHERE dividend_id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    const carl = await party(a, 'Carl Utdelning')
    await expect(distribution(a, id, carl, 1)).rejects.toThrow(/DIVIDEND_FROZEN/)

    // Paying is the one change left; once the payout verifikat is written nothing moves.
    const payout = await insertPostedJournalEntry({ userId: a.userId, companyId: a.companyId, fiscalPeriodId: a.fiscalPeriodId, voucherNumber: 1 })
    await getPool().query(`UPDATE public.dividends SET status = 'paid', paid_on = '2026-05-15', payout_entry_id = $2 WHERE id = $1`, [id, payout])
    await expect(getPool().query(`UPDATE public.dividends SET status = 'booked' WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
    await expect(getPool().query(`UPDATE public.dividends SET paid_on = '2026-05-16' WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    await expect(getPool().query(`UPDATE public.dividends SET payout_entry_id = NULL WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
  })

  it('lets a booking claim be released while no verifikat is written, never after', async () => {
    const c = await seedCompany()
    const id = await dividend(c)
    // Claimed, the posting failed: back to decided.
    await getPool().query(`UPDATE public.dividends SET status = 'booked', source_account = '2098' WHERE id = $1`, [id])
    await getPool().query(`UPDATE public.dividends SET status = 'decided' WHERE id = $1`, [id])
    // Claimed and posted: the verifikat id is written once and the claim stays.
    const entry = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    await getPool().query(`UPDATE public.dividends SET status = 'booked', source_account = '2098' WHERE id = $1`, [id])
    await getPool().query(`UPDATE public.dividends SET decision_entry_id = $2 WHERE id = $1`, [id, entry])
    await expect(getPool().query(`UPDATE public.dividends SET status = 'decided' WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
    await expect(getPool().query(`UPDATE public.dividends SET decision_entry_id = NULL WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    // The payout claim works the same way.
    await getPool().query(`UPDATE public.dividends SET status = 'paid', paid_on = '2026-05-15' WHERE id = $1`, [id])
    await getPool().query(`UPDATE public.dividends SET status = 'booked', paid_on = NULL WHERE id = $1`, [id])
  })

  it('never deletes a dividend; a decided one is cancelled', async () => {
    const id = await dividend(a)
    await expect(getPool().query(`DELETE FROM public.dividends WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_APPEND_ONLY/)
    await getPool().query(`UPDATE public.dividends SET status = 'cancelled' WHERE id = $1`, [id])
    await expect(getPool().query(`UPDATE public.dividends SET status = 'decided' WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
  })

  it('refuses a payment day before the decision and a dividend not decided by a stämma', async () => {
    await expect(getPool().query(
      `INSERT INTO public.dividends (company_id, decided_on, decided_by, total_amount, record_date, record_date_basis, payment_date)
       VALUES ($1, '2026-05-01', 'arsstamma', 1, '2026-05-01', 'decision_date', '2026-04-30')`,
      [a.companyId],
    )).rejects.toMatchObject({ code: '23514' })
    await expect(getPool().query(
      `INSERT INTO public.dividends (company_id, decided_on, decided_by, total_amount, record_date, record_date_basis, payment_date, status)
       VALUES ($1, '2026-05-01', 'styrelse', 1, '2026-05-01', 'decision_date', '2026-05-01', 'decided')`,
      [a.companyId],
    )).rejects.toMatchObject({ code: '23514' })
  })

  it('keeps a split row on its dividend\'s company and one row per holder', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Dubbel')
    await distribution(a, id, anna)
    await expect(distribution(a, id, anna)).rejects.toMatchObject({ code: '23505' })
    const other = await party(b, 'Annan Bolag')
    await expect(distribution(b, id, other)).rejects.toMatchObject({ code: '23503' })
  })
})

describe('dividends: booked together with the split (20261220153000)', () => {
  const CLAIM = `SELECT public.claim_dividend_booking($1, $2, '2098', 100000, true, '{"exceeds": false}'::jsonb, $3::jsonb) AS claimed`
  const split = (...rows: Array<[partyId: string, shares: number, amount: number]>) =>
    JSON.stringify(rows.map(([party_id, share_count, amount]) => ({ party_id, share_count, amount, by_class: [{ code: 'A', shares: share_count }] })))
  const recipients = async (id: string) =>
    (await getPool().query(`SELECT party_id, share_count::int, amount::int, by_class FROM public.dividend_distributions WHERE dividend_id = $1 ORDER BY amount DESC`, [id])).rows
  const statusOf = async (id: string) =>
    (await getPool().query(`SELECT status, source_account, prudence_confirmed, equity_check FROM public.dividends WHERE id = $1`, [id])).rows[0]

  it('replaces the split and books in one call, as a member of the company, and answers false once booked', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Delar')
    const bo = await party(a, 'Bo Delar')
    const sold = await party(a, 'Carl Sålde')
    await distribution(a, id, sold)
    const rows = split([anna, 600, 60000], [bo, 400, 40000])
    await withUserContext(a.userId, async (client) => {
      expect((await client.query(CLAIM, [a.companyId, id, rows])).rows).toEqual([{ claimed: true }])
      // Rolled back with the rest of this block; booked for good below.
    })
    expect(await statusOf(id)).toMatchObject({ status: 'decided' })

    expect((await getPool().query(CLAIM, [a.companyId, id, rows])).rows).toEqual([{ claimed: true }])
    const booked = [
      { party_id: anna, share_count: 600, amount: 60000, by_class: [{ code: 'A', shares: 600 }] },
      { party_id: bo, share_count: 400, amount: 40000, by_class: [{ code: 'A', shares: 400 }] },
    ]
    expect(await statusOf(id)).toEqual({ status: 'booked', source_account: '2098', prudence_confirmed: true, equity_check: { exceeds: false } })
    expect(await recipients(id)).toEqual(booked)

    expect((await getPool().query(CLAIM, [a.companyId, id, split([sold, 1000, 100000])])).rows).toEqual([{ claimed: false }])
    expect(await recipients(id)).toEqual(booked)
  })

  it('of two at once, the second waits for the first and changes nothing', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Samtidigt')
    const bo = await party(a, 'Bo Samtidigt')
    const first = await getClient()
    const second = await getClient()
    try {
      await first.query('BEGIN')
      expect((await first.query(CLAIM, [a.companyId, id, split([anna, 1000, 100000])])).rows).toEqual([{ claimed: true }])
      const pid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      const waiting = second.query(CLAIM, [a.companyId, id, split([bo, 1000, 100000])])
      // Held by the first one's row lock before that one commits.
      await expect.poll(async () => (await getPool().query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0]?.wait_event_type, { timeout: 5000 }).toBe('Lock')
      await first.query('COMMIT')
      expect((await waiting).rows).toEqual([{ claimed: false }])
    } finally {
      await first.query('ROLLBACK').catch(() => {})
      first.release()
      second.release()
    }
    expect(await statusOf(id)).toMatchObject({ status: 'booked' })
    expect((await recipients(id)).map((r) => r.party_id)).toEqual([anna])
  })

  it('leaves the dividend decided with the split it had when a recipient is refused', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Kvar')
    await distribution(a, id, anna)
    const stranger = await party(b, 'Annat Bolag')
    await expect(getPool().query(CLAIM, [a.companyId, id, split([stranger, 1000, 100000])])).rejects.toMatchObject({ code: '23503' })
    expect(await statusOf(id)).toMatchObject({ status: 'decided' })
    expect((await recipients(id)).map((r) => r.party_id)).toEqual([anna])
  })

  it('refuses a split that is empty or does not add up to the total, and changes nothing', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Hel')
    await distribution(a, id, anna)
    const before = await recipients(id)
    for (const rows of [split(), null, split([anna, 1000, 99999.99])]) {
      await expect(getPool().query(CLAIM, [a.companyId, id, rows])).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('DIVIDEND_SPLIT_MISMATCH') })
    }
    expect(await statusOf(id)).toMatchObject({ status: 'decided' })
    expect(await recipients(id)).toEqual(before)
  })

  it('keeps no split when the caller may no longer write the dividend once the split is in', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Utan Behörighet')
    // Stands in for a membership taken away between the split and the claim: row security then leaves the dividend out of the update.
    await expect(
      withUserContext(a.userId, async (client) => {
        await client.query('RESET ROLE')
        await client.query(
          `CREATE POLICY test_lost_access ON public.dividends AS RESTRICTIVE FOR UPDATE
             USING (NOT EXISTS (SELECT 1 FROM public.dividend_distributions d WHERE d.dividend_id = dividends.id))`,
        )
        await client.query('SET LOCAL ROLE authenticated')
        return client.query(CLAIM, [a.companyId, id, split([anna, 1000, 100000])])
      }),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('DIVIDEND_NOT_CLAIMED') })
    expect(await statusOf(id)).toMatchObject({ status: 'decided' })
    expect(await recipients(id)).toEqual([])
  })

  it('books nothing for another company, a viewer or a visitor', async () => {
    const id = await dividend(a)
    const anna = await party(a, 'Anna Skyddad')
    await distribution(a, id, anna)
    const args = [a.companyId, id, split([anna, 1000, 100000])]
    expect(await withUserContext(b.userId, async (client) => (await client.query(CLAIM, args)).rows)).toEqual([{ claimed: false }])
    // The company named is the dividend's own.
    expect((await getPool().query(CLAIM, [b.companyId, id, args[2]])).rows).toEqual([{ claimed: false }])
    const viewerId = await insertAuthUser()
    await insertCompanyMember({ companyId: a.companyId, userId: viewerId, role: 'viewer' })
    await expect(withUserContext(viewerId, (client) => client.query(CLAIM, args))).rejects.toMatchObject({ code: '42501' })
    const visitor = await getClient()
    try {
      await visitor.query('BEGIN')
      await visitor.query('SET LOCAL ROLE anon')
      await expect(visitor.query(CLAIM, args)).rejects.toMatchObject({ code: '42501' })
    } finally {
      await visitor.query('ROLLBACK').catch(() => {})
      visitor.release()
    }
    expect(await statusOf(id)).toMatchObject({ status: 'decided' })
  })
})

describe('dividends: one verifikat is one dividend\'s (20261130161000)', () => {
  it('refuses a second dividend naming the same payout or decision verifikat, unless the first is cancelled', async () => {
    const c = await seedCompany()
    const payout = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    const decision = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 2 })
    const first = await dividend(c)
    await getPool().query(`UPDATE public.dividends SET payout_entry_id = $2, decision_entry_id = $3 WHERE id = $1`, [first, payout, decision])
    const second = await dividend(c)
    await expect(getPool().query(`UPDATE public.dividends SET payout_entry_id = $2 WHERE id = $1`, [second, payout])).rejects.toMatchObject({ code: '23505' })
    await expect(getPool().query(`UPDATE public.dividends SET decision_entry_id = $2 WHERE id = $1`, [second, decision])).rejects.toMatchObject({ code: '23505' })
    await expect(getPool().query(
      `INSERT INTO public.dividends (company_id, decided_on, decided_by, origin, total_amount, record_date, record_date_basis, payment_date, payout_entry_id)
       VALUES ($1, '2026-05-01', 'arsstamma', 'ledger', 100000, '2026-05-01', 'decision_date', '2026-05-15', $2)`,
      [c.companyId, payout],
    )).rejects.toMatchObject({ code: '23505' })
    // The first one cancelled (still decided here), its verifikat can be named again.
    await getPool().query(`UPDATE public.dividends SET status = 'cancelled' WHERE id = $1`, [first])
    await getPool().query(`UPDATE public.dividends SET payout_entry_id = $2, decision_entry_id = $3 WHERE id = $1`, [second, payout, decision])
  })
})

describe('dividends: a step whose verifikat was never posted goes back (20261220193000)', () => {
  const undo = {
    decision: `UPDATE public.dividends SET status = 'decided', decision_entry_id = NULL WHERE id = $1`,
    payout: `UPDATE public.dividends SET status = 'booked', paid_on = NULL, payout_entry_id = NULL WHERE id = $1`,
  }
  const draftOf = (c: Company) => insertDraftJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId })
  const cancel = (entry: string) => getPool().query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1`, [entry])

  async function claimed(c: Company, step: 'decision' | 'payout', entry: string) {
    const id = await dividend(c)
    await getPool().query(`UPDATE public.dividends SET status = 'booked', source_account = '2098' WHERE id = $1`, [id])
    if (step === 'payout') await getPool().query(`UPDATE public.dividends SET status = 'paid', paid_on = '2026-05-15', payout_entry_id = $2 WHERE id = $1`, [id, entry])
    else await getPool().query(`UPDATE public.dividends SET decision_entry_id = $2 WHERE id = $1`, [id, entry])
    return id
  }

  it.each(['decision', 'payout'] as const)('a %s goes back once the draft it names is cancelled, with the name cleared in the same write', async (step) => {
    const c = await seedCompany()
    const entry = await draftOf(c)
    const id = await claimed(c, step, entry)
    await expect(getPool().query(undo[step], [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
    await cancel(entry)
    const status = step === 'decision' ? 'decided' : 'booked'
    await expect(getPool().query(`UPDATE public.dividends SET status = $2, note = 'kept' WHERE id = $1`, [id, status])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
    await withUserContext(c.userId, async (client) => {
      expect((await client.query(undo[step], [id])).rowCount).toBe(1)
    })
  })

  it.each(['decision', 'payout'] as const)('a %s never goes back from a posted verifikat', async (step) => {
    const c = await seedCompany()
    const entry = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    const id = await claimed(c, step, entry)
    await expect(getPool().query(undo[step], [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
  })

  it('changes nothing else on the way back of a payout, and takes no payout back to decided', async () => {
    const c = await seedCompany()
    const entry = await draftOf(c)
    const id = await claimed(c, 'payout', entry)
    await cancel(entry)
    await expect(getPool().query(`UPDATE public.dividends SET status = 'booked', paid_on = NULL, payout_entry_id = NULL, total_amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    await expect(getPool().query(`UPDATE public.dividends SET status = 'decided', paid_on = NULL, payout_entry_id = NULL WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
  })

  it('runs as the caller with a fixed search path, and nobody may call it', async () => {
    const { rows } = await getPool().query(
      `SELECT prosecdef, proconfig, has_function_privilege('authenticated', oid, 'EXECUTE') AS callable FROM pg_proc WHERE oid = 'public.dividends_guard()'::regprocedure`,
    )
    expect(rows).toEqual([{ prosecdef: false, proconfig: ['search_path=public'], callable: false }])
  })
})

describe('dividends: a booked or paid dividend is cancelled by storno (20261130161100)', () => {
  async function booked(c: Company, paid: boolean) {
    const decision = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    const payout = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 2 })
    const stornoDecision = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 3 })
    const stornoPayout = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 4 })
    const id = await dividend(c)
    await getPool().query(`UPDATE public.dividends SET status = 'booked', source_account = '2098' WHERE id = $1`, [id])
    await getPool().query(`UPDATE public.dividends SET decision_entry_id = $2 WHERE id = $1`, [id, decision])
    if (paid) await getPool().query(`UPDATE public.dividends SET status = 'paid', paid_on = '2026-05-15', payout_entry_id = $2 WHERE id = $1`, [id, payout])
    return { id, stornoDecision, stornoPayout }
  }

  it('cancels a booked dividend only with the storno of its decision recorded in the same write', async () => {
    const c = await seedCompany()
    const { id, stornoDecision } = await booked(c, false)
    await expect(getPool().query(`UPDATE public.dividends SET status = 'cancelled' WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
    await expect(getPool().query(`UPDATE public.dividends SET decision_reversal_entry_id = $2 WHERE id = $1`, [id, stornoDecision])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
    await getPool().query(`UPDATE public.dividends SET status = 'cancelled', decision_reversal_entry_id = $2 WHERE id = $1`, [id, stornoDecision])
    // Written once, and a cancelled dividend stays cancelled.
    await expect(getPool().query(`UPDATE public.dividends SET decision_reversal_entry_id = NULL WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_FROZEN/)
    await expect(getPool().query(`UPDATE public.dividends SET status = 'booked' WHERE id = $1`, [id])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
  })

  it('cancels a paid dividend only with the stornos of its decision and its payout', async () => {
    const c = await seedCompany()
    const { id, stornoDecision, stornoPayout } = await booked(c, true)
    await expect(getPool().query(`UPDATE public.dividends SET status = 'cancelled', decision_reversal_entry_id = $2 WHERE id = $1`, [id, stornoDecision])).rejects.toThrow(/DIVIDEND_STATUS_INVALID/)
    await getPool().query(`UPDATE public.dividends SET status = 'cancelled', decision_reversal_entry_id = $2, payout_reversal_entry_id = $3 WHERE id = $1`, [id, stornoDecision, stornoPayout])
    const row = await getPool().query(`SELECT status, decision_entry_id IS NOT NULL AS has_decision, payout_entry_id IS NOT NULL AS has_payout FROM public.dividends WHERE id = $1`, [id])
    expect(row.rows[0]).toEqual({ status: 'cancelled', has_decision: true, has_payout: true })
  })

  it('withdraws a ledger record without a storno, and keeps the release of a failed claim', async () => {
    const c = await seedCompany()
    const payout = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    const res = await getPool().query<{ id: string }>(
      `INSERT INTO public.dividends (company_id, decided_on, decided_by, origin, total_amount, record_date, record_date_basis, payment_date, payout_entry_id)
       VALUES ($1, '2026-05-01', 'arsstamma', 'ledger', 100000, '2026-05-01', 'decision_date', '2026-05-15', $2) RETURNING id`,
      [c.companyId, payout],
    )
    await getPool().query(`UPDATE public.dividends SET status = 'paid', paid_on = '2026-05-15' WHERE id = $1`, [res.rows[0]!.id])
    await getPool().query(`UPDATE public.dividends SET status = 'cancelled' WHERE id = $1`, [res.rows[0]!.id])

    const id = await dividend(c)
    await getPool().query(`UPDATE public.dividends SET status = 'booked', source_account = '2098' WHERE id = $1`, [id])
    await getPool().query(`UPDATE public.dividends SET status = 'decided' WHERE id = $1`, [id])
  })
})

describe("dividends: every verifikat it names is its own company's (20261213160412)", () => {
  const COLUMNS = ['decision_entry_id', 'payout_entry_id', 'decision_reversal_entry_id', 'payout_reversal_entry_id'] as const
  type Column = (typeof COLUMNS)[number]
  // This trigger's refusal, not the plain key's.
  const refused = { code: '23503', message: expect.stringContaining('is not a verifikat of company') }
  let own: Company & { entryId: string }
  let other: Company & { entryId: string }

  beforeAll(async () => {
    const first = await seedCompany()
    const second = await seedCompany()
    own = { ...first, entryId: await insertPostedJournalEntry({ ...first, voucherNumber: 1 }) }
    other = { ...second, entryId: await insertPostedJournalEntry({ ...second, voucherNumber: 1 }) }
    // A consultant who keeps both companies' books: the other company's verifikat is in plain sight.
    await insertCompanyMember({ companyId: other.companyId, userId: own.userId, role: 'owner' })
  })

  /** Runs `fn` on the server's own connection, outside RLS, and rolls it back. */
  async function rolledBack<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      return await fn(client)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  }

  /** Saves a dividend of the own company's, recorded from the ledger, that names `entryId` in `column`; answers its id. */
  async function saveNaming(client: Pick<PoolClient, 'query'>, column: Column, entryId: string): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.dividends
         (company_id, decided_on, decided_by, origin, total_amount, record_date, record_date_basis, payment_date,
          decision_entry_id, payout_entry_id, decision_reversal_entry_id, payout_reversal_entry_id)
       VALUES ($1, '2026-05-01', 'arsstamma', 'ledger', 100000, '2026-05-01', 'decision_date', '2026-05-15', $2, $3, $4, $5)
       RETURNING id`,
      [own.companyId, ...COLUMNS.map((c) => (c === column ? entryId : null))],
    )
    return rows[0]!.id
  }

  /**
   * Names `entryId` in `column` of a dividend saved without it, as the register
   * does: a decision or payout linked once it is posted, a storno recorded in
   * the write that cancels a paid dividend. Answers what the column holds.
   */
  async function nameLater(client: Pick<PoolClient, 'query'>, column: Column, entryId: string): Promise<Record<string, unknown>> {
    const storno = column.endsWith('_reversal_entry_id')
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.dividends
         (company_id, decided_on, decided_by, origin, total_amount, record_date, record_date_basis, payment_date, status, paid_on)
       VALUES ($1, '2026-05-01', 'arsstamma', 'ledger', 100000, '2026-05-01', 'decision_date', '2026-05-15', $2, $3::date)
       RETURNING id`,
      [own.companyId, storno ? 'paid' : 'decided', storno ? '2026-05-15' : null],
    )
    const id = rows[0]!.id
    await client.query(`UPDATE public.dividends SET ${column} = $2${storno ? ", status = 'cancelled'" : ''} WHERE id = $1`, [id, entryId])
    return (await client.query(`SELECT ${column} FROM public.dividends WHERE id = $1`, [id])).rows[0]
  }

  it.each(COLUMNS)("%s: saved with its own company's verifikat, never with another's, in a member's session and on the server's connection", async (column) => {
    await expect(withUserContext(own.userId, (client) => saveNaming(client, column, own.entryId))).resolves.toBeTruthy()
    await expect(withUserContext(own.userId, (client) => saveNaming(client, column, other.entryId))).rejects.toMatchObject(refused)
    await expect(rolledBack((client) => saveNaming(client, column, other.entryId))).rejects.toMatchObject(refused)
  })

  it.each(COLUMNS)("%s: named later, its own company's verifikat and never another's", async (column) => {
    expect(await withUserContext(own.userId, (client) => nameLater(client, column, own.entryId))).toEqual({ [column]: own.entryId })
    await expect(withUserContext(own.userId, (client) => nameLater(client, column, other.entryId))).rejects.toMatchObject(refused)
  })

  it('is asked again when the dividend moves to another company', async () => {
    await expect(
      rolledBack(async (client) => {
        const id = await saveNaming(client, 'payout_entry_id', own.entryId)
        // dividends_guard refuses the move itself; its operator override steps it aside, and the verifikat still holds.
        await client.query(`SELECT set_config('gnubok.allow_delete', 'true', true)`)
        await client.query(`UPDATE public.dividends SET company_id = $1 WHERE id = $2`, [other.companyId, id])
      }),
    ).rejects.toMatchObject(refused)
  })

  it('leaves any other change to a dividend as it was', async () => {
    const changed = await withUserContext(own.userId, async (client) => {
      const id = await saveNaming(client, 'payout_entry_id', own.entryId)
      // The whole row, as a client sends it back: the verifikat and the company named, and the same.
      await client.query(`UPDATE public.dividends SET note = 'Enligt stämmans beslut', payout_entry_id = $1, company_id = $2 WHERE id = $3`, [
        own.entryId,
        own.companyId,
        id,
      ])
      return (await client.query(`SELECT note, payout_entry_id FROM public.dividends WHERE id = $1`, [id])).rows[0]
    })
    expect(changed).toEqual({ note: 'Enligt stämmans beslut', payout_entry_id: own.entryId })
  })

  it('asks nothing again of a verifikat a row already names, also of one saved before the rule', async () => {
    const after = await rolledBack(async (client) => {
      // A row as it could be saved before the rule: the triggers off, in this one session only.
      await client.query(`SET LOCAL session_replication_role = replica`)
      const id = await saveNaming(client, 'payout_entry_id', other.entryId)
      await client.query(`SET LOCAL session_replication_role = origin`)
      await client.query(`UPDATE public.dividends SET note = 'Enligt stämmans beslut', payout_entry_id = $1 WHERE id = $2`, [other.entryId, id])
      await client.query(`UPDATE public.dividends SET status = 'cancelled' WHERE id = $1`, [id])
      return (await client.query(`SELECT note, status, payout_entry_id FROM public.dividends WHERE id = $1`, [id])).rows[0]
    })
    expect(after).toEqual({ note: 'Enligt stämmans beslut', status: 'cancelled', payout_entry_id: other.entryId })
  })

  it('empties the column of a verifikat removed, and the dividend stays', async () => {
    // A verifikat is removed only under the operator override.
    const draft = await insertDraftJournalEntry({ userId: own.userId, companyId: own.companyId, fiscalPeriodId: own.fiscalPeriodId })
    const left = await rolledBack(async (client) => {
      const id = await saveNaming(client, 'decision_entry_id', draft)
      await client.query(`SELECT set_config('gnubok.allow_delete', 'true', true)`)
      await client.query(`DELETE FROM public.journal_entries WHERE id = $1`, [draft])
      return (await client.query(`SELECT company_id, decision_entry_id FROM public.dividends WHERE id = $1`, [id])).rows[0]
    })
    expect(left).toEqual({ company_id: own.companyId, decision_entry_id: null })
  })
})

describe('tillskott and capital changes: frozen once booked', () => {
  it('keeps a booked tillskott as booked and never deletes it', async () => {
    const holder = await party(a, 'Frusen Tillskott')
    const res = await getPool().query<{ id: string }>(
      `INSERT INTO public.shareholder_contributions (company_id, party_id, kind, promised_on, amount, conditional, status) VALUES ($1, $2, 'contribution', '2026-03-01', 500, false, 'booked') RETURNING id`,
      [a.companyId, holder],
    )
    const id = res.rows[0]!.id
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await expect(getPool().query(`DELETE FROM public.shareholder_contributions WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_APPEND_ONLY/)
    await getPool().query(`UPDATE public.shareholder_contributions SET note = 'Avtal i arkivet' WHERE id = $1`, [id])
    await expect(getPool().query(
      `INSERT INTO public.shareholder_contributions (company_id, party_id, kind, promised_on, amount, conditional, counter_account) VALUES ($1, $2, 'contribution', '2026-03-01', 1, false, '2893')`,
      [a.companyId, holder],
    )).rejects.toMatchObject({ code: '23514' })
  })

  it('keeps a registered capital change as registered and its figures once money is booked', async () => {
    const res = await getPool().query<{ id: string }>(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount)
       VALUES ($1, 'nyemission', '2026-09-01', 'extra_stamma', 100, 2500, 1000, 97500) RETURNING id`,
      [a.companyId],
    )
    const id = res.rows[0]!.id
    await getPool().query(`UPDATE public.capital_changes SET status = 'registered', registered_on = '2026-10-01' WHERE id = $1`, [id])
    await expect(getPool().query(`UPDATE public.capital_changes SET share_capital_amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
    await expect(getPool().query(`UPDATE public.capital_changes SET status = 'cancelled' WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
    await expect(getPool().query(`DELETE FROM public.capital_changes WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_APPEND_ONLY/)
    await expect(getPool().query(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount) VALUES ($1, 'fondemission', '2026-09-01', 'arsstamma', 0, 100)`,
      [a.companyId],
    )).rejects.toMatchObject({ code: '23514' })
  })
})

describe('a tillskott that was in the ledger before the register (20261227151500)', () => {
  const insert = (c: Company, holder: string, over: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = { company_id: c.companyId, party_id: holder, kind: 'contribution', promised_on: '2024-03-01', amount: 500, conditional: true, origin: 'ledger', status: 'booked', counter_account: null, ...over }
    const columns = Object.keys(row)
    return getPool()
      .query<{ id: string }>(`INSERT INTO public.shareholder_contributions (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row))
      .then((res) => res.rows[0]!.id)
  }
  const cancel = (id: string) => getPool().query(`UPDATE public.shareholder_contributions SET status = 'cancelled' WHERE id = $1`, [id])

  it('names no verifikat and no account, and is never only an attempt; one the register books names its account', async () => {
    const c = await seedCompany()
    const holder = await party(c, 'Anna Ek')
    const entry = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    for (const over of [{ status: 'registered' }, { counter_account: '1930' }, { journal_entry_id: entry }, { origin: 'import' }, { origin: 'register' }]) {
      await expect(insert(c, holder, over), JSON.stringify(over)).rejects.toMatchObject({ code: '23514' })
    }
    await insert(c, holder)
    await insert(c, holder, { origin: 'register', counter_account: '1930', journal_entry_id: entry })
  })

  it('keeps its figures and its origin, and is cancelled once no repayment points at it', async () => {
    const c = await seedCompany()
    const holder = await party(c, 'Anna Ek')
    const id = await insert(c, holder)
    const repayment = await insert(c, holder, { kind: 'repayment', amount: 100, repays_contribution_id: id, decided_on: '2026-09-30', decided_by: 'arsstamma' })
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET origin = 'register', counter_account = '1930' WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await expect(cancel(id)).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await cancel(repayment)
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET status = 'cancelled', amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await cancel(id)
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET status = 'booked' WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
  })
})

describe('capital_changes: the överkurs split (20261130161200)', () => {
  it('keeps the bunden part within the överkurs, and frozen once the payment is booked', async () => {
    const c = await seedCompany()
    await expect(getPool().query(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount, premium_bound_amount)
       VALUES ($1, 'nyemission', '2026-09-01', 'extra_stamma', 100, 2500, 1000, 97500, 97500.01)`,
      [c.companyId],
    )).rejects.toMatchObject({ code: '23514' })
    const res = await getPool().query<{ id: string; premium_bound_amount: string }>(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount)
       VALUES ($1, 'nyemission', '2026-09-01', 'extra_stamma', 100, 2500, 1000, 97500) RETURNING id, premium_bound_amount`,
      [c.companyId],
    )
    expect(Number(res.rows[0]!.premium_bound_amount)).toBe(0)
    const id = res.rows[0]!.id
    await getPool().query(`UPDATE public.capital_changes SET premium_bound_amount = 40000 WHERE id = $1`, [id])
    const payment = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    await getPool().query(`UPDATE public.capital_changes SET payment_entry_id = $2 WHERE id = $1`, [id, payment])
    await expect(getPool().query(`UPDATE public.capital_changes SET premium_bound_amount = 0 WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
  })
})

describe('capital_changes: a booking claims its step (20261130161300)', () => {
  it('lets one conditional claim win, takes only the two steps, and clears with the verifikat', async () => {
    const c = await seedCompany()
    const res = await getPool().query<{ id: string }>(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount)
       VALUES ($1, 'nyemission', '2026-09-01', 'extra_stamma', 100, 2500, 1000, 97500) RETURNING id`,
      [c.companyId],
    )
    const id = res.rows[0]!.id
    const claim = `UPDATE public.capital_changes SET booking_claim = 'payment'
                    WHERE id = $1 AND status = 'decided' AND booking_claim IS NULL AND payment_entry_id IS NULL`
    expect((await getPool().query(claim, [id])).rowCount).toBe(1)
    expect((await getPool().query(claim, [id])).rowCount).toBe(0)
    await expect(getPool().query(`UPDATE public.capital_changes SET booking_claim = 'storno' WHERE id = $1`, [id])).rejects.toMatchObject({ code: '23514' })
    const payment = await insertPostedJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId, voucherNumber: 1 })
    await getPool().query(`UPDATE public.capital_changes SET payment_entry_id = $2, booking_claim = NULL WHERE id = $1`, [id, payment])
    expect((await getPool().query(claim, [id])).rowCount).toBe(0)
  })
})

describe('a capital step whose verifikat was never posted goes back (20261220203500)', () => {
  const draftOf = (c: Company) => insertDraftJournalEntry({ userId: c.userId, companyId: c.companyId, fiscalPeriodId: c.fiscalPeriodId })
  const cancel = (entry: string) => getPool().query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1`, [entry])
  const STEPS = {
    payment: { name: `payment_entry_id = $2, booking_claim = NULL`, back: `payment_entry_id = NULL` },
    registration: { name: `registration_entry_id = $2, registered_on = '2026-10-01', status = 'registered'`, back: `registration_entry_id = NULL, registered_on = NULL, status = 'decided'` },
  } as const

  async function changeNaming(c: Company, step: keyof typeof STEPS, entry: string): Promise<string> {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount)
       VALUES ($1, 'nyemission', '2026-09-01', 'extra_stamma', 100, 2500, 1000, 97500) RETURNING id`,
      [c.companyId],
    )
    await getPool().query(`UPDATE public.capital_changes SET ${STEPS[step].name} WHERE id = $1`, [rows[0]!.id, entry])
    return rows[0]!.id
  }

  async function contributionNaming(c: Company, entry: string): Promise<string> {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.shareholder_contributions (company_id, party_id, kind, promised_on, amount, conditional, status, journal_entry_id)
       VALUES ($1, $2, 'contribution', '2026-03-01', 500, true, 'booked', $3) RETURNING id`,
      [c.companyId, await party(c, 'Anna Ek'), entry],
    )
    return rows[0]!.id
  }

  it.each(['payment', 'registration'] as const)('a %s once the draft it names is cancelled, with the name cleared and the figures kept', async (step) => {
    const c = await seedCompany()
    const entry = await draftOf(c)
    const id = await changeNaming(c, step, entry)
    const back = `UPDATE public.capital_changes SET ${STEPS[step].back}`
    await expect(getPool().query(`${back} WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
    await cancel(entry)
    await expect(getPool().query(`${back}, share_capital_amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
    await expect(getPool().query(`UPDATE public.capital_changes SET status = 'cancelled' ${step === 'registration' ? '' : ', payment_entry_id = NULL'} WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
    await getPool().query(`${back} WHERE id = $1`, [id])
    const { rows } = await getPool().query(`SELECT status, payment_entry_id, registration_entry_id, registered_on FROM public.capital_changes WHERE id = $1`, [id])
    expect(rows).toEqual([{ status: 'decided', payment_entry_id: null, registration_entry_id: null, registered_on: null }])
  })

  it('a registered change never goes back with the name left', async () => {
    const c = await seedCompany()
    const entry = await draftOf(c)
    const id = await changeNaming(c, 'registration', entry)
    await cancel(entry)
    await expect(getPool().query(`UPDATE public.capital_changes SET status = 'decided', registered_on = NULL WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
  })

  it('a tillskott is cancelled once the draft it names is, with its name and figures kept', async () => {
    const c = await seedCompany()
    const entry = await draftOf(c)
    const id = await contributionNaming(c, entry)
    const back = `UPDATE public.shareholder_contributions SET status = 'cancelled'`
    await expect(getPool().query(`${back} WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await cancel(entry)
    await expect(getPool().query(`${back}, amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await expect(getPool().query(`${back}, journal_entry_id = NULL WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET status = 'registered' WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
    await getPool().query(`${back} WHERE id = $1`, [id])
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET status = 'booked' WHERE id = $1`, [id])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
  })

  it.each(['posted', 'reversed', 'of another company'])('none whose verifikat is %s', async (kind) => {
    const c = await seedCompany()
    const owner = kind === 'of another company' ? await seedCompany() : c
    const entry = await insertPostedJournalEntry({ userId: owner.userId, companyId: owner.companyId, fiscalPeriodId: owner.fiscalPeriodId, voucherNumber: 1 })
    if (kind !== 'posted') {
      const client = await getPool().connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(`UPDATE public.journal_entries SET status = $2 WHERE id = $1`, [entry, kind === 'reversed' ? 'reversed' : 'cancelled'])
        await client.query('COMMIT')
      } finally {
        client.release()
      }
    }
    for (const step of ['payment', 'registration'] as const) {
      const id = await changeNaming(c, step, entry)
      await expect(getPool().query(`UPDATE public.capital_changes SET ${STEPS[step].back} WHERE id = $1`, [id])).rejects.toThrow(/CAPITAL_CHANGE_FROZEN/)
    }
    const contribution = await contributionNaming(c, entry)
    await expect(getPool().query(`UPDATE public.shareholder_contributions SET status = 'cancelled' WHERE id = $1`, [contribution])).rejects.toThrow(/CONTRIBUTION_FROZEN/)
  })

  it.each(['capital_changes_guard', 'shareholder_contributions_guard'])('%s runs as its caller, with a fixed search path, and nobody may call it', async (name) => {
    const { rows } = await getPool().query(
      `SELECT prosecdef, proconfig, has_function_privilege('anon', oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated
         FROM pg_proc WHERE oid = $1::regprocedure`,
      [`public.${name}()`],
    )
    expect(rows).toEqual([{ prosecdef: false, proconfig: ['search_path=public'], anon: false, authenticated: false }])
  })
})

describe('capital_changes: the stämma\'s approval of a board decision (20261130161400)', () => {
  it('holds an approval day only for a nyemission the board decided', async () => {
    const c = await seedCompany()
    await getPool().query(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount, stamma_approved_on)
       VALUES ($1, 'nyemission', '2026-09-01', 'styrelse', 100, 2500, 1000, 97500, '2026-09-20')`,
      [c.companyId],
    )
    await expect(getPool().query(
      `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount, stamma_approved_on)
       VALUES ($1, 'nyemission', '2026-09-01', 'extra_stamma', 100, 2500, 1000, 97500, '2026-09-20')`,
      [c.companyId],
    )).rejects.toMatchObject({ code: '23514' })
  })
})

describe('KU31', () => {
  it('holds one answer per year and one specification number per recipient and year', async () => {
    await expect(getPool().query(`INSERT INTO public.ku31_filings (company_id, income_year) VALUES ($1, 2026)`, [a.companyId])).rejects.toMatchObject({ code: '23505' })
    const anna = await party(b, 'Anna KU')
    const bo = await party(b, 'Bo KU')
    await getPool().query(`INSERT INTO public.ku31_specification_numbers (company_id, income_year, party_id, specification_number) VALUES ($1, 2026, $2, 1)`, [b.companyId, anna])
    await expect(getPool().query(`INSERT INTO public.ku31_specification_numbers (company_id, income_year, party_id, specification_number) VALUES ($1, 2026, $2, 1)`, [b.companyId, bo])).rejects.toMatchObject({ code: '23505' })
    await expect(getPool().query(`INSERT INTO public.ku31_specification_numbers (company_id, income_year, party_id, specification_number) VALUES ($1, 2026, $2, 2)`, [b.companyId, anna])).rejects.toMatchObject({ code: '23505' })
    await expect(getPool().query(`INSERT INTO public.ku31_specification_numbers (company_id, income_year, party_id, specification_number) VALUES ($1, 2026, $2, 0)`, [b.companyId, bo])).rejects.toMatchObject({ code: '23514' })
  })

  it('has no column for a personnummer in any capital table', async () => {
    const res = await getPool().query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('dividends', 'dividend_distributions', 'ku31_filings', 'ku31_specification_numbers', 'shareholder_contributions', 'capital_changes')
          AND (column_name ILIKE '%personnummer%' OR column_name ILIKE '%personal_number%')`,
    )
    expect(res.rows).toEqual([])
  })
})

describe('checks expanded by the migration', () => {
  it('accepts the capital pending operation types', async () => {
    for (const type of ['create_dividend', 'book_dividend', 'pay_dividend', 'cancel_dividend', 'create_shareholder_contribution', 'create_capital_change', 'book_capital_change']) {
      const client = await getPool().connect()
      try {
        await client.query('BEGIN')
        await client.query(`INSERT INTO public.pending_operations (user_id, company_id, operation_type, title) VALUES ($1, $2, $3, 'test')`, [a.userId, a.companyId, type])
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    }
  })
})
