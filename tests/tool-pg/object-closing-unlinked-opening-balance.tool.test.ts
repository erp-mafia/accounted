/**
 * The next year's ingående balans split per project, when the year being
 * closed has an IB verifikat its period does not point at.
 *
 * "Märk som IB" (mark_entry_as_opening_balance) makes a posted verifikat on
 * the year's first day its ingående balans and leaves the period's
 * opening_balance_entry_id empty; a link that failed after posting leaves the
 * same. The reports read such a verifikat as the year's IB
 * (findUnlinkedOpeningBalance): on an account with earlier history it restates
 * the balance carried in and adds nothing. The balances per project the
 * year-end close splits the next IB on (compute_object_closing_balances) knew
 * an IB only by the pointer and counted the verifikat as a movement of the
 * year: the project opened the next year at its balance twice over, with the
 * difference on a line without a project.
 *
 * Judge: the closed year's trial balance filtered on the project, which is
 * what every report shows for it.
 *
 * Over a real PostgREST and Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetchObjectClosingBalances } from '@/lib/core/bookkeeping/opening-balance-split'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { whenInitialized } from '@/lib/initialized'
import { linkBasisColumns } from '@/lib/links/stamp'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Year = '2024' | '2025' | '2026'
/** Debit positive, credit negative; the last is the project the line is tagged with. */
type Line = [account: string, amount: number, project?: string]

interface Books {
  userId: string
  companyId: string
  years: Record<Year, string>
  /** Verifikat booked per year: numbered from 1 in each, without a gap. */
  booked: Record<Year, number>
}

const client = createToolPgClient()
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

function book(books: Books, year: Year, day: string, lines: Line[], sourceType = 'manual'): Promise<string> {
  return insertPostedJournalEntry({
    userId: books.userId,
    companyId: books.companyId,
    fiscalPeriodId: books.years[year],
    entryDate: `${year}-${day}`,
    voucherNumber: (books.booked[year] += 1),
    sourceType,
    lines: lines.map(([accountNumber, amount, project]) => ({
      accountNumber,
      debitAmount: Math.max(amount, 0),
      creditAmount: Math.max(-amount, 0),
      ...(project ? { dimensions: { '6': project } } : {}),
    })),
  })
}

