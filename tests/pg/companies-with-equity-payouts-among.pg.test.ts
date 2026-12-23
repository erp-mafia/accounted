import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry } from './fixtures'
import { stornoEntry } from './kontantmetod-carry-fixtures'

/**
 * companies_with_equity_payouts_among(company_ids, from, to, paid_from,
 * decided_from, not_events), migration 20261223113000: of the companies asked
 * about, the ones whose ledger pays from eget kapital between two days with no
 * 2898 between. The daily deadline run raises the KU31 reminder from it, a
 * slice of the companies at a time.
 *
 * Pinned against a plain query of the definition, over books that book a
 * dividend and correct it in different ways, with closed and broken fiscal
 * years, for companies whose locator (ledger_account_entries) is built and for
 * the same ones before it is.
 */
const PAID_FROM = ['2098', '2091']
const DECIDED_FROM = ['2090', '2091', '2097', '2098', '2099']
const NOT_EVENTS = ['storno', 'opening_balance', 'year_end', 'system']
const SQL = 'SELECT company_id FROM public.companies_with_equity_payouts_among($1, $2, $3, $4, $5, $6) ORDER BY company_id'

const DEFINITION = `
  SELECT DISTINCT e.company_id
  FROM public.journal_entry_lines l
  JOIN public.journal_entries e ON e.id = l.journal_entry_id
  WHERE e.company_id = ANY ($1)
    AND e.entry_date BETWEEN $2 AND $3
    AND l.account_number = ANY ($4)
    AND l.debit_amount > 0
    AND e.status = 'posted'
    AND e.source_type <> ALL ($6)
    AND EXISTS (
      SELECT 1 FROM public.journal_entry_lines c
      WHERE c.journal_entry_id = e.id AND c.credit_amount > 0 AND c.account_number <> '2898' AND c.account_number <> ALL ($5)
    )
  ORDER BY e.company_id`

const RANGES: Array<[from: string, to: string]> = [
  ['2025-01-01', '2025-12-31'],
  ['2026-01-01', '2026-12-31'],
  ['2027-01-01', '2027-12-31'],
  ['2025-07-01', '2026-06-30'],
  ['2026-06-01', '2026-06-01'],
  ['2026-06-02', '2026-12-31'],
]

type Line = [account: string, debit: number, credit: number]
interface Books {
  userId: string
  companyId: string
  fiscalPeriodId: string
  nextPeriodId: string
}

const TO_BANK: Line[] = [['2091', 50_000, 0], ['1930', 0, 50_000]]
const books: Record<string, Books> = {}
const idsOf = (...names: string[]) => names.map((name) => books[name]!.companyId).sort()
const everyone = () => idsOf(...Object.keys(books))

async function named(sql: string, ids: string[], [from, to]: [string, string]): Promise<string[]> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ company_id: string }>(sql, [ids, from, to, PAID_FROM, DECIDED_FROM, NOT_EVENTS])
    return rows.map((r) => r.company_id)
  })
}

let voucherNumber = 0

