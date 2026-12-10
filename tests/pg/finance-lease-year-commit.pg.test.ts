/**
 * pg-real tests for 20261210022320_finance_lease_year_commit.sql: a year of
 * the lessee's finansiella leasingavtal is booked in one transaction, and the
 * link to a lease's booked start is the register's own.
 *
 * Pinned here:
 *   - commit_finance_lease_year numbers the start of each new lease and the
 *     year-end adjustment, links each start to its lease and records the
 *     year, all or none; a call with nothing to post records no year, so a
 *     lease added later can still be booked with it;
 *   - a second booking of the year, after the first or at the same time (a
 *     retry, a double click), is refused before any number is drawn;
 *   - it is refused in a year not reported under K3, without the company's
 *     choice, in a locked year, behind the lock date, when the register
 *     changed since the year was computed, and for a draft that books an
 *     account outside the leases; a viewer cannot call it;
 *   - a session cannot clear, set or move a lease's start link, so a booked
 *     lease cannot be made deletable; the foreign key still clears the link
 *     when its verifikat is removed;
 *   - a lease the register can never book (begun before the first K3 year,
 *     or in a year booked without it) stops each later year until a writer
 *     deletes it, which its unbooked start allows;
 *   - a session cannot record a year by hand.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompanyMember,
  insertFiscalPeriod,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from './fixtures'

type Company = { userId: string; companyId: string; fiscalPeriodId: string }
type Line = [account: string, debit: number, credit: number]

/** A company whose 2026 is reported under K3, with the capitalisation chosen unless `chosen` is false. */
async function k3Company(options: { chosen?: boolean } = {}): Promise<Company> {
  const company = await seedCompany()
  await getPool().query(`UPDATE public.companies SET accounting_framework = 'k3' WHERE id = $1`, [company.companyId])
  await getPool().query(`UPDATE public.fiscal_period_frameworks SET framework = 'k3' WHERE fiscal_period_id = $1`, [
    company.fiscalPeriodId,
  ])
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, finance_lease_capitalisation) VALUES ($1, $2, $3)`,
    [company.userId, company.companyId, options.chosen ?? true],
  )
  return company
}

async function insertLease(
  company: Company,
  options: { startDate?: string; initialEntryId?: string | null } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.finance_leases
       (id, company_id, user_id, name, start_date, fair_value, payment, number_of_payments, periods_per_year,
        payments_in_advance, annual_rate_percent, useful_life_months, asset_account,
        accumulated_depreciation_account, liability_account, lease_cost_account, initial_entry_id)
     VALUES ($1, $2, $3, 'Grävmaskin', $4, 100000, 40000, 3, 1, false, 10, 60,
             '1227', '1229', '2399', '5220', $5)`,
    [id, company.companyId, company.userId, options.startDate ?? '2026-01-01', options.initialEntryId ?? null],
  )
  return id
}

async function insertDraft(company: Company, sourceType: 'system' | 'year_end', entryDate: string, lines: Line[]) {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
     VALUES ($1, $2, $3, $4, 0, 'A', $5, 'Finansiellt leasingavtal', $6, 'draft')`,
    [id, company.userId, company.companyId, company.fiscalPeriodId, entryDate, sourceType],
  )
  for (const [account, debit, credit] of lines) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, $2, $3, $4)`,
      [id, account, debit, credit],
    )
  }
  return id
}

/** The start of a lease begun 2026-01-01: the asset against the liability (K3 20.5). */
const startDraft = (company: Company, entryDate = '2026-01-01', lines: Line[] = [['1227', 99474.08, 0], ['2399', 0, 99474.08]]) =>
  insertDraft(company, 'system', entryDate, lines)

/** The year-end adjustment on balansdagen: the payments moved to interest and amortisation, and the depreciation. */
const yearEndDraft = (company: Company) =>
  insertDraft(company, 'year_end', '2026-12-31', [
    ['2399', 30052.59, 0],
    ['8419', 9947.41, 0],
    ['5220', 0, 40000],
    ['7836', 19894.82, 0],
    ['1229', 0, 19894.82],
  ])

const COMMIT_SQL = `SELECT * FROM public.commit_finance_lease_year($1::uuid, $2::uuid, $3::jsonb, $4::uuid)`

function commit(
  company: Company,
  starts: Array<{ lease_id: string; entry_id: string }>,
  yearEndId: string | null,
  client?: PoolClient,
) {
  return (client ?? getPool()).query<{ entry_id: string; voucher_number: number }>(COMMIT_SQL, [
    company.companyId,
    company.fiscalPeriodId,
    JSON.stringify(starts),
    yearEndId,
  ])
}