/** An aktiebolag whose 2024 left work in progress and a receivable on two projects. 2025 and 2026 are open. */
async function booksWithProjects(): Promise<Books> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const year = (name: Year) =>
    insertFiscalPeriod({ userId, companyId, name, periodStart: `${name}-01-01`, periodEnd: `${name}-12-31` })
  const books: Books = {
    userId,
    companyId,
    years: { '2024': await year('2024'), '2025': await year('2025'), '2026': fiscalPeriodId },
    booked: { '2024': 0, '2025': 0, '2026': 0 },
  }
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type)
     VALUES ($1, $2, 'Projektbolaget AB', 'aktiebolag')`,
    [userId, companyId],
  )
  // Projekt (6) carries its balances over a year-end, kostnadsställe (1) does not.
  await getPool().query('SELECT public.ensure_company_dimensions($1)', [companyId])
  await book(books, '2024', '03-01', [['1930', 100_000], ['2081', -100_000]])
  await book(books, '2024', '06-01', [['1470', 40_000, 'P1'], ['1470', 8_000, 'P2'], ['1510', 12_000, 'P2'], ['1930', -60_000]])
  return books
}

/** The balances 2024 closed with, each on its project: what an IB verifikat for 2025 names. */
const CLOSED_2024: Line[] = [
  ['1930', 40_000],
  ['1470', 40_000, 'P1'],
  ['1470', 8_000, 'P2'],
  ['1510', 12_000, 'P2'],
  ['2081', -100_000],
]

/** "Märk som IB", as the owner. */
async function markAsOpeningBalance(books: Books, entryId: string): Promise<void> {
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
      [JSON.stringify({ sub: books.userId, role: 'authenticated' }), books.userId],
    )
    await connection.query('SET LOCAL ROLE authenticated')
    await connection.query('SELECT public.mark_entry_as_opening_balance($1, $2)', [books.companyId, entryId])
    await connection.query('COMMIT')
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    connection.release()
  }
}

/** Closing balance per project and account as the reports show it for 2025, zero left out. */
async function reported(books: Books): Promise<Record<string, number>> {
  const balances: Record<string, number> = {}
  for (const project of ['P1', 'P2']) {
    const { rows } = await generateTrialBalance(client, books.companyId, books.years['2025'], {
      closingEntry: 'include',
      dimensions: { '6': project },
    })
    for (const row of rows) {
      const balance = row.closing_debit - row.closing_credit
      if (row.account_class <= 2 && balance !== 0) balances[`${project} ${row.account_number}`] = balance
    }
  }
  return balances
}

/** The same as the year-end close reads it for the next year's IB. */
async function carried(books: Books): Promise<Record<string, number>> {
  const balances: Record<string, number> = {}
  for (const [account, parts] of await fetchObjectClosingBalances(client, books.companyId, books.years['2025'])) {
    for (const { dimensions, amount } of parts) balances[`${dimensions['6']} ${account}`] = amount
  }
  return balances
}

describe('the balance per project a year closes with, when its IB verifikat is not linked from the year', () => {
  it('opens the next year on each project once, after "Märk som IB" and the year-end close', async () => {
    const books = await booksWithProjects()
    const opening = await book(books, '2025', '01-01', CLOSED_2024)
    await markAsOpeningBalance(books, opening)
    await book(books, '2025', '05-01', [['1470', 5_000, 'P1'], ['1930', -5_000]])
    await book(books, '2025', '06-01', [['1930', 10_000], ['3001', -10_000]])
    const { rows: marked } = await getPool().query(
      `SELECT je.source_type, fp.opening_balance_entry_id
         FROM public.journal_entries je JOIN public.fiscal_periods fp ON fp.id = je.fiscal_period_id
        WHERE je.id = $1`,
      [opening],
    )
    expect(marked).toEqual([{ source_type: 'opening_balance', opening_balance_entry_id: null }])
    expect(await reported(books)).toEqual({ 'P1 1470': 45_000, 'P2 1470': 8_000, 'P2 1510': 12_000 })

    await executeYearEndClosing(client, books.companyId, books.userId, books.years['2025'], () => ({
      linkBasis: linkBasisColumns('user_created'),
    }))

    const { rows: opened } = await getPool().query(
      `SELECT l.account_number AS account, l.dimensions ->> '6' AS project, (l.debit_amount - l.credit_amount)::float8 AS amount
         FROM public.fiscal_periods fp
         JOIN public.journal_entry_lines l ON l.journal_entry_id = fp.opening_balance_entry_id
        WHERE fp.id = $1 AND l.account_number IN ('1470', '1510')
        ORDER BY 1, 2 NULLS LAST`,
      [books.years['2026']],
    )
    expect(opened).toEqual([
      { account: '1470', project: 'P1', amount: 45_000 },
      { account: '1470', project: 'P2', amount: 8_000 },
      { account: '1510', project: 'P2', amount: 12_000 },
    ])
  })

  it.each([
    ['does not point at it', false],
    ['points at it', true],
  ])('is the one the reports show for the project when the year %s', async (_case, linked) => {
    const books = await booksWithProjects()
    // Beside the balances of 2024, two accounts no earlier year has.
    const opening = await book(
      books,
      '2025',
      '01-01',
      [...CLOSED_2024, ['1220', 3_000, 'P1'], ['2440', -3_000, 'P2']],
      'opening_balance',
    )
    if (linked) {
      await getPool().query('UPDATE public.fiscal_periods SET opening_balance_entry_id = $1 WHERE id = $2', [
        opening,
        books.years['2025'],
      ])
    }
    // P1 goes on, P2's work is invoiced in full and part of its receivable paid.
    await book(books, '2025', '05-01', [['1470', 5_000, 'P1'], ['1470', -8_000, 'P2'], ['1510', -2_000, 'P2'], ['1930', 5_000]])

    const balances = await carried(books)

    expect(balances).toMatchObject({ 'P1 1470': 45_000, 'P2 1510': 10_000 })
    expect(balances).not.toHaveProperty(['P2 1470'])
    expect(balances).toEqual(await reported(books))
  })
})
