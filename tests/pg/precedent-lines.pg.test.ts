/**
 * pg-real judge of "as last time" on several lines
 * (lib/transactions/booking-precedent.ts precedentLines, and the proposal
 * gnubok_suggest_categories builds from it in
 * extensions/general/mcp-server/precedent-lines.ts).
 *
 * A counterparty paid the same amount every month and booked on several
 * lines: pension with särskild löneskatt (7412 with 7533 and 2514). The
 * books answer booking_precedents as they stand, the lines are read from
 * that answer, and the arguments the tool hands an agent are booked by
 * bulk_book_transactions as an approval books them (service role, the
 * agent's user): the verifikat posts with exactly those lines and the row
 * points at it.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole } from './setup'
import { insertPostedBankJournalEntry, seedCompany, type PostedJournalEntryLine } from './fixtures'
import { precedentLines, precedentText, type PrecedentBooking, type PrecedentEvidence } from '@/lib/transactions/booking-precedent'
import { precedentLinesProposal } from '@/extensions/general/mcp-server/precedent-lines'
import { BulkBookSchema } from '@/lib/api/schemas'
import type { Transaction } from '@/types'

const TEXT = 'Livbolaget Pension'

const pensionLines: PostedJournalEntryLine[] = [
  { accountNumber: '7412', debitAmount: 14614, creditAmount: 0 },
  { accountNumber: '7533', debitAmount: 3546, creditAmount: 0 },
  { accountNumber: '2514', debitAmount: 0, creditAmount: 3546 },
  { accountNumber: '1930', debitAmount: 0, creditAmount: 14614 },
]

interface Company {
  userId: string
  companyId: string
  fiscalPeriodId: string
}

// Above the numbers bulk_book_transactions takes from the company's series.
let nextVoucher = 900

async function insertRow(company: Company, date: string, amount: number): Promise<Transaction> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.transactions
       (id, company_id, user_id, currency, amount, date, description, merchant_name, category, original_description)
     VALUES ($1, $2, $3, 'SEK', $4, $5, $6, NULL, 'uncategorized', $6)`,
    [id, company.companyId, company.userId, amount, date, TEXT],
  )
  const { rows } = await getPool().query<Transaction>('SELECT * FROM public.transactions WHERE id = $1', [id])
  return { ...rows[0], amount: Number(rows[0].amount) }
}

async function bookRow(company: Company, date: string, lines: PostedJournalEntryLine[]): Promise<string> {
  const row = await insertRow(company, date, -14614)
  const entryId = await insertPostedBankJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    entryDate: date,
    voucherNumber: nextVoucher++,
    transactionId: row.id,
    lines,
  })
  await getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [row.id, entryId])
  return entryId
}

/** The earlier bookings of the row's counterparty, as loadBookingPrecedents reads the database's answer. */
async function bookingsOf(company: Company, row: Transaction): Promise<PrecedentBooking[]> {
  const text = precedentText(row, null)!
  const { rows } = await getPool().query<{ result: { names: Record<string, string>; bookings: Record<string, PrecedentBooking[]> } }>(
    'SELECT public.booking_precedents($1::uuid, $2::text[], $3::date) AS result',
    [company.companyId, [text], '2026-01-01'],
  )
  const key = rows[0].result.names[text]
  return (rows[0].result.bookings[key] ?? []).filter((b) => b.transaction_id !== row.id)
}

async function evidenceOf(ids: string[]): Promise<PrecedentEvidence> {
  const { rows } = await getPool().query<{ id: string; source_type: string }>(
    'SELECT id, source_type FROM public.journal_entries WHERE id = ANY($1::uuid[])',
    [ids],
  )
  return { sources: new Map(rows.map((r) => [r.id, r.source_type])), invoiceVerifikat: new Set(), shared: new Set() }
}

describe('precedent lines against the real books', () => {
  let company: Company
  let newestEntry: string
  let open: Transaction

  beforeAll(async () => {
    company = await seedCompany()
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
       SELECT $1, $2, n, name, cls, atype, nbal, true
       FROM (VALUES
         ('1930', 'Företagskonto',                    1, 'asset',     'debit'),
         ('2514', 'Beräknad särskild löneskatt',      2, 'liability', 'credit'),
         ('7412', 'Premier för premiebestämda pensioner', 7, 'expense', 'debit'),
         ('7533', 'Särskild löneskatt för pensionskostnader', 7, 'expense', 'debit')
       ) AS t(n, name, cls, atype, nbal)`,
      [company.userId, company.companyId],
    )
    await bookRow(company, '2026-09-01', pensionLines)
    await bookRow(company, '2026-10-01', pensionLines)
    newestEntry = await bookRow(company, '2026-11-02', pensionLines)
    open = await insertRow(company, '2026-12-01', -14614)
  })

  it('reads the newest verifikat’s lines off the database’s answer, and the tool’s arguments book them', async () => {
    const bookings = await bookingsOf(company, open)
    const replay = precedentLines(open, bookings, '1930', await evidenceOf(bookings.map((b) => b.journal_entry_id)))

    expect(replay).toMatchObject({
      journal_entry_id: newestEntry,
      date: '2026-11-02',
      seen_count: 3,
      lines: [
        { account: '7412', debit: 14614, credit: 0 },
        { account: '7533', debit: 3546, credit: 0 },
        { account: '2514', debit: 0, credit: 3546 },
        { account: '1930', debit: 0, credit: 14614 },
      ],
    })

    const proposal = precedentLinesProposal(open, replay!)
    const args = BulkBookSchema.parse(proposal.bulk_book_args)
    const result = await runAsServiceRole(async (client) => {
      const r = await client.query<{ result: { ok: boolean; code?: string; journal_entry_id?: string } }>(
        `SELECT bulk_book_transactions($1::uuid[], NULL, $2::jsonb, $3, $4, 'api_key', 'mcp_oauth', 'MCP-klient (OAuth)') AS result`,
        [args.tx_ids, JSON.stringify({ description: args.entry_description, lines: args.manual_lines }), company.companyId, company.userId],
      )
      return r.rows[0].result
    })
    expect(result).toMatchObject({ ok: true })

    const posted = await getPool().query<{ status: string; account_number: string; debit_amount: string; credit_amount: string }>(
      `SELECT je.status, l.account_number, l.debit_amount::text, l.credit_amount::text
         FROM public.journal_entries je JOIN public.journal_entry_lines l ON l.journal_entry_id = je.id
        WHERE je.id = $1 ORDER BY l.account_number`,
      [result.journal_entry_id],
    )
    expect(posted.rows.map((r) => [r.status, r.account_number, Number(r.debit_amount), Number(r.credit_amount)])).toEqual([
      ['posted', '1930', 0, 14614],
      ['posted', '2514', 0, 3546],
      ['posted', '7412', 14614, 0],
      ['posted', '7533', 3546, 0],
    ])
    const { rows } = await getPool().query<{ journal_entry_id: string }>('SELECT journal_entry_id FROM public.transactions WHERE id = $1', [open.id])
    expect(rows[0].journal_entry_id).toBe(result.journal_entry_id)
  })

  it('has none for a row of another amount', async () => {
    const other = await insertRow(company, '2026-12-02', -15000)
    const bookings = await bookingsOf(company, other)
    expect(bookings.length).toBeGreaterThan(0)
    expect(precedentLines(other, bookings, '1930', await evidenceOf(bookings.map((b) => b.journal_entry_id)))).toBeNull()
  })
})
