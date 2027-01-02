/**
 * A transfer between two of the company's bank accounts (one verifikat, a line on each),
 * whose other side's bank row is already linked, reaches the second account's row, both by the
 * sweep alone and through the whole file sync. Written for the 2026-12-04 Bokio 1933 / Northmill
 * 1930 case, where the sweep after a file sync linked the ordinary rows but left the transfer row
 * without a suggestion. Since the second leg of a transfer scores for its own account's bank row
 * (#4165, 0.95), the sweep links it; a single-row proposal still proposes it.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import { insertAuthUser, insertCashAccount, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry, insertTransaction } from './fixtures'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'
import { syncFetchedStatement } from '@/lib/bank-browser/sync-statement'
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

describe('transfer leg after a sync', () => {
  it('links the transfer verifikat to the second account when the first side is linked', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
    const northmill = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const bokio = await insertCashAccount({ companyId, ledgerAccount: '1933', source: 'enable_banking' })

    const transfer = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: period, entryDate: '2026-11-23', description: 'northmill',
      lines: [{ accountNumber: '1930', debitAmount: 16000.00, creditAmount: 0 }, { accountNumber: '1933', debitAmount: 0, creditAmount: 16000.00 }],
    })
    // The Northmill side, linked since earlier.
    await insertTransaction({ companyId, userId, amount: 16000.00, date: '2026-11-23', description: 'bokio', cashAccountId: northmill, journalEntryId: transfer })
    // The Bokio side, just synced from the statement file.
    const row = await insertTransaction({ companyId, userId, amount: -16000.00, date: '2026-11-23', description: 'northmill', cashAccountId: bokio })

    const sweep = await runUnattendedReconciliationSweep(clientFor(userId), companyId, userId, { dateFrom: '2026-11-19', dateTo: '2026-11-23' })
    const { rows } = await getPool().query(
      'SELECT journal_entry_id, potential_journal_entry_id, potential_match_confidence FROM public.transactions WHERE id = $1', [row])
    expect({ applied: sweep.applied, suggested: sweep.suggested }).toEqual({ applied: 1, suggested: 0 })
    expect(rows[0]).toMatchObject({ journal_entry_id: transfer, potential_journal_entry_id: null })
  })

  it('the file sync path links it too', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
    // A completed SIE import covering the dates: the import runs its sweep.
    await getPool().query(
      `INSERT INTO public.sie_imports (user_id, company_id, filename, file_hash, sie_type, status, fiscal_year_end)
       VALUES ($1, $2, 'bokio.se', 'h', 4, 'completed', '2026-12-31')`, [userId, companyId])
    for (const [number, name] of [['1930', 'Företagskonto'], ['1933', 'Bokio företagskonto']]) {
      await getPool().query(
        `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
         VALUES ($1, $2, $3, $4, 1, 'asset', 'debit') ON CONFLICT DO NOTHING`, [userId, companyId, number, name])
    }
    const northmill = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const bokio = await insertCashAccount({ companyId, ledgerAccount: '1933', source: 'enable_banking' })
    const je = (date: string, lines: Array<[string, number, number]>, description: string) => insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: period, entryDate: date, description,
      lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
    })
    const sajn = await je('2026-11-19', [['6540', 500, 0], ['1933', 0, 500]], 'SAJN SE')
    const transfer = await je('2026-11-23', [['1930', 16000.00, 0], ['1933', 0, 16000.00]], 'northmill')
    const tele2 = await je('2026-11-23', [['6212', 99, 0], ['1933', 0, 99]], 'Tele2')
    await insertTransaction({ companyId, userId, amount: 16000.00, date: '2026-11-23', description: 'bokio', cashAccountId: northmill, journalEntryId: transfer })
    await insertTransaction({ companyId, userId, amount: -500, date: '2026-11-19', description: 'SAJN SE', cashAccountId: bokio, journalEntryId: sajn })

    const text = ['#BOKIO-KONTOUTDRAG', 'Kontonummer;9660-1234567', 'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo',
      '2026-11-23;2026-11-23;tele2;-99.00;0.00', '2026-11-23;2026-11-23;northmill;-16000.00;99.00', '2026-11-19;2026-11-19;SAJN SE;-500.00;16099.00'].join('\n')
    const buffer = new TextEncoder().encode(text).buffer as ArrayBuffer
    const client = clientFor(userId)
    const log = { debug() {}, info() {}, warn() {}, error() {}, child() { return log } }
    const outcome = await syncFetchedStatement({ supabase: client, companyId, userId, log: log as never, role: 'owner' }, { file: buffer, cashAccountId: bokio, filename: 'bokio.txt' })
    expect(outcome).toMatchObject({ ok: true })
    const { rows } = await getPool().query(
      `SELECT description, journal_entry_id, potential_journal_entry_id FROM public.transactions WHERE cash_account_id = $1 AND date = '2026-11-23' ORDER BY description`, [bokio])
    const { rows: imports } = await getPool().query('SELECT sie_sweep FROM public.bank_file_imports WHERE company_id = $1', [companyId])
    expect({ outcome, sweep: imports[0]?.sie_sweep, rows: rows.map((r) => [r.description, r.journal_entry_id === tele2 ? 'tele2' : r.journal_entry_id === transfer ? 'transfer' : r.journal_entry_id, r.potential_journal_entry_id]) })
      .toMatchObject({ rows: [['northmill', 'transfer', null], ['tele2', 'tele2', null]] })
  })

  it('links it among the same-day rows the sweep links (the dev shape)', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
    await getPool().query(
      `INSERT INTO public.sie_imports (user_id, company_id, filename, file_hash, sie_type, status, fiscal_year_end)
       VALUES ($1, $2, 'bokio.se', 'h', 4, 'completed', '2026-12-31')`, [userId, companyId])
    for (const [number, name] of [['1930', 'Northmill'], ['1933', 'Bokio företagskonto'], ['1940', 'Avanza']]) {
      await getPool().query(
        `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
         VALUES ($1, $2, $3, $4, 1, 'asset', 'debit') ON CONFLICT DO NOTHING`, [userId, companyId, number, name])
    }
    const northmill = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const bokio = await insertCashAccount({ companyId, ledgerAccount: '1933', source: 'enable_banking' })
    await insertCashAccount({ companyId, ledgerAccount: '1940' })
    const je = (date: string, lines: Array<[string, number, number]>, description: string) => insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: period, entryDate: date, description,
      lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
    })
    const sajn = await je('2026-11-19', [['2641', 57.25, 0], ['6540', 229, 0], ['1933', 0, 286.25]], 'SAJN SE')
    await je('2026-11-23', [['2514', 0, 1606.25], ['7412', 6621, 0], ['7533', 1606.25, 0], ['1933', 0, 6621]], 'tjänstepension')
    await je('2026-11-23', [['2641', 299.89, 0], ['3740', 0, 0.45], ['6212', 1199.56, 0], ['1933', 0, 1499]], 'telia')
    await je('2026-11-23', [['2641', 43.2, 0], ['7690', 720, 0], ['1933', 0, 763.2]], 'kaffebönor')
    await je('2026-11-23', [['2641', 260, 0], ['7621', 1040, 0], ['1933', 0, 1300]], 'massage')
    await je('2026-11-23', [['2641', 2520.8, 0], ['5410', 10083.2, 0], ['1933', 0, 12604]], 'hårddiskar')
    await je('2026-11-23', [['2641', 19.8, 0], ['6212', 79.2, 0], ['1933', 0, 99]], 'tele2')
    await je('2026-11-23', [['2893', 25.8, 0], ['1933', 0, 25.8]], 'utlägg ägare')
    const transfer = await je('2026-11-23', [['1930', 16000.00, 0], ['1933', 0, 16000.00]], 'northmill')
    await insertTransaction({ companyId, userId, amount: 16000.00, date: '2026-11-23', description: 'bokio', cashAccountId: northmill, journalEntryId: transfer })
    await insertTransaction({ companyId, userId, amount: -286.25, date: '2026-11-19', description: 'SAJN SE', cashAccountId: bokio, journalEntryId: sajn })

    const rowsIn: Array<[string, number, number]> = [['tele2', -99, 0], ['hårddiskar', -12604, 99], ['utlägg ägare', -25.8, 12703], ['massage', -1300, 12728.8],
      ['northmill', -16000.00, 14028.8], ['kaffebönor', -763.2, 30028.80], ['telia', -1499, 30792.00], ['tjänstepension', -6621, 32291.00]]
    const text = ['#BOKIO-KONTOUTDRAG', 'Kontonummer;9660-1234567', 'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo',
      ...rowsIn.map(([d, a, b]) => `2026-11-23;2026-11-23;${d};${a.toFixed(2)};${b.toFixed(2)}`),
      '2026-11-19;2026-11-19;SAJN SE;-286.25;39396.55'].join('\n')
    const buffer = new TextEncoder().encode(text).buffer as ArrayBuffer
    const log = { debug() {}, info() {}, warn() {}, error() {}, child() { return log } }
    const outcome = await syncFetchedStatement({ supabase: clientFor(userId), companyId, userId, log: log as never, role: 'owner' }, { file: buffer, cashAccountId: bokio, filename: 'bokio.txt' })
    expect(outcome).toMatchObject({ ok: true })
    const { rows } = await getPool().query(
      `SELECT description, journal_entry_id = $2 AS linked, potential_journal_entry_id FROM public.transactions WHERE cash_account_id = $1 AND date = '2026-11-23' ORDER BY description`, [bokio, transfer])
    const { rows: imports } = await getPool().query('SELECT sie_sweep FROM public.bank_file_imports WHERE company_id = $1', [companyId])
    expect({ sweep: imports[0]?.sie_sweep, rows: rows.map((r) => [r.description, r.linked, r.potential_journal_entry_id]) })
      .toMatchObject({ rows: expect.arrayContaining([['northmill', true, null]]) })
    // The statement's closing balance (after tele2, the day's last row) is the account's balance now.
    expect(outcome).toMatchObject({ ok: true, data: { balance: { date: '2026-11-23', amount: 0 } } })
    const { rows: account } = await getPool().query('SELECT balance, balance_reference FROM public.cash_accounts WHERE id = $1', [bokio])
    expect({ ...account[0], balance: Number(account[0].balance) }).toMatchObject({ balance: 0, balance_reference: { date: '2026-11-23', type: 'statement' } })

    // The same file again: nothing new, and the balance (put back to the old bank one) comes from it again.
    await getPool().query('UPDATE public.cash_accounts SET balance = 39396.55, balance_updated_at = $2, balance_reference = NULL WHERE id = $1', [bokio, '2026-11-22T02:56:13Z'])
    const again = await syncFetchedStatement({ supabase: clientFor(userId), companyId, userId, log: log as never, role: 'owner' }, { file: buffer, cashAccountId: bokio, filename: 'bokio.txt' })
    expect(again).toMatchObject({ ok: true, data: { already_imported: true, imported: 0, balance: { date: '2026-11-23', amount: 0 } } })
    // Not onto another account: its rows are not that account's.
    const again2 = await syncFetchedStatement({ supabase: clientFor(userId), companyId, userId, log: log as never, role: 'owner' }, { file: buffer, cashAccountId: northmill, filename: 'bokio.txt' })
    expect(again2).toMatchObject({ ok: true, data: { already_imported: true } })
    expect((again2 as { data: { balance?: unknown } }).data.balance).toBeUndefined()
  })

  it('leaves a transfer leg whose verifikat already has a bank row open when marking the previous system\'s rows', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
    await getPool().query(
      `INSERT INTO public.sie_imports (user_id, company_id, filename, file_hash, sie_type, status, fiscal_year_end)
       VALUES ($1, $2, 'bokio.se', 'h', 4, 'completed', '2026-12-31')`, [userId, companyId])
    const northmill = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const bokio = await insertCashAccount({ companyId, ledgerAccount: '1933', source: 'enable_banking' })
    const transfer = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: period, entryDate: '2026-11-23', description: 'northmill', sourceType: 'import',
      lines: [{ accountNumber: '1930', debitAmount: 16000.00, creditAmount: 0 }, { accountNumber: '1933', debitAmount: 0, creditAmount: 16000.00 }],
    })
    await insertTransaction({ companyId, userId, amount: 16000.00, date: '2026-11-23', description: 'bokio', cashAccountId: northmill, journalEntryId: transfer })
    // The sweep after its import missed it: open, no proposal, dated before the cut-off.
    const transferRow = await insertTransaction({ companyId, userId, amount: -16000.00, date: '2026-11-23', description: 'northmill', cashAccountId: bokio })
    // Booked split in the old system: no single verifikat fits it, two of them together explain it.
    for (const amount of [500, 277]) {
      await insertPostedJournalEntry({
        userId, companyId, fiscalPeriodId: period, entryDate: '2026-11-20', description: 'kortavräkning', sourceType: 'import',
        lines: [{ accountNumber: '6110', debitAmount: amount, creditAmount: 0 }, { accountNumber: '1933', debitAmount: 0, creditAmount: amount }],
      })
    }
    const splitRow = await insertTransaction({ companyId, userId, amount: -777, date: '2026-11-20', description: 'kortavräkning', cashAccountId: bokio })

    const client = clientFor(userId)
    const found = await findPreviousSystemRows(client, companyId, { cashAccountId: bokio })
    expect(found).toMatchObject({ cutoff: '2026-11-23' })
    // Only rows the imported books explain are offered, and a verifikat with a bank
    // row linked explains no other: the transfer's second leg is not offered, but marking
    // still links it to its verifikat.
    expect(found.ids).toEqual([splitRow])

    const outcome = await markPreviousSystemRows(client, companyId, '2026-11-23', { cashAccountId: bokio, userId })
    expect(outcome).toMatchObject({ ok: true, transaction_ids: [splitRow], linked: 1, suggested: 0 })
    const { rows } = await getPool().query(
      'SELECT id, is_ignored, journal_entry_id FROM public.transactions WHERE id = ANY($1)', [[transferRow, splitRow]])
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(byId[transferRow]).toMatchObject({ is_ignored: false, journal_entry_id: transfer })
    expect(byId[splitRow]).toMatchObject({ is_ignored: true })
  })

  it('a row restored from Ignorerade gets the verifikat proposed', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    const period = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31', name: '2026' })
    const northmill = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const bokio = await insertCashAccount({ companyId, ledgerAccount: '1933', source: 'enable_banking' })
    const transfer = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: period, entryDate: '2026-11-23', description: 'northmill',
      lines: [{ accountNumber: '1930', debitAmount: 16000.00, creditAmount: 0 }, { accountNumber: '1933', debitAmount: 0, creditAmount: 16000.00 }],
    })
    await insertTransaction({ companyId, userId, amount: 16000.00, date: '2026-11-23', description: 'bokio', cashAccountId: northmill, journalEntryId: transfer })
    const row = await insertTransaction({ companyId, userId, amount: -16000.00, date: '2026-11-23', description: 'northmill', cashAccountId: bokio })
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

  it('the same statement onto a new account after the old one went with its rows imports again', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = $2`, [userId, companyId])
    for (const [number, name] of [['1930', 'Företagskonto'], ['1935', 'Sparkonto'], ['1937', 'Sparkonto']]) {
      await getPool().query(
        `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
         VALUES ($1, $2, $3, $4, 1, 'asset', 'debit') ON CONFLICT DO NOTHING`, [userId, companyId, number, name])
    }
    await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const first = await insertCashAccount({ companyId, ledgerAccount: '1935' })
    const text = ['#BOKIO-KONTOUTDRAG', 'Kontonummer;9660-1234567', 'Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo',
      '2026-12-03;2026-12-03;Insättning;1000.00;1000.00'].join('\n')
    const file = () => new TextEncoder().encode(text).buffer as ArrayBuffer
    const log = { debug() {}, info() {}, warn() {}, error() {}, child() { return log } }
    const ctx = { supabase: clientFor(userId), companyId, userId, log: log as never, role: 'owner' }
    expect(await syncFetchedStatement(ctx, { file: file(), cashAccountId: first, filename: 'sparkonto.txt' })).toMatchObject({ ok: true, data: { imported: 1 } })
    // The test account goes with its (unbooked) rows; the import record stays.
    await getPool().query('DELETE FROM public.transactions WHERE cash_account_id = $1', [first])
    await getPool().query('DELETE FROM public.cash_accounts WHERE id = $1', [first])
    const second = await insertCashAccount({ companyId, ledgerAccount: '1937' })
    const outcome = await syncFetchedStatement(ctx, { file: file(), cashAccountId: second, filename: 'sparkonto.txt' })
    expect(outcome).toMatchObject({ ok: true, data: { imported: 1, already_imported: false, balance: { date: '2026-12-03', amount: 1000 } } })
    const { rows } = await getPool().query('SELECT count(*)::int AS n FROM public.transactions WHERE cash_account_id = $1', [second])
    expect(rows[0].n).toBe(1)
    // And again: now it is imported, with its row here.
    expect(await syncFetchedStatement(ctx, { file: file(), cashAccountId: second, filename: 'sparkonto.txt' })).toMatchObject({ ok: true, data: { already_imported: true, imported: 0 } })
  })
})