/** Another fiscal year of the company, reported under `framework`. */
async function addYear(company: Company, year: number, framework: 'k2' | 'k3'): Promise<string> {
  const id = await insertFiscalPeriod({
    userId: company.userId,
    companyId: company.companyId,
    name: String(year),
    periodStart: `${year}-01-01`,
    periodEnd: `${year}-12-31`,
  })
  await getPool().query(`UPDATE public.fiscal_period_frameworks SET framework = $2 WHERE fiscal_period_id = $1`, [
    id,
    framework,
  ])
  return id
}

type Starts = Array<{ lease_id: string; entry_id: string }>

/** A booking of another fiscal year than the seeded one. */
function commitYear(company: Company, fiscalPeriodId: string, starts: Starts) {
  return getPool().query(COMMIT_SQL, [company.companyId, fiscalPeriodId, JSON.stringify(starts), null])
}

/** A lease begun on `startDate` in the fiscal year `fiscalPeriodId`, with its start drafted on that day. */
async function leaseWithStart(company: Company, fiscalPeriodId: string, startDate: string) {
  const leaseId = await insertLease(company, { startDate })
  const entryId = await startDraft({ ...company, fiscalPeriodId }, startDate)
  return { lease_id: leaseId, entry_id: entryId }
}

/**
 * A writer deletes the lease (through the delete policy) and books the year
 * in the same session, which withUserContext rolls back afterwards: what was
 * deleted, the year's record the booking wrote and the starts it linked.
 */
async function deleteThenBook(company: Company, leaseId: string, fiscalPeriodId: string, starts: Starts) {
  await setActiveCompany(company.userId, company.companyId)
  return withUserContext(company.userId, async (client) => {
    const deleted = (await client.query(`DELETE FROM public.finance_leases WHERE id = $1`, [leaseId])).rowCount
    await client.query(COMMIT_SQL, [company.companyId, fiscalPeriodId, JSON.stringify(starts), null])
    const { rows } = await client.query(
      `SELECT journal_entry_id FROM public.finance_lease_postings WHERE company_id = $1 AND fiscal_period_id = $2`,
      [company.companyId, fiscalPeriodId],
    )
    const linked = await client.query(`SELECT initial_entry_id FROM public.finance_leases WHERE id = ANY($1::uuid[])`, [
      starts.map((start) => start.lease_id),
    ])
    return { deleted, record: rows[0] ?? null, linked: linked.rows.map((row) => row.initial_entry_id) }
  })
}

async function statuses(ids: string[]): Promise<string[]> {
  const { rows } = await getPool().query<{ id: string; status: string }>(
    `SELECT id, status FROM public.journal_entries WHERE id = ANY($1::uuid[])`,
    [ids],
  )
  return ids.map((id) => rows.find((r) => r.id === id)?.status ?? 'missing')
}

async function claimOf(company: Company): Promise<{ journal_entry_id: string | null } | null> {
  const { rows } = await getPool().query<{ journal_entry_id: string | null }>(
    `SELECT journal_entry_id FROM public.finance_lease_postings WHERE company_id = $1 AND fiscal_period_id = $2`,
    [company.companyId, company.fiscalPeriodId],
  )
  return rows[0] ?? null
}

async function startLinkOf(leaseId: string): Promise<string | null> {
  const { rows } = await getPool().query<{ initial_entry_id: string | null }>(
    `SELECT initial_entry_id FROM public.finance_leases WHERE id = $1`,
    [leaseId],
  )
  return rows[0].initial_entry_id
}

async function postedCount(company: Company): Promise<number> {
  const { rows } = await getPool().query<{ n: string }>(
    `SELECT count(*) AS n FROM public.journal_entries WHERE company_id = $1 AND status = 'posted'`,
    [company.companyId],
  )
  return Number(rows[0].n)
}

/** A posted verifikat of the company, numbered outside the A series the function draws from. */
let handNumber = 900
const postedEntry = (company: Company) =>
  insertPostedJournalEntry({ ...company, voucherSeries: 'Z', voucherNumber: handNumber++ })

