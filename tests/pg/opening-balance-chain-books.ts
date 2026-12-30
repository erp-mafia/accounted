import { randomUUID } from 'node:crypto'
import type { EntityType } from '@/types'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod } from './fixtures'
import { getPool } from './setup'

/**
 * Small sets of books, each with the opening balances worked out by hand, for
 * the rule that a fiscal year without an IB verifikat of its own opens on the
 * closing balance of the year before it, as that year's own reports show it
 * (ÅRL 2 kap. 4 §). opening-balance-chain.pg.test.ts reads them in SQL;
 * opening-balance-chain.tool.test.ts lets the app's reports judge the same books.
 */

/** Net amount: a debit is positive, a credit negative. */
export type Line = [account: string, net: number, dimensions?: Record<string, string>]
export type Nets = Record<string, number>

export interface FiscalYear {
  id: string
  start: string
  end: string
}

export interface Books {
  userId: string
  companyId: string
  /** In order of their first day. */
  years: FiscalYear[]
}

interface PostOptions {
  sourceType?: 'manual' | 'opening_balance' | 'storno' | 'correction' | 'year_end'
  reversesId?: string
  correctionOfId?: string
  /** First day of the year it is booked in, when that is not the year of its date. */
  bookedIn?: string
}

/** '2024' is the calendar year; any other year is 'first day/last day'. */
export async function books(years: readonly string[], entityType: EntityType = 'aktiebolag'): Promise<Books> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId, entityType })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const b: Books = { userId, companyId, years: [] }
  for (const year of years) {
    const [start, end] = year.includes('/') ? year.split('/') : [`${year}-01-01`, `${year}-12-31`]
    const id = await insertFiscalPeriod({ userId, companyId, name: year, periodStart: start, periodEnd: end })
    b.years.push({ id, start, end })
  }
  return b
}

export function yearOf(b: Books, day: string): FiscalYear {
  const year = b.years.find((y) => y.start <= day && day <= y.end)
  if (!year) throw new Error(`No fiscal year holds ${day}`)
  return year
}

/**
 * A posted verifikat. One booked in another year than the one of its date is
 * how old imports left some; the date rule (20261024140200) refuses new ones,
 * so it is off inside that one transaction.
 */
export async function post(b: Books, date: string, lines: readonly Line[], options: PostOptions = {}): Promise<string> {
  const id = randomUUID()
  const misdated = options.bookedIn !== undefined
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    if (misdated) await client.query('ALTER TABLE public.journal_entries DISABLE TRIGGER zz_enforce_entry_date_in_fiscal_period')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, status, reverses_id, correction_of_id)
       VALUES ($1, $2, $3, $4, 0, 'A', $5, 'Test entry', $6, 'draft', $7, $8)`,
      [id, b.userId, b.companyId, yearOf(b, options.bookedIn ?? date).id, date, options.sourceType ?? 'manual',
        options.reversesId ?? null, options.correctionOfId ?? null],
    )
    for (const [index, [account, net, dimensions]] of lines.entries()) {
      await client.query(
        `INSERT INTO public.journal_entry_lines
           (journal_entry_id, account_number, debit_amount, credit_amount, sort_order, dimensions)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [id, account, Math.max(net, 0), Math.max(-net, 0), index, JSON.stringify(dimensions ?? {})],
      )
    }
    if (misdated) await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
    else await client.query('SELECT public.commit_journal_entry($1::uuid, $2::uuid)', [b.companyId, id])
    // The deferred balance check runs before the table is altered again.
    await client.query('SET CONSTRAINTS ALL IMMEDIATE')
    if (misdated) await client.query('ALTER TABLE public.journal_entries ENABLE TRIGGER zz_enforce_entry_date_in_fiscal_period')
    await client.query('COMMIT')
    return id
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** The storno of a verifikat, which it marks reversed, as reverseEntry does. */
export async function storno(b: Books, originalId: string, lines: readonly Line[], date: string): Promise<string> {
  const mirrored = lines.map(([account, net, dimensions]): Line => [account, -net, dimensions])
  const id = await post(b, date, mirrored, { sourceType: 'storno', reversesId: originalId })
  await getPool().query(
    `UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`,
    [originalId, id],
  )
  return id
}

