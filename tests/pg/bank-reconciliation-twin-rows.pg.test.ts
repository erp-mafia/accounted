/**
 * pg-real coverage for 20261208204700_bank_reconciliation_counts_twin_booked_rows.sql.
 *
 * A bank account reached through a second connection gets a second
 * cash_accounts row (a reconnect twin: the same IBAN and currency). Rows the
 * first connection brought in stay on its row and cannot move
 * (guard_cash_transaction_binding), so when the old row ends up on another
 * ledger, its booked rows book their verifikat on the account the new row now
 * stands for. The reconciliation of that account takes them
 * (bank_account_twin_rows), and never one bank movement twice: a twin row
 * whose verifikat a row of the account itself books as well stays out.
 *
 * The status runs on a real supabase-js client over the pool, signed in as the
 * company's owner, with the ledger summaries built and not (both read paths).
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import {
  insertAuthUser,
  insertCashAccount,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
  insertTransaction,
} from './fixtures'
import { getReconciliationStatus } from '@/lib/reconciliation/bank-reconciliation'
import { listAccountItems } from '@/lib/reconciliation/items'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

function authenticatedClient(userId: string): SupabaseClient {
  const rest = createPgRest({ role: 'authenticated', userId })
  return createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

/** A made-up IBAN, stored the two ways the two connections spell it. */
const IBAN_OLD = 'se45 5000 0000 0583 9825 7466'
const IBAN_NEW = 'SE4550000000058398257466'

interface Books {
  userId: string
  companyId: string
  periods: Record<string, string>
  /** The first connection's cash account: on 1930 until reconnect() moves it to 1931. */
  old: string
  /** The second connection's cash account on 1930, set by reconnect(). */
  cash: string
  client: SupabaseClient
}

async function books(): Promise<Books> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const periods: Record<string, string> = {}
  for (const year of ['2025', '2026']) {
    periods[year] = await insertFiscalPeriod({
      userId,
      companyId,
      periodStart: `${year}-01-01`,
      periodEnd: `${year}-12-31`,
      name: year,
    })
  }
  const old = await insertCashAccount({
    companyId,
    ledgerAccount: '1930',
    iban: IBAN_OLD,
    source: 'enable_banking',
  })
  return { userId, companyId, periods, old, cash: '', client: authenticatedClient(userId) }
}

/**
 * The second connection arrives: the first connection's row moves to 1931 and
 * the new row for the same bank account takes 1930 as the primary account.
 */
async function reconnect(b: Books, options: { iban?: string; currency?: string } = {}): Promise<void> {
  await getPool().query(`UPDATE public.cash_accounts SET ledger_account = '1931' WHERE id = $1`, [b.old])
  b.cash = await insertCashAccount({
    companyId: b.companyId,
    ledgerAccount: '1930',
    iban: options.iban ?? IBAN_NEW,
    currency: options.currency ?? 'SEK',
    source: 'open_payments',
    isPrimary: true,
  })
}