describe('commit_finance_lease_year', () => {
  it('numbers each new start and the year-end, links the starts and records the year, in one call', async () => {
    const company = await k3Company()
    const leaseId = await insertLease(company)
    const start = await startDraft(company)
    const yearEnd = await yearEndDraft(company)

    const { rows } = await commit(company, [{ lease_id: leaseId, entry_id: start }], yearEnd)

    expect(rows).toEqual([
      { entry_id: start, voucher_number: 1 },
      { entry_id: yearEnd, voucher_number: 2 },
    ])
    expect(await statuses([start, yearEnd])).toEqual(['posted', 'posted'])
    expect(await startLinkOf(leaseId)).toBe(start)
    expect(await claimOf(company)).toEqual({ journal_entry_id: yearEnd })
  })

  it('refuses a second booking of the year and draws no number for it', async () => {
    const company = await k3Company()
    const leaseId = await insertLease(company)
    await commit(company, [{ lease_id: leaseId, entry_id: await startDraft(company) }], await yearEndDraft(company))

    // The retry drafts the year-end again; the start is booked already.
    const again = await yearEndDraft(company)
    await expect(commit(company, [], again)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FINANCE_LEASE_YEAR_ALREADY_POSTED',
    })
    expect(await statuses([again])).toEqual(['draft'])
    expect(await postedCount(company)).toBe(2)
    const { rows } = await getPool().query<{ last_number: number }>(
      `SELECT last_number FROM public.voucher_sequences WHERE company_id = $1 AND voucher_series = 'A'`,
      [company.companyId],
    )
    expect(rows).toEqual([{ last_number: 2 }])
  })

  it('refuses the second of two bookings at the same time (a double click): it waits for the first and books nothing', async () => {
    const company = await k3Company()
    const leaseId = await insertLease(company)
    const first = { start: await startDraft(company), yearEnd: await yearEndDraft(company) }
    const second = { start: await startDraft(company), yearEnd: await yearEndDraft(company) }

    const a = await getPool().connect()
    const b = await getPool().connect()
    try {
      await a.query('BEGIN')
      await commit(company, [{ lease_id: leaseId, entry_id: first.start }], first.yearEnd, a)
      const late = commit(company, [{ lease_id: leaseId, entry_id: second.start }], second.yearEnd, b).then(
        () => 'booked',
        (error: { code?: string; message?: string }) => `${error.code} ${error.message}`,
      )
      // The second call waits on the company's posting lock while the first is open.
      const settled = await Promise.race([late, new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])
      expect(settled).toBe('waiting')
      await a.query('COMMIT')
      expect(await late).toBe('PT409 FINANCE_LEASE_YEAR_ALREADY_POSTED')
    } finally {
      a.release()
      b.release()
    }
    expect(await statuses([first.start, first.yearEnd, second.start, second.yearEnd])).toEqual([
      'posted',
      'posted',
      'draft',
      'draft',
    ])
    expect(await startLinkOf(leaseId)).toBe(first.start)
  })

  it('is refused in a year reported under K2, where every lease is operational, and records nothing', async () => {
    const company = await k3Company()
    await getPool().query(`UPDATE public.fiscal_period_frameworks SET framework = 'k2' WHERE fiscal_period_id = $1`, [
      company.fiscalPeriodId,
    ])
    const leaseId = await insertLease(company)
    const start = await startDraft(company)
    const yearEnd = await yearEndDraft(company)
    await expect(commit(company, [{ lease_id: leaseId, entry_id: start }], yearEnd)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FINANCE_LEASE_NOT_K3',
    })
    expect(await statuses([start, yearEnd])).toEqual(['draft', 'draft'])
    expect(await startLinkOf(leaseId)).toBeNull()
    expect(await claimOf(company)).toBeNull()
  })

  it('is refused while the company keeps the 20.29 relief', async () => {
    const company = await k3Company({ chosen: false })
    await expect(commit(company, [], await yearEndDraft(company))).rejects.toMatchObject({
      code: 'PT409',
      message: 'FINANCE_LEASE_NOT_ENABLED',
    })
    expect(await claimOf(company)).toBeNull()
  })

  it('is refused in a locked year and behind the lock date, as every posting is', async () => {
    const company = await k3Company()
    const yearEnd = await yearEndDraft(company)
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [company.fiscalPeriodId])
    await expect(commit(company, [], yearEnd)).rejects.toMatchObject({
      code: '23514',
      message: 'Cannot book finance leases in a locked or closed fiscal period',
    })
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = NULL WHERE id = $1`, [company.fiscalPeriodId])
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-12-31' WHERE company_id = $1`, [
      company.companyId,
    ])
    await expect(commit(company, [], yearEnd)).rejects.toMatchObject({
      code: '23514',
      message: 'Bookkeeping is locked through 2026-12-31',
    })
    expect(await statuses([yearEnd])).toEqual(['draft'])
    expect(await claimOf(company)).toBeNull()
  })

  it('is refused when a lease that began by balansdagen is left out, or its start is booked already', async () => {
    const company = await k3Company()
    const included = await insertLease(company)
    const leftOut = await insertLease(company, { startDate: '2026-06-01' })
    const start = await startDraft(company)
    await expect(commit(company, [{ lease_id: included, entry_id: start }], await yearEndDraft(company))).rejects.toMatchObject({
      code: 'PT409',
      message: 'FINANCE_LEASE_STALE',
    })
    expect(await startLinkOf(included)).toBeNull()
    expect(await startLinkOf(leftOut)).toBeNull()

    const other = await k3Company()
    const booked = await insertLease(other, { initialEntryId: await postedEntry(other) })
    await expect(commit(other, [{ lease_id: booked, entry_id: await startDraft(other) }], null)).rejects.toMatchObject({
      code: 'PT409',
      message: 'FINANCE_LEASE_STALE',
    })
    expect(await claimOf(other)).toBeNull()
  })

  it('refuses a draft that books an account outside the leases, or is dated off its start', async () => {
    const company = await k3Company()
    const leaseId = await insertLease(company)
    const stray = await startDraft(company, '2026-01-01', [['1930', 99474.08, 0], ['2399', 0, 99474.08]])
    await expect(commit(company, [{ lease_id: leaseId, entry_id: stray }], null)).rejects.toMatchObject({ code: '23514' })
    const offDay = await startDraft(company, '2026-02-01')
    await expect(commit(company, [{ lease_id: leaseId, entry_id: offDay }], null)).rejects.toMatchObject({ code: '22023' })
    expect(await statuses([stray, offDay])).toEqual(['draft', 'draft'])
    expect(await claimOf(company)).toBeNull()
  })

  it('records no year for a call with nothing to post, so a lease added later can be booked with the year', async () => {
    const company = await k3Company()
    const { rows } = await commit(company, [], null)
    expect(rows).toEqual([])
    expect(await claimOf(company)).toBeNull()

    const added = await leaseWithStart(company, company.fiscalPeriodId, '2026-06-01')
    expect((await commit(company, [added], null)).rows).toEqual([{ entry_id: added.entry_id, voucher_number: 1 }])
    expect(await claimOf(company)).toEqual({ journal_entry_id: null })
    expect(await startLinkOf(added.lease_id)).toBe(added.entry_id)
  })

  it('books for a writing member and refuses a viewer', async () => {
    const company = await k3Company()
    await setActiveCompany(company.userId, company.companyId)
    const leaseId = await insertLease(company)
    const start = await startDraft(company)
    const viewerId = await insertAuthUser()
    await insertCompanyMember({ companyId: company.companyId, userId: viewerId, role: 'viewer' })
    await expect(withUserContext(viewerId, (client) => commit(company, [{ lease_id: leaseId, entry_id: start }], null, client))).rejects.toMatchObject({
      code: '42501',
    })
    const booked = await withUserContext(company.userId, async (client) => {
      const { rows } = await commit(company, [{ lease_id: leaseId, entry_id: start }], null, client)
      const link = await client.query(`SELECT initial_entry_id FROM public.finance_leases WHERE id = $1`, [leaseId])
      return { rows, link: link.rows[0].initial_entry_id }
    })
    expect(booked).toEqual({ rows: [{ entry_id: start, voucher_number: 1 }], link: start })
  })
})