/** What a workflow that fails after its posting does to the verifikat it posted. */
export async function cancel(b: Books, entryId: string): Promise<void> {
  await getPool().query('SELECT public.cancel_orphaned_entry($1, $2, $3)', [b.companyId, entryId, b.userId])
}

/** The year points at `entryId` as its opening balance. */
export async function pointAt(b: Books, yearStart: string, entryId: string): Promise<void> {
  await getPool().query('UPDATE public.fiscal_periods SET opening_balance_entry_id = $2 WHERE id = $1', [yearOf(b, yearStart).id, entryId])
}

/** An IB verifikat on the year's first day that the year does not point at. */
export function markedOpeningBalance(b: Books, yearStart: string, lines: readonly Line[]): Promise<string> {
  return post(b, yearStart, lines, { sourceType: 'opening_balance' })
}

/** The year's own IB verifikat. */
export async function ownOpeningBalance(b: Books, yearStart: string, lines: readonly Line[]): Promise<string> {
  const id = await markedOpeningBalance(b, yearStart, lines)
  await pointAt(b, yearStart, id)
  return id
}

export const sale = (amount: number): Line[] => [['1930', amount], ['3001', -amount]]
export const cost = (amount: number): Line[] => [['5010', amount], ['1930', -amount]]

export interface Scenario {
  name: string
  years: string[]
  form?: EntityType
  book: (b: Books) => Promise<void>
  /**
   * What the years before the day carry into it, by hand: for a year without
   * an IB verifikat of its own, what it opens on.
   */
  opens: Record<string, Nets>
}

export async function build(scenario: Scenario): Promise<Books> {
  const b = await books(scenario.years, scenario.form)
  await scenario.book(b)
  return b
}

