/**
 * A fiscal year's årsbokslut is posted once, also when two closes run at once:
 * a double click on Verkställ, two tabs, the app beside an API or MCP door.
 * executeYearEndClosing (lib/core/bookkeeping/year-end-service.ts) checks the
 * year, posts the closing verifikat, checks that the result accounts net to
 * zero and then locks and closes the year, each a request of its own. Before
 * refuse_second_year_closing (migration 20261221150000) both closes posted a
 * closing verifikat. When the second posted after the first had checked the
 * result accounts and before it locked the year, the year was closed with two
 * closing verifikat (the result carried to equity twice), the second close's
 * storno of its own was refused by the lock, and the next year got no
 * opening balance. Now the second close is refused where it posts, with
 * nothing of its own posted and no voucher number drawn.
 *
 * Over a real PostgREST and Postgres.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { userFacingCode } from '@/lib/errors/user-facing'
import { whenInitialized } from '@/lib/initialized'
import { linkBasisColumns } from '@/lib/links/stamp'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const previousPostingEvents = process.env.POSTING_EVENTS

beforeAll(async () => {
  // As production posts: every verifikat linked to the business event it books.
  process.env.POSTING_EVENTS = 'strict'
  await whenInitialized()
}, 180_000)

afterAll(() => {
  if (previousPostingEvents === undefined) delete process.env.POSTING_EVENTS
  else process.env.POSTING_EVENTS = previousPostingEvents
})

interface Company {
  userId: string
  companyId: string
  /** 2025, ended: the year closed here. */
  year: string
}

let voucherNumber = 0

/** A verifikat of the year as it stands in the ledger, written directly. */
async function book(company: Company, lines: Array<[string, number, number]>, entryDate: string): Promise<void> {
  const id = randomUUID()
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       VALUES ($1, $2, $3, $4, $5, 'A', $6, 'Försäljning och hyra', 'manual', 'posted')`,
      [id, company.userId, company.companyId, company.year, (voucherNumber += 1), entryDate],
    )
    for (const [account, debit, credit] of lines) {
      await connection.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, $2, $3, $4)`,
        [id, account, debit, credit],
      )
    }
    await connection.query('COMMIT')
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    connection.release()
  }
}

/** An aktiebolag whose 2025 has ended with a result of 200 000 kr; 2026 open, without IB. */
async function companyWithEndedYear(): Promise<Company> {
  const seed = await seedCompany()
  const year = await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
    name: '2025',
  })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type)
     VALUES ($1, $2, 'Bokslut AB', 'aktiebolag')`,
    [seed.userId, seed.companyId],
  )
  // The closing verifikat's accounts are in the chart already: two closes at
  // once would otherwise both add them, and the second fails on that before
  // it reaches what is tested here.
  await getPool().query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '2099', 'Årets resultat', 2, 'equity', 'credit'),
            ($1, $2, '8999', 'Årets resultat', 8, 'expense', 'debit')`,
    [seed.userId, seed.companyId],
  )
  const company = { userId: seed.userId, companyId: seed.companyId, year }
  // Numbered from 1 in each company's year, without a gap.
  voucherNumber = 0
  await book(company, [['1930', 300_000, 0], ['3001', 0, 300_000]], '2025-06-01')
  await book(company, [['5010', 100_000, 0], ['1930', 0, 100_000]], '2025-06-02')
  return company
}

/** The verifikat the close writes (not the ones booked above), cancelled drafts left out, in order. */
async function written(company: Company) {
  const { rows } = await getPool().query<{ year: string; description: string; status: string; voucher_number: number }>(
    `SELECT fp.name AS year, je.description, je.status, je.voucher_number
       FROM public.journal_entries je
       JOIN public.fiscal_periods fp ON fp.id = je.fiscal_period_id
      WHERE je.company_id = $1 AND je.source_type <> 'manual' AND je.status <> 'cancelled'
      ORDER BY fp.period_start, je.created_at`,
    [company.companyId],
  )
  return rows
}

function signal() {
  let fire!: () => void
  const fired = new Promise<void>((resolve) => {
    fire = resolve
  })
  return { fired, fire }
}

type Outcome = { ok: true } | { ok: false; error: unknown }

function settle(promise: Promise<unknown>): Promise<Outcome> {
  return promise.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  )
}

function close(client: ReturnType<typeof createToolPgClient>, company: Company) {
  return executeYearEndClosing(client, company.companyId, company.userId, company.year, () => ({
    linkBasis: linkBasisColumns('user_created'),
  }))
}

