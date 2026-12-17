/**
 * Rows the matcher can place before they are marked as booked in the previous system, and a row
 * restored from Ignorerade: a transfer between two of the company's bank accounts (one verifikat,
 * a line on each) whose other bank row is already linked. The sweep after the SIE import missed
 * the second row; marking links it instead of hiding it, and restoring it proposes the verifikat.
 * A proposal the person has turned down no longer holds its row back: marking takes it.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import { insertAuthUser, insertCashAccount, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry, insertTransaction, seedCompany, setActiveCompany } from './fixtures'
import { rejectJournalEntrySuggestions } from '@/lib/reconciliation/suggestions'
import { findPreviousSystemRows, markPreviousSystemRows } from '@/lib/transactions/previous-system-rows'
import { setTransactionIgnored } from '@/lib/transactions/ignore'
import { proposeMatchForRow } from '@/lib/transactions/propose-match'

class UnusedRealtimeTransport {
  constructor() { throw new Error('pg-real: realtime is not used') }
}

function clientFor(userId: string): SupabaseClient {
  const rest = createPgRest({ role: 'authenticated', userId })
  return createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}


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
    // Booked split in the old system: nothing fits it.
    const splitRow = await insertTransaction({ companyId, userId, amount: -777, date: '2026-11-20', description: 'kortavräkning', cashAccountId: second })

    const client = clientFor(userId)
    const found = await findPreviousSystemRows(client, companyId, { cashAccountId: second })
    expect(found).toMatchObject({ cutoff: '2026-11-23' })
    expect(new Set(found.ids)).toEqual(new Set([transferRow, splitRow]))

    const outcome = await markPreviousSystemRows(client, companyId, '2026-11-23', { cashAccountId: second, userId })
    expect(outcome).toMatchObject({ ok: true, transaction_ids: [splitRow], linked: 1, suggested: 0 })
    const { rows } = await getPool().query(
      'SELECT id, is_ignored, journal_entry_id FROM public.transactions WHERE id = ANY($1)', [[transferRow, splitRow]])
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(byId[transferRow]).toMatchObject({ is_ignored: false, journal_entry_id: transfer })
    expect(byId[splitRow]).toMatchObject({ is_ignored: true })
  })

  it('a proposal the person has turned down is not made again: the next press marks the row', async () => {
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
      .toMatchObject({ ok: true, transaction_ids: [row], linked: 0, suggested: 0 })
    expect(await stored()).toEqual({ is_ignored: true, journal_entry_id: null, potential_journal_entry_id: null })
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