export const SCENARIOS: Scenario[] = [
  {
    // The older year is only partly in the app: 1940 stands at -400 there,
    // and the 2024 opening balance, from the old program, does not name it.
    name: 'older years that do not add up to the last opening balance',
    years: ['2023', '2024', '2025', '2026'],
    book: async (b) => {
      await post(b, '2023-05-10', [['5010', 400], ['1940', -400]])
      await ownOpeningBalance(b, '2024-01-01', [['1930', 10000], ['2081', -10000]])
      await post(b, '2024-06-01', sale(1000))
      await post(b, '2025-02-01', cost(250))
    },
    opens: {
      '2024-01-01': { '1940': -400, '2099': 400 },
      '2025-01-01': { '1930': 11000, '2081': -10000, '2099': -1000 },
      '2026-01-01': { '1930': 10750, '2081': -10000, '2099': -750 },
      // A day inside a year: the running year's result is not carried yet.
      '2024-07-01': { '1930': 11000, '2081': -10000 },
      '2025-03-01': { '1930': 10750, '2081': -10000, '2099': -1000 },
    },
  },
  {
    name: 'several years with an opening balance of their own: the latest counts',
    years: ['2022', '2023', '2024', '2025'],
    book: async (b) => {
      await ownOpeningBalance(b, '2022-01-01', [['1930', 100], ['2081', -100]])
      await post(b, '2022-05-01', sale(50))
      await ownOpeningBalance(b, '2023-01-01', [['1930', 700], ['2081', -700]])
      await post(b, '2023-05-01', sale(30))
      await ownOpeningBalance(b, '2024-01-01', [['1930', 900], ['1510', 40], ['2081', -700], ['2091', -240]])
      await post(b, '2024-02-01', [['1930', 40], ['1510', -40]])
    },
    opens: {
      '2023-01-01': { '1930': 150, '2081': -100, '2099': -50 },
      '2024-01-01': { '1930': 730, '2081': -700, '2099': -30 },
      '2025-01-01': { '1930': 940, '2081': -700, '2091': -240 },
    },
  },
  {
    // No year points at one, so what the accounts 2022 is not on stood at is
    // not known. 2023's IB verifikat restates 1510 and 2099 and opens 1930
    // and 2081.
    name: 'an opening balance the year does not point at opens the accounts nothing before it is on',
    years: ['2022', '2023', '2024'],
    book: async (b) => {
      await post(b, '2022-06-01', [['1510', 300], ['3001', -300]])
      await markedOpeningBalance(b, '2023-01-01', [['1510', 300], ['1930', 400], ['2081', -400], ['2099', -300]])
      await post(b, '2023-03-01', [['1930', 70], ['1510', -70]])
    },
    opens: {
      '2023-01-01': { '1510': 300, '2099': -300 },
      '2024-01-01': { '1510': 230, '1930': 470, '2081': -400, '2099': -300 },
    },
  },
  {
    // 2024's restates both accounts at another amount: the first one counts.
    name: 'an opening balance neither of two years points at: the first opens the accounts',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await markedOpeningBalance(b, '2023-01-01', [['1930', 500], ['2081', -500]])
      await markedOpeningBalance(b, '2024-01-01', [['1930', 400], ['2081', -400]])
    },
    opens: {
      '2024-01-01': { '1930': 500, '2081': -500 },
      '2025-01-01': { '1930': 500, '2081': -500 },
    },
  },
  {
    // From the opening balance 2023 points at, every balance is known: 1510,
    // which 2022 was on, stands at zero, and so does 2440, which nothing ever
    // was on. 2024 opens on what 2023 closes with, whatever its own IB
    // verifikat says.
    name: 'an opening balance the year does not point at adds nothing after a year that points at one',
    years: ['2022', '2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2022-06-01', [['1510', 300], ['3001', -300]])
      await ownOpeningBalance(b, '2023-01-01', [['1930', 500], ['2081', -500]])
      await post(b, '2023-04-01', cost(100))
      await markedOpeningBalance(b, '2024-01-01', [['1930', 400], ['1510', 70], ['2081', -500], ['2099', 100], ['2440', -70]])
      await post(b, '2024-03-01', [['1930', 70], ['1510', -70]])
    },
    opens: {
      '2023-01-01': { '1510': 300, '2099': -300 },
      '2024-01-01': { '1930': 400, '2081': -500, '2099': 100 },
      '2025-01-01': { '1930': 470, '1510': -70, '2081': -500, '2099': 100 },
    },
  },
  {
    // 2023 is not in the app, so what it closed with is not known: 1510 and
    // 2440 are 2024's to open, and 2022 is on the other two. What 2024 closes
    // with is known, so 2025's opens nothing.
    name: 'an opening balance the year does not point at opens accounts when the year before it is missing',
    years: ['2022', '2024', '2025', '2026'],
    book: async (b) => {
      await ownOpeningBalance(b, '2022-01-01', [['1930', 100], ['2081', -100]])
      await markedOpeningBalance(b, '2024-01-01', [['1930', 100], ['1510', 40], ['2081', -100], ['2440', -40]])
      await post(b, '2024-03-01', [['1930', 15], ['1510', -15]])
      await markedOpeningBalance(b, '2025-01-01', [['1930', 115], ['1510', 25], ['1940', 7], ['2081', -107], ['2440', -40]])
    },
    opens: {
      '2024-01-01': { '1930': 100, '2081': -100 },
      '2025-01-01': { '1930': 115, '1510': 25, '2081': -100, '2440': -40 },
      '2026-01-01': { '1930': 115, '1510': 25, '2081': -100, '2440': -40 },
    },
  },
  {
    // Which of the two opened the year is not known, so its reports count both.
    name: 'two opening balances in one year, neither pointed at, are events of the year',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await ownOpeningBalance(b, '2023-01-01', [['1930', 500], ['2081', -500]])
      await markedOpeningBalance(b, '2024-01-01', [['1930', 200], ['2081', -200]])
      await markedOpeningBalance(b, '2024-01-01', [['1510', 80], ['2091', -80]])
    },
    opens: {
      '2024-01-01': { '1930': 500, '2081': -500 },
      '2025-01-01': { '1930': 700, '1510': 80, '2081': -700, '2091': -80 },
    },
  },
  {
    name: "a verifikat marked as opening balance beside the year's own is an event of the year",
    years: ['2024', '2025'],
    book: async (b) => {
      await ownOpeningBalance(b, '2024-01-01', [['1930', 500], ['2081', -500]])
      await markedOpeningBalance(b, '2024-01-01', [['1930', 120], ['2893', -120]])
    },
    opens: { '2025-01-01': { '1930': 620, '2081': -500, '2893': -120 } },
  },
  {
    // The year itself closes at what was booked after it, so the next opens there.
    name: 'a marked verifikat that takes the opening balance back empties the next year too',
    years: ['2024', '2025'],
    book: async (b) => {
      await ownOpeningBalance(b, '2024-01-01', [['1930', 500], ['2081', -500]])
      await markedOpeningBalance(b, '2024-01-01', [['2081', 500], ['1930', -500]])
      await post(b, '2024-02-01', sale(40))
    },
    opens: { '2025-01-01': { '1930': 40, '2099': -40 } },
  },
  {
    name: 'a marked verifikat with a result line, not pointed at, is an event of the year',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await ownOpeningBalance(b, '2023-01-01', [['1930', 500], ['2081', -500]])
      await markedOpeningBalance(b, '2024-01-01', [['1930', 100], ['3001', -100]])
    },
    opens: {
      '2024-01-01': { '1930': 500, '2081': -500 },
      '2025-01-01': { '1930': 600, '2081': -500, '2099': -100 },
    },
  },
  {
    // The year still points at the reversed one: its reports open on that one
    // and count the storno and the corrected verifikat as events.
    name: 'an opening balance that is reversed and booked again while the year points at it',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2023-03-01', sale(9))
      const lines: Line[] = [['1930', 500], ['2081', -500]]
      const own = await ownOpeningBalance(b, '2024-01-01', lines)
      await storno(b, own, lines, '2024-01-01')
      await post(b, '2024-01-01', [['1930', 450], ['2081', -450]], { sourceType: 'correction', correctionOfId: own })
    },
    opens: {
      '2024-01-01': { '1930': 9, '2099': -9 },
      '2025-01-01': { '1930': 450, '2081': -450 },
    },
  },
  {
    name: 'an opening balance that is replaced, the year pointing at the new one',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2023-03-01', sale(9))
      const lines: Line[] = [['1930', 500], ['2081', -500]]
      const old = await ownOpeningBalance(b, '2024-01-01', lines)
      await storno(b, old, lines, '2024-01-01')
      await ownOpeningBalance(b, '2024-01-01', [['1930', 450], ['2081', -450]])
      await post(b, '2024-04-01', cost(50))
    },
    opens: { '2025-01-01': { '1930': 400, '2081': -450, '2099': 50 } },
  },
  {
    // An old import booked it on the last day of the year before: an event of
    // that year, and what 2024 opens on.
    name: 'an opening balance the year points at that is booked in the year before',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2023-03-01', sale(9))
      const closing = await post(b, '2023-12-31', [['1930', 500], ['2081', -500]], { sourceType: 'opening_balance' })
      await pointAt(b, '2024-01-01', closing)
      await post(b, '2024-04-01', sale(50))
    },
    opens: {
      '2024-01-01': { '1930': 509, '2081': -500, '2099': -9 },
      '2025-01-01': { '1930': 550, '2081': -500, '2099': -50 },
    },
  },
  {
    // The year's reports count that line in its result.
    name: 'an opening balance the year points at with a line on a result account',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2023-03-01', sale(9))
      await ownOpeningBalance(b, '2024-01-01', [['1930', 500], ['2081', -400], ['3001', -100]])
      await post(b, '2024-04-01', cost(30))
    },
    opens: { '2025-01-01': { '1930': 470, '2081': -400, '2099': -70 } },
  },
  {
    // The reports read the verifikat a year points at whatever its status is.
    name: 'an opening balance that is cancelled while the year points at it',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2023-03-01', sale(9))
      await cancel(b, await ownOpeningBalance(b, '2024-01-01', [['1930', 500], ['2081', -500]]))
      await post(b, '2024-04-01', sale(50))
    },
    opens: { '2025-01-01': { '1930': 550, '2081': -500, '2099': -50 } },
  },
  {
    name: 'a storno pair split by the start of the year',
    years: ['2022', '2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2022-02-02', [['5010', 5], ['1940', -5]])
      await ownOpeningBalance(b, '2023-01-01', [['1930', 1000], ['2081', -1000]])
      const lines: Line[] = [['6110', 125], ['1930', -125]]
      const original = await post(b, '2023-11-15', lines)
      await storno(b, original, lines, '2024-01-10')
    },
    opens: {
      '2024-01-01': { '1930': 875, '2081': -1000, '2099': 125 },
      '2025-01-01': { '1930': 1000, '2081': -1000 },
    },
  },
  {
    // The original is inside the 2024 opening balance; only its storno is
    // booked after it.
    name: 'a storno of a verifikat from before the last opening balance',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2023-03-01', sale(5000))
      const lines: Line[] = [['6110', 1250], ['1930', -1250]]
      const original = await post(b, '2023-11-15', lines)
      await ownOpeningBalance(b, '2024-01-01', [['1930', 3700], ['2099', -3700]])
      await storno(b, original, lines, '2024-02-01')
    },
    opens: { '2025-01-01': { '1930': 4950, '2099': -4950 } },
  },
  {
    // The reports know only the years in the app: the last closing balance
    // there is carried across the missing year.
    name: 'a year with a gap before it',
    years: ['2021', '2022', '2024', '2025'],
    book: async (b) => {
      await post(b, '2021-07-07', [['5010', 7], ['1940', -7]])
      await ownOpeningBalance(b, '2022-01-01', [['1930', 300], ['2081', -300]])
      await post(b, '2022-05-05', sale(20))
      await post(b, '2024-05-05', sale(5))
    },
    opens: {
      '2024-01-01': { '1930': 320, '2081': -300, '2099': -20 },
      '2025-01-01': { '1930': 325, '2081': -300, '2099': -25 },
    },
  },
  {
    name: 'the first year',
    years: ['2024', '2025'],
    book: async (b) => {
      await ownOpeningBalance(b, '2024-01-01', [['1930', 50], ['2081', -50]])
    },
    opens: {
      '2024-01-01': {},
      '2025-01-01': { '1930': 50, '2081': -50 },
    },
  },
  {
    name: 'an enskild firma carries its result on 2010',
    years: ['2023', '2024', '2025'],
    form: 'enskild_firma',
    book: async (b) => {
      await post(b, '2023-06-01', cost(400))
      await ownOpeningBalance(b, '2024-01-01', [['1930', 1000], ['2010', -1000]])
      await post(b, '2024-06-01', sale(200))
    },
    opens: {
      '2024-01-01': { '1930': -400, '2010': 400 },
      '2025-01-01': { '1930': 1200, '2010': -1200 },
    },
  },
  {
    name: 'an ideell förening carries its result on 2069',
    years: ['2023', '2024', '2025'],
    form: 'ideell_forening',
    book: async (b) => {
      await post(b, '2023-06-01', cost(400))
      await ownOpeningBalance(b, '2024-01-01', [['1930', 1000], ['2067', -1000]])
      await post(b, '2024-06-01', sale(200))
    },
    opens: {
      '2024-01-01': { '1930': -400, '2069': 400 },
      '2025-01-01': { '1930': 1200, '2067': -1000, '2069': -200 },
    },
  },
  {
    name: 'a closed year between two open ones',
    years: ['2021', '2022', '2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2021-07-07', [['5010', 7], ['1940', -7]])
      await ownOpeningBalance(b, '2022-01-01', [['1930', 1000], ['2081', -1000]])
      await post(b, '2022-06-01', sale(100))
      await post(b, '2023-06-01', sale(300))
      const closing = await post(b, '2023-12-31', [['3001', 300], ['2099', -300]], { sourceType: 'year_end' })
      await getPool().query(
        `UPDATE public.fiscal_periods
         SET is_closed = true, closed_at = now(), locked_at = now(), closing_entry_id = $2 WHERE id = $1`,
        [yearOf(b, '2023-01-01').id, closing],
      )
      await post(b, '2024-06-01', sale(1))
    },
    opens: {
      '2023-01-01': { '1930': 1100, '2081': -1000, '2099': -100 },
      '2024-01-01': { '1930': 1400, '2081': -1000, '2099': -400 },
      '2025-01-01': { '1930': 1401, '2081': -1000, '2099': -401 },
    },
  },
  {
    name: 'an extended, a broken and a shortened fiscal year',
    years: ['2020', '2021-01-01/2022-06-30', '2022-07-01/2023-06-30', '2023-07-01/2023-12-31', '2024'],
    book: async (b) => {
      await post(b, '2020-07-07', [['5010', 7], ['1940', -7]])
      await ownOpeningBalance(b, '2021-01-01', [['1930', 600], ['2081', -600]])
      await post(b, '2022-05-05', sale(60))
      await post(b, '2023-02-02', cost(40))
      await post(b, '2023-10-10', sale(5))
    },
    opens: {
      '2022-07-01': { '1930': 660, '2081': -600, '2099': -60 },
      '2023-07-01': { '1930': 620, '2081': -600, '2099': -20 },
      '2024-01-01': { '1930': 625, '2081': -600, '2099': -25 },
    },
  },
  {
    // The reports of a year read the verifikat booked in it, whatever their date.
    name: 'verifikat booked in one year and dated in another',
    years: ['2024', '2025', '2026'],
    book: async (b) => {
      await ownOpeningBalance(b, '2024-01-01', [['1930', 100], ['2081', -100]])
      await post(b, '2025-01-15', sale(30), { bookedIn: '2024-01-01' })
      await post(b, '2024-12-30', sale(7), { bookedIn: '2025-01-01' })
    },
    opens: {
      '2025-01-01': { '1930': 130, '2081': -100, '2099': -30 },
      '2026-01-01': { '1930': 137, '2081': -100, '2099': -37 },
    },
  },
  {
    // The reports find it by its date, so 2024 opens on it, and count it in
    // the year it is booked in, so 2025 has it once more.
    name: 'an opening balance not pointed at that is booked in the year after',
    years: ['2024', '2025', '2026'],
    book: async (b) => {
      await post(b, '2024-01-01', [['1930', 200], ['2081', -200]], { sourceType: 'opening_balance', bookedIn: '2025-01-01' })
      await post(b, '2024-05-01', sale(5))
    },
    opens: {
      '2025-01-01': { '1930': 205, '2081': -200, '2099': -5 },
      '2026-01-01': { '1930': 405, '2081': -400, '2099': -5 },
    },
  },
  {
    // On 1 January 2024 1510 held the verifikat its storno came for later, so
    // 2024's IB verifikat did not open that account, and 2025 reads it so.
    name: 'an opening balance not pointed at, beside half a storno pair, is read as its own year read it',
    years: ['2023', '2024', '2025'],
    book: async (b) => {
      await post(b, '2023-01-02', [['1930', 100], ['2081', -100]])
      const lines: Line[] = [['1510', 40], ['3001', -40]]
      const original = await post(b, '2023-12-20', lines)
      await markedOpeningBalance(b, '2024-01-01', [['1510', 25], ['2440', -25]])
      await storno(b, original, lines, '2024-01-05')
    },
    opens: {
      '2024-01-01': { '1930': 100, '1510': 40, '2081': -100, '2099': -40 },
      '2025-01-01': { '1930': 100, '2081': -100, '2440': -25 },
    },
  },
]