/** A posted verifikat moving `account` by `amount` (+ in, - out) against 3001/6110. */
async function onBank(b: Books, date: string, amount: number, extra: Array<{ account: string; debit?: number; credit?: number }> = []) {
  const lines =
    extra.length > 0
      ? extra
      : amount >= 0
        ? [{ account: '1930', debit: amount }, { account: '3001', credit: amount }]
        : [{ account: '1930', credit: -amount }, { account: '6110', debit: -amount }]
  const id = randomUUID()
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
          description, source_type, status)
       VALUES ($1, $2, $3, $4, 0, 'A', $5, $6, 'manual', 'draft')`,
      [id, b.userId, b.companyId, b.periods[date.slice(0, 4)], date, `Verifikat ${date}`],
    )
    for (const [i, l] of lines.entries()) {
      await client.query(
        `INSERT INTO public.journal_entry_lines
           (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
         VALUES ($1, $2, $3, $4, 'SEK', $5)`,
        [id, l.account, l.debit ?? 0, l.credit ?? 0, i],
      )
    }
    await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
    await client.query('COMMIT')
    return id
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** A bank row on `cash` (the new account by default), optionally pointing at a verifikat. */
function bankRow(b: Books, date: string, amount: number, options: { entry?: string; cash?: string } = {}) {
  return insertTransaction({
    companyId: b.companyId,
    userId: b.userId,
    date,
    amount,
    journalEntryId: options.entry ?? null,
    cashAccountId: options.cash ?? b.cash,
  })
}

/** A bank row linked to a verifikat through transaction_voucher_links (the bank_line door). */
async function junction(b: Books, transactionId: string, entryId: string, amount: number) {
  await getPool().query(
    `INSERT INTO public.transaction_voucher_links
       (id, user_id, company_id, transaction_id, journal_entry_id, allocated_amount, role)
     VALUES ($1, $2, $3, $4, $5, $6, 'bank_line')`,
    [randomUUID(), b.userId, b.companyId, transactionId, entryId, amount],
  )
}

/** Runs `read` with the ledger summaries built and not built, and expects one answer. */
async function bothPaths<T>(b: Books, read: () => Promise<T>): Promise<T> {
  const indexed = await read()
  await getPool().query('DELETE FROM public.ledger_account_days_companies WHERE company_id = $1', [b.companyId])
  try {
    expect(await read()).toEqual(indexed)
  } finally {
    await getPool().query('INSERT INTO public.ledger_account_days_companies (company_id) VALUES ($1)', [b.companyId])
  }
  return indexed
}

/** The status of the new account on 1930, as the reconciliation page reads it. */
function status(b: Books, dateFrom?: string, dateTo?: string) {
  return bothPaths(b, () => getReconciliationStatus(b.client, b.companyId, dateFrom, dateTo, '1930', 'SEK', b.cash, true))
}

/** The new account's listing: bucket per item id. */
async function buckets(b: Books): Promise<Map<string, string>> {
  const listed = await bothPaths(b, () =>
    listAccountItems(b.client, b.companyId, `bank:${b.cash}`, { today: '2026-12-31', limit: 200 }),
  )
  return new Map(listed!.items.map((i) => [i.item_id, i.bucket]))
}

describe("a reconnect twin's booked rows on the account their verifikat books them on", () => {
  it('counts them, so the verifikat they book are no gap', async () => {
    const b = await books()
    // Booked on the first connection while its row was the account on 1930:
    // one by the row's own pointer, one through a voucher link.
    const fee = await onBank(b, '2026-03-18', -500)
    const feeRow = await bankRow(b, '2026-03-18', -500, { cash: b.old, entry: fee })
    const rent = await onBank(b, '2026-04-02', -1200)
    const rentRow = await bankRow(b, '2026-04-02', -1200, { cash: b.old })
    await junction(b, rentRow, rent, -1200)
    // Not booked: open work on the first connection, nothing here.
    const openOld = await bankRow(b, '2026-04-05', -300, { cash: b.old })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 10000)
    const saleRow = await bankRow(b, '2026-03-02', 10000, { entry: sale })

    expect(await status(b)).toMatchObject({
      bank_transaction_total: 8300,
      bank_transaction_count: 3,
      gl_1930_period_movement: 8300,
      difference: 0,
      matched_count: 3,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      unexplained_difference: 0,
      history_start: '2026-03-02',
      is_reconciled: true,
    })
    // A window counts them by their verifikat's date, as its own rows.
    expect(await status(b, '2026-04-01', '2026-04-30')).toMatchObject({
      bank_transaction_total: -1200,
      gl_1930_period_movement: -1200,
      difference: 0,
      matched_count: 1,
      unmatched_gl_line_count: 0,
    })

    const listed = await buckets(b)
    expect(listed.get(saleRow)).toBe('matched')
    expect(listed.get(feeRow)).toBe('matched')
    expect(listed.get(rentRow)).toBe('matched')
    expect(listed.has(openOld)).toBe(false)
    expect(listed.has(fee)).toBe(false)
    expect(listed.has(rent)).toBe(false)
  })

  it('never counts one bank movement twice: a twin row whose verifikat a row of the account books stays out', async () => {
    const b = await books()
    const card = await onBank(b, '2026-05-10', -800)
    await bankRow(b, '2026-05-10', -800, { cash: b.old, entry: card })
    const fee = await onBank(b, '2026-05-12', -90)
    const feeOld = await bankRow(b, '2026-05-12', -90, { cash: b.old })
    await junction(b, feeOld, fee, -90)
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })
    // The second connection's copies of the same two movements, booked by the
    // same verifikat: by the pointer, and by a voucher link.
    await bankRow(b, '2026-05-10', -800, { entry: card })
    const feeNew = await bankRow(b, '2026-05-12', -90)
    await junction(b, feeNew, fee, -90)

    expect(await status(b)).toMatchObject({
      bank_transaction_total: 4110,
      bank_transaction_count: 3,
      gl_1930_period_movement: 4110,
      difference: 0,
      matched_count: 3,
      unmatched_gl_line_count: 0,
      is_reconciled: true,
    })
  })

  it('leaves a same-day, same-amount row of the account open until it is linked to the verifikat or ignored', async () => {
    const b = await books()
    const coffee = await onBank(b, '2026-05-20', -250)
    await bankRow(b, '2026-05-20', -250, { cash: b.old, entry: coffee })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })
    // A date and an amount prove no movement (bank-balance-distinct-rows):
    // the row is open work, which the booking guard names as the copy of
    // the twin's booked row.
    const copy = await bankRow(b, '2026-05-20', -250)

    expect(await status(b)).toMatchObject({
      bank_transaction_total: 4500,
      gl_1930_period_movement: 4750,
      difference: -250,
      unmatched_transaction_count: 1,
      unmatched_transaction_total: -250,
      unmatched_gl_line_count: 0,
      unexplained_difference: 0,
      is_reconciled: false,
    })

    // Linked to the verifikat that books the movement, it is that movement,
    // and the twin's copy leaves the count.
    await junction(b, copy, coffee, -250)
    expect(await status(b)).toMatchObject({
      bank_transaction_total: 4750,
      gl_1930_period_movement: 4750,
      difference: 0,
      unmatched_transaction_count: 0,
      is_reconciled: true,
    })
  })

  it("keeps a twin row whose verifikat has a line on the twin's own ledger on the twin", async () => {
    const b = await books()
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })
    // A verifikat on both ledgers: its row books the 1931 line.
    const both = await onBank(b, '2026-04-10', 0, [
      { account: '1930', credit: 400 },
      { account: '1931', debit: 400 },
    ])
    await bankRow(b, '2026-04-10', 400, { cash: b.old, entry: both })

    expect(await status(b)).toMatchObject({
      bank_transaction_total: 5000,
      gl_1930_period_movement: 4600,
      matched_count: 1,
      unmatched_gl_line_count: 1,
    })
  })

  it("starts the bank's history at the twin's first counted row when that is before the account's own", async () => {
    const b = await books()
    const early = await onBank(b, '2026-02-10', -700)
    await bankRow(b, '2026-02-10', -700, { cash: b.old, entry: early })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })

    expect(await status(b, '2026-01-01', '2026-12-31')).toMatchObject({
      bank_transaction_total: 4300,
      gl_1930_period_movement: 4300,
      history_start: '2026-02-10',
      before_history_count: 0,
      before_history_total: 0,
      difference: 0,
      matched_count: 2,
      unmatched_gl_line_count: 0,
      is_reconciled: true,
    })
    // A month only the twin's rows cover has a bank side.
    expect(await status(b, '2026-02-01', '2026-02-28')).toMatchObject({
      bank_transaction_total: -700,
      gl_1930_period_movement: -700,
      difference: 0,
      matched_count: 1,
      unmatched_gl_line_count: 0,
      is_reconciled: true,
    })
  })

  it('takes no rows from an account with another IBAN or another currency', async () => {
    const other = await books()
    const paid = await onBank(other, '2026-04-10', -400)
    await bankRow(other, '2026-04-10', -400, { cash: other.old, entry: paid })
    await reconnect(other, { iban: 'DE89370400440532013000' })
    const sale = await onBank(other, '2026-03-02', 5000)
    await bankRow(other, '2026-03-02', 5000, { entry: sale })
    expect(await status(other)).toMatchObject({ bank_transaction_total: 5000, unmatched_gl_line_count: 1 })

    // An account of the same IBAN in another currency is another bank account.
    const eur = await books()
    const paidEur = await onBank(eur, '2026-04-10', -400)
    const sekRow = await bankRow(eur, '2026-04-10', -400, { cash: eur.old, entry: paidEur })
    await reconnect(eur, { currency: 'EUR' })
    await insertTransaction({ companyId: eur.companyId, userId: eur.userId, date: '2026-03-02', amount: 100, currency: 'EUR', cashAccountId: eur.cash })
    expect(await twinRows(eur, 'EUR')).toEqual([])
    expect(await twinRows(eur, 'SEK')).toEqual([])
    // The control: the same books with the second account in SEK take the row.
    await getPool().query(`UPDATE public.cash_accounts SET currency = 'SEK' WHERE id = $1`, [eur.cash])
    await bankRow(eur, '2026-03-02', 5000)
    expect(await twinRows(eur, 'SEK')).toEqual([{ transaction_id: sekRow, journal_entry_id: paidEur }])
  })
})

/** bank_account_twin_rows for the new account on 1930. */
async function twinRows(b: Books, currency: string) {
  const { rows } = await getPool().query<{ transaction_id: string; journal_entry_id: string }>(
    `SELECT transaction_id, journal_entry_id FROM public.bank_account_twin_rows($1, '1930', $2, $3, true)`,
    [b.companyId, currency, b.cash],
  )
  return rows
}
