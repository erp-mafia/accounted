/**
 * Two approvals of the same dividend at once book it once, with every
 * recipient. bookDividend (lib/bolaget/capital/dividends.ts) used to write
 * the split per holder (a delete, then one insert per holder) and only then
 * claim the dividend, each call committed on its own. An approval that
 * cleared the split after the other had written it, and came back to write
 * its own after the other had claimed the dividend, was refused by
 * dividend_distributions_guard: the dividend stood booked with no
 * recipients, and KU31 and K10 had no amount for anyone.
 *
 * Over a real PostgREST and Postgres, the requests of the two approvals held
 * back to play that order. Nothing in the books is faked.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// The register's parties are read with the service client, here the harness's own.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => createToolPgClient(),
}))

import { bookDividend, cancelDividend, payDividend } from '@/lib/bolaget/capital/dividends'
import { reverseCapitalEntry } from '@/lib/bolaget/capital/postings'
import { whenInitialized } from '@/lib/initialized'
import type { OperationContext } from '@/lib/operations/types'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Company = Awaited<ReturnType<typeof seedCompany>>

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

async function party(company: Company, name: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.parties (id, company_id, user_id, display_name, kind, origin) VALUES ($1, $2, $3, $4, 'person', 'bolaget')`,
    [id, company.companyId, company.userId, name],
  )
  return id
}

/** 500 000 kr of free equity at the end of 2025, two holders of 600 and 400 shares, and 100 kr a share decided. */
async function companyWithDecidedDividend() {
  const company = await seedCompany()
  const pool = getPool()
  const prior = await insertFiscalPeriod({ userId: company.userId, companyId: company.companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
  const opening = randomUUID()
  const connection = await pool.connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `INSERT INTO public.journal_entries (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       VALUES ($1, $2, $3, $4, 1, 'A', '2025-12-31', 'Eget kapital', 'manual', 'posted')`,
      [opening, company.userId, company.companyId, prior],
    )
    await connection.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, '1930', 500000, 0), ($1, '2091', 0, 500000)`,
      [opening],
    )
    await connection.query('COMMIT')
  } finally {
    connection.release()
  }
  const classId = randomUUID()
  await pool.query(`INSERT INTO public.share_classes (id, company_id, code) VALUES ($1, $2, 'A')`, [classId, company.companyId])
  const anna = await party(company, 'Anna Ek')
  const bo = await party(company, 'Bo Ek')
  for (const [holder, start, end] of [[anna, 1, 600], [bo, 601, 1000]] as const) {
    await pool.query(
      `INSERT INTO public.share_register_events (company_id, event_date, kind, share_class_id, to_party_id, range_start, range_end, created_by)
       VALUES ($1, '2025-01-01', 'ingaende', $2, $3, $4, $5, $6)`,
      [company.companyId, classId, holder, start, end, company.userId],
    )
  }
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO public.dividends
       (company_id, decided_on, decided_by, total_amount, amount_per_share, record_date, record_date_basis, payment_date, prudence_confirmed, created_by)
     VALUES ($1, '2026-05-01', 'arsstamma', 100000, 100, '2026-05-01', 'decision_date', '2026-05-15', true, $2)
     RETURNING id`,
    [company.companyId, company.userId],
  )
  return { ...company, dividendId: rows[0]!.id, anna, bo }
}