describe('the start link of a finance lease', () => {
  it('cannot be cleared by a writing member, so a booked lease cannot be deleted', async () => {
    const company = await k3Company()
    const leaseId = await insertLease(company, { initialEntryId: await postedEntry(company) })
    await expect(
      withUserContext(company.userId, async (client) => {
        await client.query(`UPDATE public.finance_leases SET initial_entry_id = NULL WHERE id = $1`, [leaseId])
        return (await client.query(`DELETE FROM public.finance_leases WHERE id = $1`, [leaseId])).rowCount
      }),
    ).rejects.toMatchObject({ code: '42501' })
    expect(await startLinkOf(leaseId)).not.toBeNull()
  })

  it('cannot be set or moved by a writing member: only the booking of the start writes it', async () => {
    const company = await k3Company()
    const posted = await postedEntry(company)
    const unbooked = await insertLease(company)
    await expect(withUserContext(company.userId, (client) =>
      client.query(`UPDATE public.finance_leases SET initial_entry_id = $2 WHERE id = $1`, [unbooked, posted]),
    )).rejects.toMatchObject({ code: '42501' })

    const booked = await insertLease(company, { initialEntryId: posted })
    const other = await postedEntry(company)
    await expect(withUserContext(company.userId, (client) =>
      client.query(`UPDATE public.finance_leases SET initial_entry_id = $2 WHERE id = $1`, [booked, other]),
    )).rejects.toMatchObject({ code: '42501' })

    await expect(withUserContext(company.userId, (client) => client.query(
      `INSERT INTO public.finance_leases
         (company_id, user_id, name, start_date, fair_value, payment, number_of_payments, periods_per_year,
          annual_rate_percent, useful_life_months, asset_account, accumulated_depreciation_account,
          liability_account, lease_cost_account, initial_entry_id)
       VALUES ($1, $2, 'Bil', '2026-01-01', 100000, 3000, 36, 12, 6, 60, '1227', '1229', '2399', '5220', $3)`,
      [company.companyId, company.userId, posted],
    ))).rejects.toMatchObject({ code: '42501' })

    // Every other column stays the writer's, as before.
    const renamed = await withUserContext(company.userId, async (client) =>
      (await client.query(`UPDATE public.finance_leases SET name = 'Hjullastare' WHERE id = $1`, [booked])).rowCount)
    expect(renamed).toBe(1)
  })

  it('still clears when its verifikat is removed', async () => {
    const company = await k3Company()
    await setActiveCompany(company.userId, company.companyId)
    // Removed from a session: the foreign key's ON DELETE SET NULL runs as
    // the table's owner, as it does for the destructive paths.
    const draft = await startDraft(company)
    const leaseId = await insertLease(company, { initialEntryId: draft })
    const link = await withUserContext(company.userId, async (client) => {
      // The flag the destructive paths set; a verifikat is never deleted otherwise.
      await client.query(`SELECT set_config('gnubok.allow_delete', 'true', true)`)
      await client.query(`DELETE FROM public.journal_entries WHERE id = $1`, [draft])
      return (await client.query(`SELECT initial_entry_id FROM public.finance_leases WHERE id = $1`, [leaseId])).rows[0]
        .initial_entry_id
    })
    expect(link).toBeNull()
  })
})

