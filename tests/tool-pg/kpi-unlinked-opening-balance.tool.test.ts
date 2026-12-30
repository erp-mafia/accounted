/**
 * The bank balance and the VAT in the key figures, in a year whose IB
 * verifikat the period does not point at.
 *
 * "Märk som IB" makes a posted verifikat on the year's first day its ingående
 * balans and leaves the period's opening_balance_entry_id empty; a link that
 * failed after posting leaves the same. The trial balance reads the verifikat
 * as the year's IB (findUnlinkedOpeningBalance): on an account with earlier
 * history it restates the balance carried in and adds nothing. The key
 * figures, the company's own and the accounting firm's list of its clients,
 * sum the year in SQL and knew an IB only by the pointer: the verifikat was a
 * movement on top of the balances it restates, so cash and VAT showed double
 * their opening balance.
 *
 * Judge: the trial balance of the same year, which the balance sheet is built
 * on.
 *
 * Over a real PostgREST and Postgres.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { fetchByraKpiOverview } from '@/lib/byra/kpi-overview'
import { createLogger } from '@/lib/logger'
import { calculateCashPosition, calculateVatLiability } from '@/lib/reports/kpi'
import { generateKpiReport } from '@/lib/reports/kpi-report'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

/** Debit positive, credit negative. */
type Line = [account: string, amount: number]

interface Books {
  userId: string
  companyId: string
  year2025: string
  year2026: string
  booked: number
}

const client = createToolPgClient()

function book(books: Books, entryDate: string, lines: Line[], sourceType = 'manual'): Promise<string> {
  return insertPostedJournalEntry({
    userId: books.userId,
    companyId: books.companyId,
    fiscalPeriodId: entryDate.startsWith('2025') ? books.year2025 : books.year2026,
    entryDate,
    voucherNumber: (books.booked += 1),
    sourceType,
    lines: lines.map(([accountNumber, amount]) => ({
      accountNumber,
      debitAmount: Math.max(amount, 0),
      creditAmount: Math.max(-amount, 0),
    })),
  })
}

/** What 2025 closed with: 60 000 in the bank, 8 000 in output VAT not yet settled. */
const CLOSED_2025: Line[] = [['1930', 60_000], ['2611', -8_000], ['2081', -52_000]]

/** A client of an accounting firm: 2026 opens on 2025, that VAT is paid and 10 000 plus VAT is sold. */
async function clientBooks(openingLines: Line[]): Promise<Books & { opening: string }> {
  const { userId, companyId, fiscalPeriodId: year2026 } = await seedCompany()
  const year2025 = await insertFiscalPeriod({ userId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
  const team = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [team, userId])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [team, userId])
  await getPool().query('UPDATE public.companies SET team_id = $1 WHERE id = $2', [team, companyId])

  const books: Books = { userId, companyId, year2025, year2026, booked: 0 }
  await book(books, '2025-03-01', CLOSED_2025)
  const opening = await book(books, '2026-01-01', openingLines, 'opening_balance')
  await book(books, '2026-02-12', [['2611', 8_000], ['1930', -8_000]])
  await book(books, '2026-03-01', [['1930', 12_500], ['2611', -2_500], ['3001', -10_000]])
  return { ...books, opening }
}

/** Cash and VAT for 2026: in the company's key figures, in the firm's client list, and in the trial balance. */
async function figures(books: Books) {
  const [report, overview, trialBalance] = await Promise.all([
    generateKpiReport(
      { supabase: client, companyId: books.companyId, userId: books.userId, log: createLogger('kpi-unlinked-opening-balance') },
      { period_id: books.year2026 },
    ),
    fetchByraKpiOverview(client, books.userId, { today: new Date('2026-06-30T10:00:00Z') }),
    generateTrialBalance(client, books.companyId, books.year2026, { closingEntry: 'include' }),
  ])
  if (!report.ok || report.dryRun) throw new Error('the company has no key figures')
  const row = overview?.rows.find((candidate) => candidate.companyId === books.companyId)
  if (!row || row.failed) throw new Error('the client has no figures in the overview')
  return {
    company: { cash: report.data.cashPosition, vat: report.data.vatLiability },
    firm: { cash: row.cash, vat: row.vatLiability },
    trialBalance: { cash: calculateCashPosition(trialBalance.rows), vat: calculateVatLiability(trialBalance.rows) },
  }
}

describe('cash and VAT in the key figures, when the IB verifikat is not linked from the year', () => {
  it.each([
    ['does not point at it', false],
    ['points at it', true],
  ])('count the balances it restates once when the year %s', async (_case, linked) => {
    const books = await clientBooks(CLOSED_2025)
    if (linked) {
      await getPool().query('UPDATE public.fiscal_periods SET opening_balance_entry_id = $1 WHERE id = $2', [
        books.opening,
        books.year2026,
      ])
    }

    const { company, firm, trialBalance } = await figures(books)

    // 60 000 - 8 000 + 12 500 in the bank, and the VAT of the one sale.
    expect(trialBalance).toEqual({ cash: 64_500, vat: 2_500 })
    expect(company).toEqual(trialBalance)
    expect(firm).toEqual(trialBalance)
  })

  it('follow the trial balance on an account only the verifikat has', async () => {
    const books = await clientBooks([...CLOSED_2025, ['1910', 1_000], ['2893', -1_000]])

    const { company, firm, trialBalance } = await figures(books)

    expect(company).toEqual(trialBalance)
    expect(firm).toEqual(trialBalance)
  })
})