describe("a fiscal year's årsbokslut, posted once", () => {
  it('the second close posts after the first has checked the result accounts and before it locks the year: refused, the year closed once with its IB', async () => {
    const company = await companyWithEndedYear()
    // The first close has posted its closing verifikat and checked it: its
    // first change of the year (closing_entry_id). The second has read the
    // year as ready and waits to post until then. The first locks the year
    // (its second change) only once the second has been answered.
    const firstChecked = signal()
    const secondAnswered = signal()
    let changes = 0
    // Both closes read the year as ready before either writes: the first
    // posts only once the second waits at its own first write.
    const secondRead = signal()
    let firstHeld = false
    const first = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (!firstHeld && method === 'POST' && new URL(url).pathname === '/journal_entries') {
          firstHeld = true
          await secondRead.fired
        }
        if (method !== 'PATCH' || new URL(url).pathname !== '/fiscal_periods') return
        changes += 1
        if (changes === 2) await secondAnswered.fired
      },
      afterResponse: async (method, url) => {
        if (method === 'PATCH' && new URL(url).pathname === '/fiscal_periods' && changes === 1) firstChecked.fire()
      },
    })
    let held = false
    const second = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (held || method !== 'POST' || new URL(url).pathname !== '/journal_entries') return
        held = true
        secondRead.fire()
        await firstChecked.fired
      },
    })

    const secondRun = settle(close(second, company)).then((outcome) => {
      secondRead.fire()
      secondAnswered.fire()
      return outcome
    })
    const [firstOutcome, secondOutcome] = await Promise.all([settle(close(first, company)), secondRun])

    expect(held).toBe(true)
    expect(firstOutcome).toEqual({ ok: true })
    expect(secondOutcome.ok).toBe(false)
    expect(secondOutcome.ok === false && userFacingCode(secondOutcome.error)).toBe('CONFLICT')
    expect(await written(company)).toEqual([
      expect.objectContaining({ year: '2025', description: 'Årsbokslut 2025', status: 'posted', voucher_number: 1 }),
      expect.objectContaining({ year: '2026', description: 'Ingående balans 2026', status: 'posted' }),
      expect.objectContaining({ year: '2026', status: 'posted' }),
    ])
    // The refused close left no draft and drew no number.
    const { rows: drafts } = await getPool().query(
      `SELECT 1 FROM public.journal_entries WHERE company_id = $1 AND status = 'draft'`,
      [company.companyId],
    )
    expect(drafts).toEqual([])
    const { rows: periods } = await getPool().query<{ name: string; is_closed: boolean; has_ib: boolean }>(
      `SELECT name, is_closed, opening_balance_entry_id IS NOT NULL AS has_ib
         FROM public.fiscal_periods WHERE company_id = $1 ORDER BY period_start`,
      [company.companyId],
    )
    expect(periods).toEqual([
      { name: '2025', is_closed: true, has_ib: false },
      { name: '2026', is_closed: false, has_ib: true },
    ])
  })

  it('the second close commits its closing draft after the first has posted its own: refused where it posts, its draft cancelled, no number drawn', async () => {
    const company = await companyWithEndedYear()
    // The order that reaches the commit: both closes read the year as ready,
    // the second inserts its closing draft before the first posts, and it
    // commits only once the first has posted and checked its own (the first
    // change of the year, closing_entry_id). The first locks the year only
    // once the second has its answer.
    const secondDrafted = signal()
    const firstChecked = signal()
    const secondAnswered = signal()
    let firstHeld = false
    let changes = 0
    const first = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (!firstHeld && method === 'POST' && new URL(url).pathname === '/journal_entries') {
          firstHeld = true
          await secondDrafted.fired
        }
        if (method !== 'PATCH' || new URL(url).pathname !== '/fiscal_periods') return
        changes += 1
        if (changes === 2) await secondAnswered.fired
      },
      afterResponse: async (method, url) => {
        if (method === 'PATCH' && new URL(url).pathname === '/fiscal_periods' && changes === 1) firstChecked.fire()
      },
    })
    let drafted = false
    let committing = false
    const second = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (committing || method !== 'POST' || new URL(url).pathname !== '/rpc/commit_journal_entry') return
        committing = true
        await firstChecked.fired
      },
      afterResponse: async (method, url) => {
        if (drafted || method !== 'POST' || new URL(url).pathname !== '/journal_entries') return
        drafted = true
        secondDrafted.fire()
      },
    })

    const [firstOutcome, secondOutcome] = await Promise.all([
      settle(close(first, company)),
      settle(close(second, company)).then((outcome) => {
        secondDrafted.fire()
        secondAnswered.fire()
        return outcome
      }),
    ])

    expect({ drafted, committing }).toEqual({ drafted: true, committing: true })
    expect(firstOutcome).toEqual({ ok: true })
    expect(secondOutcome.ok === false && userFacingCode(secondOutcome.error)).toBe('CONFLICT')
    // Before refuse_second_year_closing: 2025 closed with two closing
    // verifikat and 2026 without an IB.
    expect(await written(company)).toEqual([
      expect.objectContaining({ year: '2025', description: 'Årsbokslut 2025', status: 'posted', voucher_number: 1 }),
      expect.objectContaining({ year: '2026', description: 'Ingående balans 2026', status: 'posted' }),
      expect.objectContaining({ year: '2026', status: 'posted' }),
    ])
    // The refused close's draft is cancelled, without a number.
    const { rows: refused } = await getPool().query<{ status: string; voucher_number: number }>(
      `SELECT status, voucher_number FROM public.journal_entries
        WHERE company_id = $1 AND description = 'Årsbokslut 2025' AND status <> 'posted'`,
      [company.companyId],
    )
    expect(refused).toEqual([{ status: 'cancelled', voucher_number: 0 }])
  })
})
