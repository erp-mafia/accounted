/**
 * Rows the matcher can place before they are marked as booked in the previous system, and a row
 * restored from Ignorerade: a transfer between two of the company's bank accounts (one verifikat,
 * a line on each) whose other bank row is already linked. The sweep after the SIE import missed
 * the second row; marking links it instead of hiding it, and restoring it proposes the verifikat.
 * A row counts as booked there only when the imported verifikat add up to it; one the person has
 * turned down for the row does not.
 */
import { describe, expect, it, vi } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest, type PgRest } from './postgrest-over-pg'
import { insertAuthUser, insertCashAccount, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry, insertTransaction, seedCompany, setActiveCompany } from './fixtures'
import { rejectJournalEntrySuggestions } from '@/lib/reconciliation/suggestions'
import { findPreviousSystemRows, markPreviousSystemRows } from '@/lib/transactions/previous-system-rows'
import { setTransactionIgnored } from '@/lib/transactions/ignore'
import { proposeMatchForRow } from '@/lib/transactions/propose-match'

class UnusedRealtimeTransport {
  constructor() { throw new Error('pg-real: realtime is not used') }
}

function clientFor(userId: string): SupabaseClient {
  return clientOver(createPgRest({ role: 'authenticated', userId }))
}

function clientOver(rest: PgRest): SupabaseClient {
  return createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

// The record of a press (tests/pg/bulk-ignore-record.pg.test.ts) is written by the service role.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => clientOver(createPgRest({ role: 'service_role' })),
}))

