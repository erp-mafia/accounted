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

import { bookDividend } from '@/lib/bolaget/capital/dividends'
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