/** A repeatable random source (mulberry32). */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const BALANCE_ACCOUNTS = ['1510', '1930', '1940', '2081', '2440', '2893', '2099', '2010', '2069']
const RESULT_ACCOUNTS = ['3001', '5010', '6110']

/**
 * Five years of books nobody thought of, the same for a seed on every run:
 * opening balances of their own that chain with nothing, some reversed or
 * cancelled while the year points at them; marked ones, alone, in pairs and
 * with a result line; stornos in the same year and in later ones, of stornos,
 * and of verifikat that stay posted; verifikat dated in another year than the
 * one they are booked in; a year missing. The last year has no opening
 * balance of either kind, so there is always one to judge.
 */
export async function randomBooks(seed: number): Promise<Books> {
  const next = random(seed)
  const chance = (p: number) => next() < p
  const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]
  const calendar = ['2021', '2022', '2023', '2024', '2025']
  const missing = chance(0.25) ? pick(['2022', '2023']) : null
  const form = pick(['aktiebolag', 'aktiebolag', 'enskild_firma', 'ideell_forening'] as const)
  const b = await books(calendar.filter((year) => year !== missing), form)

  /** Balanced lines on `accounts`, a third of them tagged with a project. */
  const lines = (accounts: readonly string[]): Line[] => {
    const ore = accounts.map(() => (chance(0.5) ? 1 : -1) * Math.ceil(next() * 1_000_000))
    ore[0] = -ore.slice(1).reduce((sum, amount) => sum + amount, 0)
    return accounts.map((account, i): Line => [account, ore[i] / 100, chance(0.3) ? { '6': pick(['P1', 'P2']) } : {}])
  }
  const some = (of: readonly string[], count: number): string[] => {
    const left = [...of]
    return Array.from({ length: count }, () => left.splice(Math.floor(next() * left.length), 1)[0])
  }
  const opening = () => lines(some(BALANCE_ACCOUNTS, 2 + Math.floor(next() * 3)))
  const dayIn = (year: FiscalYear, from = 0) => {
    const month = Math.max(from, 1 + Math.floor(next() * 12))
    return `${year.start.slice(0, 4)}-${String(month).padStart(2, '0')}-15`
  }

  const last = b.years[b.years.length - 1]
  for (const [index, year] of b.years.entries()) {
    if (year !== last) {
      const kind = next()
      if (kind < 0.4) {
        const openingLines = opening()
        const own = await ownOpeningBalance(b, year.start, openingLines)
        if (chance(0.2)) await storno(b, own, openingLines, chance(0.5) ? year.start : dayIn(year))
        else if (chance(0.1)) await cancel(b, own)
      }
      if (kind < 0.1 || (kind >= 0.4 && kind < 0.75)) await markedOpeningBalance(b, year.start, opening())
      if (kind >= 0.4 && kind < 0.48) await markedOpeningBalance(b, year.start, opening())
      if (kind >= 0.7 && kind < 0.8) {
        await markedOpeningBalance(b, year.start, lines([...some(BALANCE_ACCOUNTS, 2), pick(RESULT_ACCOUNTS)]))
      }
    }
    for (let i = 1 + Math.floor(next() * 3); i > 0; i -= 1) {
      const booked = lines([...some(BALANCE_ACCOUNTS, 2), ...(chance(0.6) ? [pick(RESULT_ACCOUNTS)] : [])])
      const day = dayIn(year)
      const original = await post(b, day, booked)
      if (!chance(0.4)) continue
      const later = pick(b.years.slice(index))
      const on = later === year ? dayIn(year, Number(day.slice(5, 7))) : dayIn(later)
      const mirrored = booked.map(([account, net, dimensions]): Line => [account, -net, dimensions])
      if (chance(0.2)) {
        await post(b, on, mirrored, { sourceType: 'storno', reversesId: original })
      } else {
        const reversal = await storno(b, original, booked, on)
        if (chance(0.25)) await storno(b, reversal, mirrored, on)
      }
    }
    if (chance(0.2)) {
      await post(b, dayIn(pick(b.years.filter((other) => other !== year))), lines(some(BALANCE_ACCOUNTS, 2)), { bookedIn: year.start })
    }
  }
  return b
}