/** Resolves once `open` is called. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { open, opened }
}

describe('two approvals of the same dividend at once', () => {
  it('books it once, with every recipient', async () => {
    const company = await companyWithDecidedDividend()
    const log = { warn() {}, error() {}, info() {}, debug() {} } as never
    const ctx = (supabase: unknown): OperationContext => ({ supabase: supabase as never, companyId: company.companyId, userId: company.userId, log })

    const firstSplit = gate()
    const secondCleared = gate()
    const firstClaimed = gate()
    let written = 0
    const first = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (method === 'PATCH' && url.includes('/dividends?')) await secondCleared.opened
      },
      afterResponse: async (method, url) => {
        if (method === 'POST' && url.includes('/dividend_distributions') && (written += 1) === 2) firstSplit.open()
        if (method === 'PATCH' && url.includes('/dividends?')) firstClaimed.open()
      },
    })
    const second = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (method === 'DELETE' && url.includes('/dividend_distributions')) await firstSplit.opened
        if (method === 'POST' && url.includes('/dividend_distributions')) await firstClaimed.opened
      },
      afterResponse: async (method, url) => {
        if (method === 'DELETE' && url.includes('/dividend_distributions')) secondCleared.open()
      },
    })

    // An approval that is over holds nobody back.
    const outcomes = await Promise.allSettled([
      bookDividend(ctx(first), { dividend_id: company.dividendId }, { dryRun: false }).finally(() => { firstSplit.open(); firstClaimed.open() }),
      bookDividend(ctx(second), { dividend_id: company.dividendId }, { dryRun: false }).finally(() => secondCleared.open()),
    ])
    const answers = outcomes.map((o) => (o.status === 'rejected' ? String(o.reason) : o.value.ok ? 'booked' : o.value.code))
    expect(answers.sort()).toEqual(['DIVIDEND_STATUS_INVALID', 'booked'])

    const booked = await getPool().query(`SELECT status, decision_entry_id IS NOT NULL AS posted FROM public.dividends WHERE id = $1`, [company.dividendId])
    expect(booked.rows).toEqual([{ status: 'booked', posted: true }])
    const vouchers = await getPool().query(
      `SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND entry_date = '2026-05-01' AND status = 'posted'`,
      [company.companyId],
    )
    expect(vouchers.rows).toEqual([{ n: 1 }])
    const split = await getPool().query(`SELECT party_id, amount::int FROM public.dividend_distributions WHERE dividend_id = $1 ORDER BY amount DESC`, [company.dividendId])
    expect(split.rows).toEqual([{ party_id: company.anna, amount: 60_000 }, { party_id: company.bo, amount: 40_000 }])
  })
})

const silent = { warn() {}, error() {}, info() {}, debug() {} } as never
const contextOf = (company: Company, supabase: unknown): OperationContext => ({ supabase: supabase as never, companyId: company.companyId, userId: company.userId, log: silent })

/** A client that loses the answer to the first request `lost` names, once the database has carried it out. */
function clientLosing(lost: (method: string, url: string) => boolean) {
  let done = false
  return createToolPgClient({
    afterResponse: async (method, url) => {
      if (done || !lost(method, url)) return
      done = true
      throw new Error('the connection was dropped')
    },
  })
}

/** The claim as it stands once nobody can still be working on it. */
async function ageClaim(dividendId: string) {
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query('SET LOCAL session_replication_role = replica')
    await connection.query(`UPDATE public.dividends SET updated_at = now() - interval '1 hour' WHERE id = $1`, [dividendId])
    await connection.query('COMMIT')
  } finally {
    connection.release()
  }
}

async function dividendRow(dividendId: string) {
  const { rows } = await getPool().query<{ status: string; decision: string | null; payout: string | null }>(
    `SELECT d.status, decision.status AS decision, payout.status AS payout
       FROM public.dividends d
       LEFT JOIN public.journal_entries decision ON decision.id = d.decision_entry_id
       LEFT JOIN public.journal_entries payout ON payout.id = d.payout_entry_id
      WHERE d.id = $1`,
    [dividendId],
  )
  return rows[0]!
}