describe('a transfer row the sweep after an import missed', () => {
  it('marking rows as booked in the previous system links or proposes those a verifikat fits first', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
    await getPool().query(
      `INSERT INTO public.sie_imports (user_id, company_id, filename, file_hash, sie_type, status, fiscal_year_end)
       VALUES ($1, $2, 'books.se', 'h', 4, 'completed', '2026-12-31')`, [userId, companyId])
    const first = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const second = await insertCashAccount({ companyId, ledgerAccount: '1933', source: 'enable_banking' })
    const transfer = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: period, entryDate: '2026-11-23', description: 'transfer', sourceType: 'import',
      lines: [{ accountNumber: '1930', debitAmount: 1250, creditAmount: 0 }, { accountNumber: '1933', debitAmount: 0, creditAmount: 1250 }],
    })
    await insertTransaction({ companyId, userId, amount: 1250, date: '2026-11-23', description: 'transfer', cashAccountId: first, journalEntryId: transfer })
    // The sweep after its import missed it: open, no proposal, dated before the cut-off.
    const transferRow = await insertTransaction({ companyId, userId, amount: -1250, date: '2026-11-23', description: 'transfer', cashAccountId: second })
    // Booked split in the old system, on two verifikat: no single one fits it.
    for (const [entryDate, amount] of [['2026-11-19', 500], ['2026-11-19', 277]] as const) {
      await insertPostedJournalEntry({
        userId, companyId, fiscalPeriodId: period, entryDate, description: 'kortköp', sourceType: 'import',
        lines: [{ accountNumber: '4010', debitAmount: amount, creditAmount: 0 }, { accountNumber: '1933', debitAmount: 0, creditAmount: amount }],
      })
    }
    const splitRow = await insertTransaction({ companyId, userId, amount: -777, date: '2026-11-20', description: 'kortavräkning', cashAccountId: second })

    const client = clientFor(userId)
    const found = await findPreviousSystemRows(client, companyId, { cashAccountId: second })
    // The transfer's verifikat has a bank row already, on the other account: the row is the matcher's, not the mark's.
    expect(found).toMatchObject({ cutoff: '2026-11-23', ids: [splitRow] })

    const outcome = await markPreviousSystemRows(client, companyId, '2026-11-23', { cashAccountId: second, userId })
    expect(outcome).toMatchObject({ ok: true, transaction_ids: [splitRow], linked: 1, suggested: 0 })
    const { rows } = await getPool().query(
      'SELECT id, is_ignored, journal_entry_id FROM public.transactions WHERE id = ANY($1)', [[transferRow, splitRow]])
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(byId[transferRow]).toMatchObject({ is_ignored: false, journal_entry_id: transfer })
    expect(byId[splitRow]).toMatchObject({ is_ignored: true })
    // The press left its record, with the marked row and not the linked one.
    const { rows: records } = await getPool().query(
      "SELECT user_id, new_state FROM public.audit_log WHERE company_id = $1 AND table_name = 'transactions' AND new_state ? 'bulk_reason'", [companyId])
    expect(records).toEqual([{
      user_id: userId,
      new_state: expect.objectContaining({
        is_ignored: true,
        bulk_reason: 'previous_system',
        bulk_date: '2026-11-23',
        cash_account_id: second,
        sums: [{ currency: 'SEK', amount_out: 777, amount_in: 0 }],
        transaction_ids: [splitRow],
      }),
    }])
  })

  it('a salary verifikat dated after the last booked purchase does not vouch for the rows in between', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    await getPool().query(
      `INSERT INTO public.sie_imports (user_id, company_id, filename, file_hash, sie_type, status, fiscal_year_end)
       VALUES ($1, $2, 'books.se', 'h', 4, 'completed', '2026-12-31')`, [userId, companyId])
    const bank = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const booked = (entryDate: string, description: string, ...paid: number[]) => insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId, entryDate, description, sourceType: 'import',
      lines: [
        { accountNumber: '7210', debitAmount: paid.reduce((sum, amount) => sum + amount, 0), creditAmount: 0 },
        ...paid.map((amount) => ({ accountNumber: '1930', debitAmount: 0, creditAmount: amount })),
      ],
    })
    const row = (date: string, amount: number, journalEntryId?: string) =>
      insertTransaction({ companyId, userId, amount, date, description: 'bank row', cashAccountId: bank, journalEntryId })
    // The daily books stop on 17 April; the payroll program wrote May's and June's salary.
    await row('2026-04-17', -1840, await booked('2026-04-17', 'hotel', 1840))
    await row('2026-05-25', -28000, await booked('2026-05-27', 'salary May', 28000))
    const june = await booked('2026-06-25', 'salary June', 18000, 14000)
    const salary = await row('2026-06-25', -32000)
    const unbooked = [await row('2026-04-21', -2750), await row('2026-06-01', -12500), await row('2026-06-22', -149)]
    const client = clientFor(userId)

    // The salary payment not yet linked: it is what June's verifikat books, and nothing else is.
    expect(await findPreviousSystemRows(client, companyId)).toMatchObject({ cutoff: '2026-06-25', ids: [salary] })
    // Set aside, it still holds its verifikat: a second press finds nothing more.
    await setTransactionIgnored(client, companyId, salary, true)
    expect(await findPreviousSystemRows(client, companyId)).toMatchObject({ cutoff: '2026-06-25', ids: [] })
    await setTransactionIgnored(client, companyId, salary, false)
    await getPool().query('UPDATE public.transactions SET journal_entry_id = $1, is_business = true WHERE id = $2', [june, salary])
    expect(await findPreviousSystemRows(client, companyId)).toMatchObject({ cutoff: '2026-06-25', ids: [] })

    expect(await markPreviousSystemRows(client, companyId, '2026-06-25', { userId })).toMatchObject({ ok: true, transaction_ids: [] })
    const { rows } = await getPool().query('SELECT is_ignored FROM public.transactions WHERE id = ANY($1)', [unbooked])
    expect(rows).toEqual(unbooked.map(() => ({ is_ignored: false })))
  })

  it('a second press marks no row on the verifikat the first one used', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    await getPool().query(
      `INSERT INTO public.sie_imports (user_id, company_id, filename, file_hash, sie_type, status, fiscal_year_end)
       VALUES ($1, $2, 'books.se', 'h', 4, 'completed', '2026-12-31')`, [userId, companyId])
    const bank = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    // Two payments of 100 booked as 60 + 40, and the newest verifikat of the old books.
    for (const [entryDate, amount] of [['2026-09-17', 60], ['2026-09-17', 40], ['2026-09-22', 60], ['2026-09-22', 40], ['2026-09-30', 12]] as const) {
      await insertPostedJournalEntry({
        userId, companyId, fiscalPeriodId, entryDate, description: 'purchase', sourceType: 'import',
        lines: [{ accountNumber: '4010', debitAmount: amount, creditAmount: 0 }, { accountNumber: '1930', debitAmount: 0, creditAmount: amount }],
      })
    }
    const row = (date: string) => insertTransaction({ companyId, userId, amount: -100, date, description: 'bank row', cashAccountId: bank })
    const client = clientFor(userId)
    await setTransactionIgnored(client, companyId, await row('2026-09-12'), true)
    const rows = [await row('2026-09-18'), await row('2026-09-27')]

    for (let press = 0; press < 2; press++) {
      expect(await markPreviousSystemRows(client, companyId, '2026-09-30', { userId })).toMatchObject({ ok: true, linked: 0, suggested: 0 })
    }
    const { rows: marked } = await getPool().query('SELECT id FROM public.transactions WHERE id = ANY($1) AND is_ignored', [rows])
    expect(marked).toHaveLength(1)
  })

  it('a proposal the person has turned down is not made again, and its verifikat does not explain the row', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    await getPool().query(
      `INSERT INTO public.sie_imports (user_id, company_id, filename, file_hash, sie_type, status, fiscal_year_end)
       VALUES ($1, $2, 'books.se', 'h', 4, 'completed', '2026-12-31')`, [userId, companyId])
    const bank = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    // The row's amount three days later: near enough for a proposal, not for a link.
    const other = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId, entryDate: '2026-11-23', description: 'other purchase', sourceType: 'import',
      lines: [{ accountNumber: '4010', debitAmount: 640, creditAmount: 0 }, { accountNumber: '1930', debitAmount: 0, creditAmount: 640 }],
    })
    const row = await insertTransaction({ companyId, userId, amount: -640, date: '2026-11-20', description: 'card purchase', cashAccountId: bank })
    const client = clientFor(userId)
    const stored = async () => (await getPool().query(
      'SELECT is_ignored, journal_entry_id, potential_journal_entry_id FROM public.transactions WHERE id = $1', [row])).rows[0]

    expect(await markPreviousSystemRows(client, companyId, '2026-11-23', { userId }))
      .toMatchObject({ ok: true, transaction_ids: [], linked: 0, suggested: 1 })
    expect(await stored()).toEqual({ is_ignored: false, journal_entry_id: null, potential_journal_entry_id: other })

    expect((await rejectJournalEntrySuggestions(client, companyId, userId, [row])).rejected).toEqual([row])
    const { rows: turnedDown } = await getPool().query(
      `SELECT company_id, previous_state->>'potential_journal_entry_id' AS entry_id
         FROM public.payment_match_log WHERE transaction_id = $1 AND action = 'suggestion_cleared'`, [row])
    expect(turnedDown).toEqual([{ company_id: companyId, entry_id: other }])

    expect(await markPreviousSystemRows(client, companyId, '2026-11-23', { userId }))
      .toMatchObject({ ok: true, transaction_ids: [], linked: 0, suggested: 0 })
    expect(await stored()).toEqual({ is_ignored: false, journal_entry_id: null, potential_journal_entry_id: null })
  })

  it('a row restored from Ignorerade gets the verifikat proposed', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
    const first = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const second = await insertCashAccount({ companyId, ledgerAccount: '1933', source: 'enable_banking' })
    const transfer = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: period, entryDate: '2026-11-23', description: 'transfer',
      lines: [{ accountNumber: '1930', debitAmount: 1250, creditAmount: 0 }, { accountNumber: '1933', debitAmount: 0, creditAmount: 1250 }],
    })
    await insertTransaction({ companyId, userId, amount: 1250, date: '2026-11-23', description: 'transfer', cashAccountId: first, journalEntryId: transfer })
    const row = await insertTransaction({ companyId, userId, amount: -1250, date: '2026-11-23', description: 'transfer', cashAccountId: second })
    const client = clientFor(userId)
    await setTransactionIgnored(client, companyId, row, true)
    // Ignored: nothing is proposed.
    expect(await proposeMatchForRow(client, companyId, userId, row)).toBeNull()
    await setTransactionIgnored(client, companyId, row, false)
    expect(await proposeMatchForRow(client, companyId, userId, row)).toBe(transfer)
    const { rows } = await getPool().query('SELECT journal_entry_id, potential_journal_entry_id, potential_match_confidence FROM public.transactions WHERE id = $1', [row])
    expect({ ...rows[0], potential_match_confidence: Number(rows[0].potential_match_confidence) })
      .toEqual({ journal_entry_id: null, potential_journal_entry_id: transfer, potential_match_confidence: 0.95 })
  })
})