describe('companies_with_equity_payouts_among', () => {
  const post = (company: Books, entryDate: string, lines: Line[], { sourceType = 'manual', fiscalPeriodId = company.fiscalPeriodId } = {}) =>
    insertPostedJournalEntry({
      userId: company.userId, companyId: company.companyId, fiscalPeriodId, entryDate, sourceType,
      voucherNumber: ++voucherNumber,
      lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
    })

  /** A company with two fiscal years, calendar years unless said otherwise. */
  const company = async (name: string, years: Array<[string, string]> = [['2025-01-01', '2025-12-31'], ['2026-01-01', '2026-12-31']]) => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    const periods: string[] = []
    for (const [periodStart, periodEnd] of years) periods.push(await insertFiscalPeriod({ userId, companyId, periodStart, periodEnd, name: periodStart }))
    // fiscalPeriodId is the year most of these books are in, the last one; nextPeriodId is what stornoEntry's company type asks for.
    books[name] = { userId, companyId, fiscalPeriodId: periods.at(-1)!, nextPeriodId: periods.at(-1)! }
    return { ...books[name]!, periods }
  }

  beforeAll(async () => {
    const toBank = await company('toBank')
    await post(toBank, '2026-06-01', TO_BANK)
    await post(toBank, '2026-06-02', TO_BANK)

    await post(await company('toOwnerLoan'), '2026-06-01', [['2098', 30_000, 0], ['2893', 0, 30_000]])
    // Part of the debt on 2898, the rest straight to the bank.
    await post(await company('partlyThroughDebt'), '2026-06-01', [['2091', 100_000, 0], ['2898', 0, 60_000], ['1930', 0, 40_000]])

    // Ways that are no payout from eget kapital.
    await post(await company('disposition'), '2026-05-20', [['2098', 120_000, 0], ['2091', 0, 120_000]])
    const throughDebt = await company('throughDebt')
    await post(throughDebt, '2026-05-20', [['2098', 40_000, 0], ['2898', 0, 40_000]])
    await post(throughDebt, '2026-05-25', [['2898', 40_000, 0], ['1930', 0, 40_000]])
    await post(await company('ownerWithdrawal'), '2026-06-01', [['2893', 20_000, 0], ['1930', 0, 20_000]])
    await post(await company('shareholderContribution'), '2026-06-01', [['1930', 20_000, 0], ['2091', 0, 20_000]])
    // The account on the credit side only, and one whose only credit stays within eget kapital.
    await post(await company('creditedNotPaid'), '2026-06-01', [['1930', 30_000, 0], ['2091', 0, 20_000], ['3001', 0, 10_000]])
    await post(await company('dispositionWithCost'), '2026-06-01', [['2098', 100_000, 0], ['5410', 20_000, 0], ['2091', 0, 120_000]])
    await post(await company('openingBalance'), '2026-01-01', TO_BANK, { sourceType: 'opening_balance' })
    await post(await company('yearEnd'), '2026-12-31', TO_BANK, { sourceType: 'year_end' })

    // Corrections: annulled by a storno, and annulled and booked again.
    const annulled = await company('annulled')
    await stornoEntry(annulled, await post(annulled, '2026-06-01', TO_BANK), { date: '2026-06-03' })
    const corrected = await company('corrected')
    await stornoEntry(corrected, await post(corrected, '2026-06-01', TO_BANK), { date: '2026-06-03' })
    await post(corrected, '2026-06-03', [['2091', 45_000, 0], ['1930', 0, 45_000]], { sourceType: 'correction' })

    // A payout in a year that is closed since, none after it.
    const closedYear = await company('closedYear')
    await post(closedYear, '2025-05-20', TO_BANK, { fiscalPeriodId: closedYear.periods[0]! })
    await post(closedYear, '2026-05-20', [['1930', 1_000, 0], ['3001', 0, 1_000]])
    await getPool().query('UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1', [closedYear.periods[0]])

    // A broken fiscal year: the calendar year asked about is in two of them.
    const brokenYear = await company('brokenYear', [['2025-07-01', '2026-06-30'], ['2026-07-01', '2027-06-30']])
    await post(brokenYear, '2026-03-15', TO_BANK, { fiscalPeriodId: brokenYear.periods[0]! })

    // Dated outside its fiscal year, as a verifikat from before 20261024140200 can be.
    const outsideItsYear = await company('outsideItsYear')
    await getPool().query('ALTER TABLE public.journal_entries DISABLE TRIGGER zz_enforce_entry_date_in_fiscal_period')
    try {
      await post(outsideItsYear, '2026-02-03', TO_BANK, { fiscalPeriodId: outsideItsYear.periods[0]! })
    } finally {
      await getPool().query('ALTER TABLE public.journal_entries ENABLE TRIGGER zz_enforce_entry_date_in_fiscal_period')
    }
  }, 120_000)

  const differing = async () => {
    const found: string[] = []
    for (const range of RANGES) {
      const [want, got] = [await named(DEFINITION, everyone(), range), await named(SQL, everyone(), range)]
      if (want.join() !== got.join()) found.push(range.join('..'))
    }
    return found
  }
  const PAID_IN_2026 = ['toBank', 'toOwnerLoan', 'partlyThroughDebt', 'corrected', 'brokenYear', 'outsideItsYear']

  it('names each company that pays from eget kapital between the days once, and no other', async () => {
    const { rows } = await getPool().query('SELECT bool_and(public.ledger_account_days_ready(id)) AS built FROM unnest($1::uuid[]) id', [everyone()])
    expect(rows[0].built).toBe(true)
    expect(await named(SQL, everyone(), ['2026-01-01', '2026-12-31'])).toEqual(idsOf(...PAID_IN_2026))
    expect(await named(SQL, everyone(), ['2025-01-01', '2025-12-31'])).toEqual(idsOf('closedYear'))
    expect(await differing()).toEqual([])
  })

  it('answers the same for a company whose locator is not built', async () => {
    // The rows go too, so an answer read from them would be missing.
    await getPool().query('DELETE FROM public.ledger_account_days_companies WHERE company_id = ANY ($1)', [everyone()])
    await getPool().query('DELETE FROM public.ledger_account_entries WHERE company_id = ANY ($1)', [everyone()])
    try {
      expect(await named(SQL, everyone(), ['2026-01-01', '2026-12-31'])).toEqual(idsOf(...PAID_IN_2026))
      expect(await differing()).toEqual([])
    } finally {
      for (const id of everyone()) await getPool().query('SELECT public.build_ledger_account_days($1)', [id])
    }
  })

  it('answers only for the companies asked about', async () => {
    expect(await named(SQL, idsOf('toBank', 'disposition'), ['2026-01-01', '2026-12-31'])).toEqual(idsOf('toBank'))
    expect(await named(SQL, [], ['2026-01-01', '2026-12-31'])).toEqual([])
  })

  it('is not for a signed-in user: it answers across companies', async () => {
    await expect(
      withUserContext(books.toBank!.userId, (client) => client.query(SQL, [idsOf('toBank'), '2026-01-01', '2026-12-31', PAID_FROM, DECIDED_FROM, NOT_EVENTS])),
    ).rejects.toThrow(/permission denied/)
  })
})