async function standing(company: Company, description: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND description LIKE $2 AND status = 'posted'`,
    [company.companyId, `${description}%`],
  )
  return rows[0]!.n
}

describe('an answer lost on the way back', () => {
  it('to the claim: the dividend can be booked again, once', async () => {
    const company = await companyWithDecidedDividend()
    const lost = clientLosing((_, url) => url.includes('/rpc/claim_dividend_booking'))
    await expect(bookDividend(contextOf(company, lost), { dividend_id: company.dividendId }, { dryRun: false })).rejects.toThrow()
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'booked', decision: null, payout: null })
    expect(await standing(company, 'Beslutad utdelning')).toBe(0)

    await ageClaim(company.dividendId)
    const again = await bookDividend(contextOf(company, createToolPgClient()), { dividend_id: company.dividendId }, { dryRun: false })
    expect(again).toMatchObject({ ok: true, data: { status: 'booked' } })
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'booked', decision: 'posted', payout: null })
    expect(await standing(company, 'Beslutad utdelning')).toBe(1)
  })

  it('to the posting: the verifikat that stands is the dividend\'s, and no second one is booked', async () => {
    const company = await companyWithDecidedDividend()
    const lost = clientLosing((_, url) => url.includes('/rpc/commit_journal_entry'))
    const first = await bookDividend(contextOf(company, lost), { dividend_id: company.dividendId }, { dryRun: false }).catch((error: Error) => error)
    await ageClaim(company.dividendId)
    await bookDividend(contextOf(company, createToolPgClient()), { dividend_id: company.dividendId }, { dryRun: false })
    expect(await standing(company, 'Beslutad utdelning')).toBe(1)
    expect(first).toMatchObject({ ok: true, data: { status: 'booked' } })
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'booked', decision: 'posted', payout: null })
  })

  it('to the name of the draft: nothing is posted, and the dividend is decided again at once', async () => {
    const company = await companyWithDecidedDividend()
    const lost = clientLosing((method, url) => method === 'PATCH' && url.includes('/dividends?'))
    await expect(bookDividend(contextOf(company, lost), { dividend_id: company.dividendId }, { dryRun: false })).rejects.toThrow()
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'decided', decision: null, payout: null })
    expect(await bookDividend(contextOf(company, createToolPgClient()), { dividend_id: company.dividendId }, { dryRun: false })).toMatchObject({ ok: true })
    expect(await standing(company, 'Beslutad utdelning')).toBe(1)
  })

  it('to a payout: the claim and the posting each leave one payout', async () => {
    for (const lose of [(method: string, url: string) => method === 'PATCH' && url.includes('/dividends?'), (_: string, url: string) => url.includes('/rpc/commit_journal_entry')]) {
      const company = await companyWithDecidedDividend()
      const whole = contextOf(company, createToolPgClient())
      await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun: false })
      await payDividend(contextOf(company, clientLosing(lose)), { dividend_id: company.dividendId }, { dryRun: false }).catch(() => null)
      await ageClaim(company.dividendId)
      await payDividend(whole, { dividend_id: company.dividendId, book_new: true }, { dryRun: false })
      expect(await dividendRow(company.dividendId)).toEqual({ status: 'paid', decision: 'posted', payout: 'posted' })
      expect(await standing(company, 'Utbetald utdelning')).toBe(1)
    }
  })
})

describe('a booking that stopped halfway', () => {
  /** A booking whose process dies once its draft is named on the dividend: no later request is sent. */
  async function diesBeforePosting(company: Company & { dividendId: string }) {
    let dead = false
    const dying = createToolPgClient({
      beforeRequest: async () => {
        if (dead) throw new Error('the process is gone')
      },
      afterResponse: async (method, url) => {
        if (method === 'PATCH' && url.includes('/dividends?')) dead = true
      },
    })
    await expect(bookDividend(contextOf(company, dying), { dividend_id: company.dividendId }, { dryRun: false })).rejects.toThrow()
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'booked', decision: 'draft', payout: null })
  }

  it('is refused while it may be under way, then booked once, and the draft it left is cancelled', async () => {
    const company = await companyWithDecidedDividend()
    const whole = contextOf(company, createToolPgClient())
    await diesBeforePosting(company)
    expect(await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun: false })).toEqual({ ok: false, code: 'DIVIDEND_STEP_IN_PROGRESS' })
    expect(await payDividend(whole, { dividend_id: company.dividendId }, { dryRun: false })).toEqual({ ok: false, code: 'DIVIDEND_NOT_BOOKED' })
    await ageClaim(company.dividendId)
    expect(await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun: false })).toMatchObject({ ok: true })
    const entries = await getPool().query(`SELECT status FROM public.journal_entries WHERE company_id = $1 AND description LIKE 'Beslutad utdelning%' ORDER BY status`, [company.companyId])
    expect(entries.rows).toEqual([{ status: 'cancelled' }, { status: 'posted' }])
  })

  it('can be cancelled instead, with no verifikat', async () => {
    const company = await companyWithDecidedDividend()
    await diesBeforePosting(company)
    await ageClaim(company.dividendId)
    expect(await cancelDividend(contextOf(company, createToolPgClient()), { dividend_id: company.dividendId }, { dryRun: false })).toMatchObject({ ok: true, data: { status: 'cancelled', decision_reversal_entry_id: null } })
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'cancelled', decision: null, payout: null })
    expect(await standing(company, 'Beslutad utdelning')).toBe(0)
  })

  it.each([
    { where: 'before it names its draft', held: (method: string, url: string) => method === 'PATCH' && url.includes('/dividends?') },
    { where: 'before it posts', held: (_: string, url: string) => url.includes('/rpc/commit_journal_entry') },
  ])('and wakes up $where, after it was booked again, posts nothing', async ({ held }) => {
    const company = await companyWithDecidedDividend()
    const reached = gate()
    const released = gate()
    let holding = true
    const slow = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (!holding || !held(method, url)) return
        holding = false
        reached.open()
        await released.opened
      },
    })
    const stalled = bookDividend(contextOf(company, slow), { dividend_id: company.dividendId }, { dryRun: false }).then((o) => (o.ok ? 'booked' : o.code), () => 'threw')
    await reached.opened
    await ageClaim(company.dividendId)
    const again = await bookDividend(contextOf(company, createToolPgClient()), { dividend_id: company.dividendId }, { dryRun: false })
    released.open()
    expect(await stalled).not.toBe('booked')
    expect(again).toMatchObject({ ok: true })
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'booked', decision: 'posted', payout: null })
    expect(await standing(company, 'Beslutad utdelning')).toBe(1)
  })

  it('in a year locked since, waits for the year to be unlocked', async () => {
    const company = await companyWithDecidedDividend()
    const whole = contextOf(company, createToolPgClient())
    await diesBeforePosting(company)
    await ageClaim(company.dividendId)
    const lock = (at: string) => getPool().query(`UPDATE public.fiscal_periods SET locked_at = ${at} WHERE company_id = $1 AND '2026-05-01' BETWEEN period_start AND period_end`, [company.companyId])
    await lock('now()')
    for (const dryRun of [true, false]) {
      expect(await cancelDividend(whole, { dividend_id: company.dividendId }, { dryRun })).toMatchObject({ ok: false, code: 'DIVIDEND_STEP_PERIOD_LOCKED' })
      expect(await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun })).toMatchObject({ ok: false, code: 'DIVIDEND_STEP_PERIOD_LOCKED' })
    }
    await lock('NULL')
    expect(await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun: false })).toMatchObject({ ok: true })
    expect(await standing(company, 'Beslutad utdelning')).toBe(1)
  })

  it.each(['booked', 'decided'])('left %s beside a posted verifikat nothing names, is neither booked again nor cancelled until that one is reversed', async (left) => {
    const company = await companyWithDecidedDividend()
    const whole = contextOf(company, createToolPgClient())
    const booked = await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun: false })
    if (!booked.ok || booked.dryRun) throw new Error('not booked')
    // As the code before this one could leave it: posted, and the name never written.
    const connection = await getPool().connect()
    await connection.query('BEGIN')
    await connection.query('SET LOCAL session_replication_role = replica')
    await connection.query(`UPDATE public.dividends SET status = $2, decision_entry_id = NULL, updated_at = now() - interval '1 hour' WHERE id = $1`, [company.dividendId, left])
    await connection.query('COMMIT')
    connection.release()
    for (const dryRun of [true, false]) {
      expect(await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun })).toMatchObject({ ok: false, code: 'DIVIDEND_VOUCHER_UNLINKED' })
      expect(await cancelDividend(whole, { dividend_id: company.dividendId }, { dryRun })).toMatchObject({ ok: false, code: 'DIVIDEND_VOUCHER_UNLINKED' })
    }
    expect(await standing(company, 'Beslutad utdelning')).toBe(1)
    await reverseCapitalEntry({ supabase: whole.supabase, companyId: company.companyId, userId: company.userId, entryId: booked.data.decision_entry_id })
    expect(await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun: false })).toMatchObject({ ok: true })
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'booked', decision: 'posted', payout: null })
  })

  it('refused by the engine, leaves the dividend decided and no draft behind', async () => {
    const company = await companyWithDecidedDividend()
    const whole = contextOf(company, createToolPgClient())
    await getPool().query(`INSERT INTO public.company_settings (company_id, user_id, bookkeeping_locked_through) VALUES ($1, $2, '2026-05-31') ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = '2026-05-31'`, [company.companyId, company.userId])
    const refused = await bookDividend(whole, { dividend_id: company.dividendId }, { dryRun: false }).then((o) => o.ok, () => false)
    expect(refused).toBe(false)
    expect(await dividendRow(company.dividendId)).toEqual({ status: 'decided', decision: null, payout: null })
    const drafts = await getPool().query(`SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND status = 'draft'`, [company.companyId])
    expect(drafts.rows).toEqual([{ n: 0 }])
  })
})