describe('a lease the register can never book', () => {
  it('began before the first K3 year: it stops the K3 year until a writer deletes it', async () => {
    const company = await k3Company()
    await addYear(company, 2025, 'k2')
    const leaseId = await insertLease(company, { startDate: '2025-06-01' })
    const added = await leaseWithStart(company, company.fiscalPeriodId, '2026-01-01')

    await expect(commit(company, [added], null)).rejects.toMatchObject({ code: 'PT409', message: 'FINANCE_LEASE_STALE' })
    expect(await claimOf(company)).toBeNull()

    expect(await deleteThenBook(company, leaseId, company.fiscalPeriodId, [added])).toEqual({
      deleted: 1,
      record: { journal_entry_id: null },
      linked: [added.entry_id],
    })
  })

  it('began in a year booked without it: it stops the next year until a writer deletes it', async () => {
    const company = await k3Company()
    await commit(company, [await leaseWithStart(company, company.fiscalPeriodId, '2026-01-01')], null)
    const next = await addYear(company, 2027, 'k3')
    const leaseId = await insertLease(company, { startDate: '2026-06-01' })
    const added = await leaseWithStart(company, next, '2027-01-01')

    await expect(commitYear(company, next, [added])).rejects.toMatchObject({ code: 'PT409', message: 'FINANCE_LEASE_STALE' })

    expect(await deleteThenBook(company, leaseId, next, [added])).toEqual({
      deleted: 1,
      record: { journal_entry_id: null },
      linked: [added.entry_id],
    })
  })
})

describe('the record of a booked year', () => {
  it('is written by commit_finance_lease_year alone: a writer cannot insert it by hand', async () => {
    const company = await k3Company()
    await expect(withUserContext(company.userId, (client) => client.query(
      `INSERT INTO public.finance_lease_postings (company_id, fiscal_period_id) VALUES ($1, $2)`,
      [company.companyId, company.fiscalPeriodId],
    ))).rejects.toMatchObject({ code: '42501' })
    expect(await claimOf(company)).toBeNull()

    // The year still books, and the writer still reads that it is booked.
    await commit(company, [await leaseWithStart(company, company.fiscalPeriodId, '2026-01-01')], null)
    const seen = await withUserContext(company.userId, async (client) =>
      (await client.query(`SELECT id FROM public.finance_lease_postings WHERE company_id = $1`, [company.companyId])).rowCount)
    expect(seen).toBe(1)
  })
})
