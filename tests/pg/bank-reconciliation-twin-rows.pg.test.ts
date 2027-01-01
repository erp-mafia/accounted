/**
 * pg-real coverage for 20261209224742_bank_reconciliation_counts_twin_booked_rows.sql.
 *
 * A bank account reached through a second connection gets a second
 * cash_accounts row (a reconnect twin: the same IBAN and currency). Booked
 * rows stay on the row their connection put them on
 * (guard_cash_transaction_binding), and two cash accounts never share a ledger
 * account, so one twin ends up on another ledger while the verifikat its rows
 * booked keep their bank line on the account's. The reconciliation of that
 * account takes those rows (bank_account_twin_rows):
 *
 *   - a twin's booked rows whose verifikat book them on the account count, in
 *     the status, the listing and the balance check, also where they are the
 *     only bank rows of a month;
 *   - a twin row booked on another ledger account, an unbooked one and an
 *     ignored one do not;
 *   - one bank movement both connections brought in counts once: a copy that
 *     was set aside is ignored on either side, a twin row whose verifikat a
 *     row of the account itself holds stays out, so do the rows of two twins
 *     that one verifikat books, and a twin row waits while the account holds
 *     an open row that may be its copy;
 *   - an account with another IBAN or currency, or with no IBAN, is no twin;
 *   - another company's rows are never read, and nobody outside the company
 *     reads the rule's answer;
 *   - a company without a twin, and the twin's own reconciliation, read
 *     exactly what the previous functions read.
 *
 * The status runs on a real supabase-js client over the pool, signed in as the
 * company's owner, with the ledger summaries built and not (both read paths).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

async function books(options: { iban?: string | null } = {}): Promise<Books> {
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
    iban: options.iban === undefined ? IBAN_OLD : options.iban,
    source: 'enable_banking',
  })
  return { userId, companyId, periods, old, cash: '', client: authenticatedClient(userId) }
}

/**
 * The second connection arrives: the first connection's row moves to 1931 and
 * the new row for the same bank account takes 1930 as the primary account.
 */
async function reconnect(b: Books, options: { iban?: string | null; currency?: string } = {}): Promise<void> {
  await getPool().query(`UPDATE public.cash_accounts SET ledger_account = '1931' WHERE id = $1`, [b.old])
  b.cash = await insertCashAccount({
    companyId: b.companyId,
    ledgerAccount: '1930',
    iban: options.iban === undefined ? IBAN_NEW : options.iban,
    currency: options.currency ?? 'SEK',
    source: 'open_payments',
    isPrimary: true,
  })
}

type Line = { account: string; debit?: number; credit?: number }

/** A posted verifikat moving 1930 by `amount` (+ in, - out) against 3001/6110, or with the `lines` given. */
async function onBank(b: Books, date: string, amount: number, lines?: Line[]) {
  const posted: Line[] =
    lines ??
    (amount >= 0
      ? [{ account: '1930', debit: amount }, { account: '3001', credit: amount }]
      : [{ account: '1930', credit: -amount }, { account: '6110', debit: -amount }])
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
    for (const [i, l] of posted.entries()) {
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
function bankRow(
  b: Books,
  date: string,
  amount: number,
  options: { entry?: string; cash?: string | null; ignored?: boolean } = {},
) {
  return insertTransaction({
    companyId: b.companyId,
    userId: b.userId,
    date,
    amount,
    journalEntryId: options.entry ?? null,
    cashAccountId: options.cash === undefined ? b.cash : options.cash,
    isIgnored: options.ignored ?? false,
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

/** bank_account_twin_rows for the new account on 1930, as `client` reads it (the owner by default). */
async function twinRows(b: Books, currency = 'SEK', client: SupabaseClient = b.client) {
  const { data, error } = await client.rpc('bank_account_twin_rows', {
    p_company_id: b.companyId,
    p_account_number: '1930',
    p_currency: currency,
    p_cash_account_id: b.cash,
    p_include_unassigned: true,
  })
  if (error) throw new Error(error.message)
  return (data ?? []) as Array<{ transaction_id: string; journal_entry_id: string }>
}

/** get_bank_balance_facts for the new account through the end of 2026. */
async function balanceFacts(b: Books): Promise<Record<string, unknown>> {
  const { data, error } = await b.client.rpc('get_bank_balance_facts', {
    p_company_id: b.companyId,
    p_cash_account_id: b.cash,
    p_include_unassigned: true,
    p_currency: 'SEK',
    p_through: '2026-12-31',
  })
  if (error) throw new Error(error.message)
  return data as Record<string, unknown>
}

describe("a reconnect twin's booked rows on the account their verifikat book them on", () => {
  it('counts them, so the verifikat they book are no gap', async () => {
    const b = await books()
    // Booked on the first connection while its row was the account on 1930:
    // one by the row's own pointer and a voucher link to the same verifikat,
    // one through a voucher link alone.
    const fee = await onBank(b, '2026-03-18', -500)
    const feeRow = await bankRow(b, '2026-03-18', -500, { cash: b.old, entry: fee })
    await junction(b, feeRow, fee, -500)
    const rent = await onBank(b, '2026-04-02', -1200)
    const rentRow = await bankRow(b, '2026-04-02', -1200, { cash: b.old })
    await junction(b, rentRow, rent, -1200)
    // Not booked: open work on the first connection, nothing here.
    const openOld = await bankRow(b, '2026-04-05', -300, { cash: b.old })
    // Set aside on the first connection: no movement anywhere.
    const ignoredOld = await bankRow(b, '2026-04-06', -75, { cash: b.old, ignored: true })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 10000)
    const saleRow = await bankRow(b, '2026-03-02', 10000, { entry: sale })

    expect(await status(b)).toMatchObject({
      bank_transaction_total: 8300,
      bank_transaction_count: 3,
      ignored_transaction_count: 0,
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
    expect(listed.has(ignoredOld)).toBe(false)
    expect(listed.has(fee)).toBe(false)
    expect(listed.has(rent)).toBe(false)

    // One pair per row and verifikat, however many anchors tie them.
    const pairs = await twinRows(b)
    expect(pairs).toHaveLength(2)
    expect(pairs).toEqual(
      expect.arrayContaining([
        { transaction_id: feeRow, journal_entry_id: fee },
        { transaction_id: rentRow, journal_entry_id: rent },
      ]),
    )
  })

  it("takes the bank's saldo back by them too, in the status and in the balance check", async () => {
    const b = await books()
    const fee = await onBank(b, '2026-03-18', -500)
    await bankRow(b, '2026-03-18', -500, { cash: b.old, entry: fee })
    await bankRow(b, '2026-04-05', -300, { cash: b.old })
    await bankRow(b, '2026-04-06', -75, { cash: b.old, ignored: true })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 10000)
    await bankRow(b, '2026-03-02', 10000, { entry: sale })
    await bankRow(b, '2026-05-02', -40)
    // The bank stood at 1 000 before its first row: 1 000 + 10 000 - 500 - 40.
    await getPool().query(`UPDATE public.cash_accounts SET balance = 10460, balance_updated_at = now() WHERE id = $1`, [b.cash])

    expect(await status(b, '2026-01-01', '2026-12-31')).toMatchObject({
      bank_transaction_total: 9460,
      history_start: '2026-03-02',
      saldo_at_start: 1000,
    })
    expect(await balanceFacts(b)).toMatchObject({
      history_start: '2026-03-02',
      rows_count: 3,
      rows_total: 9460,
      unbooked_count: 1,
      unbooked_total: -40,
      ignored_count: 0,
      ignored_total: 0,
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
    expect(await balanceFacts(b)).toMatchObject({ history_start: '2026-02-10', rows_total: 4300 })
  })

  it('leaves a twin row booked on another ledger account on the twin', async () => {
    const b = await books()
    // Booked before the reconnect on 1930, and after it also on the twin's own
    // ledger: a row two verifikat book, one of them not here.
    const half = await onBank(b, '2026-04-20', -500)
    const split = await bankRow(b, '2026-04-20', -900, { cash: b.old, entry: half })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })
    // A verifikat on the twin's own ledger only.
    const onTwin = await onBank(b, '2026-04-08', 0, [
      { account: '1931', credit: 250 },
      { account: '6110', debit: 250 },
    ])
    await bankRow(b, '2026-04-08', -250, { cash: b.old, entry: onTwin })
    // A verifikat on both ledgers: its row books the 1931 line.
    const both = await onBank(b, '2026-04-10', 0, [
      { account: '1930', credit: 400 },
      { account: '1931', debit: 400 },
    ])
    await bankRow(b, '2026-04-10', 400, { cash: b.old, entry: both })
    const rest = await onBank(b, '2026-04-20', 0, [
      { account: '1931', credit: 400 },
      { account: '6110', debit: 400 },
    ])
    await junction(b, split, rest, -400)

    expect(await twinRows(b)).toEqual([])
    expect(await status(b)).toMatchObject({
      bank_transaction_total: 5000,
      bank_transaction_count: 1,
      gl_1930_period_movement: 4100,
      matched_count: 1,
      // The 1930 lines of the transfer and of the split row's first verifikat.
      unmatched_gl_line_count: 2,
    })
  })

  it('counts one bank movement once when both connections brought it in', async () => {
    const b = await books()
    // The first connection's copy was set aside; the account's own is booked.
    await bankRow(b, '2026-05-08', -640, { cash: b.old, ignored: true })
    // The first connection's copy is booked; the account's own was set aside.
    const tax = await onBank(b, '2026-05-09', -310)
    const taxOld = await bankRow(b, '2026-05-09', -310, { cash: b.old, entry: tax })
    // Both copies are booked by one verifikat: by the pointer, and by a link.
    const card = await onBank(b, '2026-05-10', -800)
    await bankRow(b, '2026-05-10', -800, { cash: b.old, entry: card })
    const fee = await onBank(b, '2026-05-12', -90)
    const feeOld = await bankRow(b, '2026-05-12', -90, { cash: b.old })
    await junction(b, feeOld, fee, -90)
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })
    const phone = await onBank(b, '2026-05-08', -640)
    await bankRow(b, '2026-05-08', -640, { entry: phone })
    await bankRow(b, '2026-05-09', -310, { ignored: true })
    await bankRow(b, '2026-05-10', -800, { entry: card })
    const feeNew = await bankRow(b, '2026-05-12', -90)
    await junction(b, feeNew, fee, -90)

    // 5 000 - 640 - 310 - 800 - 90: each movement once.
    expect(await status(b)).toMatchObject({
      bank_transaction_total: 3160,
      bank_transaction_count: 5,
      ignored_transaction_count: 1,
      ignored_transaction_total: -310,
      gl_1930_period_movement: 3160,
      difference: 0,
      matched_count: 5,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      unexplained_difference: 0,
      is_reconciled: true,
    })
    // Of the first connection's four rows, the one nothing of the account's own stands for.
    expect(await twinRows(b)).toEqual([{ transaction_id: taxOld, journal_entry_id: tax }])
    expect(await balanceFacts(b)).toMatchObject({ rows_count: 5, rows_total: 3160, ignored_count: 1 })
  })

  it('counts neither row of two twins that one verifikat books, so a third connection never counts a movement twice', async () => {
    // The first connection brought in a card payment and booked it; the second
    // brought in a copy of it and linked the copy to the same verifikat while
    // it was the account on 1930. When a third connection takes 1930, both
    // rows are twins of it: one movement two connections brought in (or a
    // payment in parts), and neither row is the account's own.
    const b = await books()
    const card = await onBank(b, '2026-05-10', -800)
    const cardOld = await bankRow(b, '2026-05-10', -800, { cash: b.old, entry: card })
    const fee = await onBank(b, '2026-05-12', -90)
    const feeOld = await bankRow(b, '2026-05-12', -90, { cash: b.old, entry: fee })
    await reconnect(b)
    const second = b.cash
    const copy = await bankRow(b, '2026-05-10', -800)
    await junction(b, copy, card, -800)
    // While the second connection is the account, its own row holds the verifikat.
    expect(await twinRows(b)).toEqual([{ transaction_id: feeOld, journal_entry_id: fee }])

    await getPool().query(
      `UPDATE public.cash_accounts SET ledger_account = '1932', is_primary = false WHERE id = $1`,
      [second],
    )
    b.cash = await insertCashAccount({
      companyId: b.companyId,
      ledgerAccount: '1930',
      iban: IBAN_NEW,
      source: 'open_payments',
      isPrimary: true,
    })
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })

    // Both copies of the card payment are booked on 1930, one on each twin:
    // neither is added, and the verifikat reads as it did before this rule.
    const counted = await twinRows(b)
    expect(counted.map((r) => r.transaction_id)).not.toContain(cardOld)
    expect(counted.map((r) => r.transaction_id)).not.toContain(copy)
    expect(counted).toEqual([{ transaction_id: feeOld, journal_entry_id: fee }])
    expect(await status(b)).toMatchObject({
      bank_transaction_total: 4910,
      bank_transaction_count: 2,
      gl_1930_period_movement: 4110,
      matched_count: 2,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 1,
      is_reconciled: false,
    })
    expect(await balanceFacts(b)).toMatchObject({ rows_count: 2, rows_total: 4910 })
  })

  it('waits with a twin row while its possible copy is open work on the account, and counts once however that is settled', async () => {
    // An open row of the account with the twin row's amount within three days
    // is what the booking guard names as its possible copy
    // (detectBookedDuplicateTransaction). It is in the bank total already, so
    // the twin's row is not added on top: the pair reads as it did before the
    // rule until a person settles the open row.
    async function withOpenCopy() {
      const b = await books()
      const coffee = await onBank(b, '2026-05-20', -250)
      const coffeeOld = await bankRow(b, '2026-05-20', -250, { cash: b.old, entry: coffee })
      await reconnect(b)
      const sale = await onBank(b, '2026-03-02', 5000)
      await bankRow(b, '2026-03-02', 5000, { entry: sale })
      const copy = await bankRow(b, '2026-05-20', -250)
      expect(await twinRows(b)).toEqual([])
      expect(await status(b)).toMatchObject({
        bank_transaction_total: 4750,
        bank_transaction_count: 2,
        gl_1930_period_movement: 4750,
        difference: 0,
        matched_count: 1,
        unmatched_transaction_count: 1,
        unmatched_transaction_total: -250,
        unmatched_gl_line_count: 1,
        unexplained_difference: 0,
        is_reconciled: false,
      })
      return { b, coffee, coffeeOld, copy }
    }

    // Linked to the verifikat that books the movement, it is that movement,
    // and the twin's copy stays out.
    const linked = await withOpenCopy()
    await junction(linked.b, linked.copy, linked.coffee, -250)
    expect(await twinRows(linked.b)).toEqual([])
    expect(await status(linked.b)).toMatchObject({
      bank_transaction_total: 4750,
      bank_transaction_count: 2,
      gl_1930_period_movement: 4750,
      difference: 0,
      matched_count: 2,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      is_reconciled: true,
    })

    // Set aside as the copy it is, the twin's row is the movement.
    const ignored = await withOpenCopy()
    await getPool().query('UPDATE public.transactions SET is_ignored = true WHERE id = $1', [ignored.copy])
    expect(await twinRows(ignored.b)).toEqual([{ transaction_id: ignored.coffeeOld, journal_entry_id: ignored.coffee }])
    expect(await status(ignored.b)).toMatchObject({
      bank_transaction_total: 4750,
      bank_transaction_count: 2,
      ignored_transaction_count: 1,
      gl_1930_period_movement: 4750,
      difference: 0,
      matched_count: 2,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      is_reconciled: true,
    })

    // Booked as the second payment it was, both are movements.
    const second = await withOpenCopy()
    const again = await onBank(second.b, '2026-05-20', -250)
    await getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [second.copy, again])
    expect(await twinRows(second.b)).toHaveLength(1)
    expect(await status(second.b)).toMatchObject({
      bank_transaction_total: 4500,
      bank_transaction_count: 3,
      gl_1930_period_movement: 4500,
      difference: 0,
      matched_count: 3,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      is_reconciled: true,
    })
  })

  it("reads an open row as a twin row's possible copy only at its amount and within three days", async () => {
    const b = await books()
    const near = await onBank(b, '2026-05-20', -250)
    await bankRow(b, '2026-05-20', -250, { cash: b.old, entry: near })
    const far = await onBank(b, '2026-06-10', -250)
    const farOld = await bankRow(b, '2026-06-10', -250, { cash: b.old, entry: far })
    const other = await onBank(b, '2026-05-21', -260)
    const otherOld = await bankRow(b, '2026-05-21', -260, { cash: b.old, entry: other })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 5000)
    await bankRow(b, '2026-03-02', 5000, { entry: sale })
    // Three days after the first, four days before the second, and at the
    // amount of neither the third nor a private row.
    await bankRow(b, '2026-05-23', -250)
    await bankRow(b, '2026-06-14', -250)
    const privateRow = await bankRow(b, '2026-05-21', -260)
    await getPool().query('UPDATE public.transactions SET is_business = false WHERE id = $1', [privateRow])

    const counted = (await twinRows(b)).map((r) => r.transaction_id).sort()
    expect(counted).toEqual([farOld, otherOld].sort())
  })

  it('takes no rows from an account with another IBAN, another currency or no IBAN', async () => {
    const other = await books()
    const paid = await onBank(other, '2026-04-10', -400)
    await bankRow(other, '2026-04-10', -400, { cash: other.old, entry: paid })
    await reconnect(other, { iban: 'DE89370400440532013000' })
    const sale = await onBank(other, '2026-03-02', 5000)
    await bankRow(other, '2026-03-02', 5000, { entry: sale })
    expect(await twinRows(other)).toEqual([])
    expect(await status(other)).toMatchObject({ bank_transaction_total: 5000, unmatched_gl_line_count: 1 })

    // Two accounts without an IBAN are two accounts: a missing IBAN is no identity.
    const manual = await books({ iban: null })
    const cash = await onBank(manual, '2026-04-10', -400)
    await bankRow(manual, '2026-04-10', -400, { cash: manual.old, entry: cash })
    await reconnect(manual, { iban: null })
    await bankRow(manual, '2026-03-02', 5000)
    expect(await twinRows(manual)).toEqual([])
    expect(await status(manual)).toMatchObject({ bank_transaction_total: 5000, unmatched_gl_line_count: 1 })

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

  it("never reads another company's rows, and tells nobody outside the company", async () => {
    // Another company keeps the very same bank account (the same IBAN) with
    // booked rows: none of them is this company's.
    const theirs = await books()
    const theirFee = await onBank(theirs, '2026-03-18', -500)
    await bankRow(theirs, '2026-03-18', -500, { cash: theirs.old, entry: theirFee })
    await reconnect(theirs)
    await bankRow(theirs, '2026-03-02', 9000)

    const mine = await books({ iban: null })
    await reconnect(mine)
    const sale = await onBank(mine, '2026-03-02', 5000)
    await bankRow(mine, '2026-03-02', 5000, { entry: sale })
    expect(await twinRows(mine)).toEqual([])
    expect(await status(mine)).toMatchObject({
      bank_transaction_total: 5000,
      bank_transaction_count: 1,
      difference: 0,
      is_reconciled: true,
    })

    // The other company's own answer holds its row; a member of this company
    // asking for that company gets nothing.
    expect(await twinRows(theirs)).toHaveLength(1)
    expect(await twinRows(theirs, 'SEK', mine.client)).toEqual([])
    const asked = await mine.client.rpc('get_bank_reconciliation_facts', {
      p_company_id: theirs.companyId,
      p_account_number: '1930',
      p_currency: 'SEK',
      p_cash_account_id: theirs.cash,
      p_include_unassigned: true,
      p_date_from: null,
      p_date_to: null,
    })
    expect(asked.error).toBeNull()
    expect((asked.data as { bank: { count: number; total: number } }).bank).toMatchObject({ count: 0, total: 0 })
  })
})

// ---------------------------------------------------------------------------
// The previous bodies, for the before and after on one fixture
// ---------------------------------------------------------------------------

const MIGRATIONS = join(__dirname, '../../supabase/migrations')
const PREVIOUS = {
  get_bank_reconciliation_facts: readFileSync(join(MIGRATIONS, '20261129104317_foreign_account_line_read_through_bank_row.sql'), 'utf8'),
  get_bank_reconciliation_items: readFileSync(join(MIGRATIONS, '20261129103517_bank_candidates_second_leg_per_account.sql'), 'utf8'),
  get_bank_balance_facts: readFileSync(join(MIGRATIONS, '20261112214302_bank_row_functions_read_once.sql'), 'utf8'),
}

/** The body `name` had before this migration, as a pg_temp function for this session. */
function previousFunction(name: keyof typeof PREVIOUS): string {
  const source = PREVIOUS[name]
  const header = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${name}\\(`)
  const match = header.exec(source)
  if (!match) throw new Error(`${name} not found in its previous migration`)
  const quote = /\bAS (\$\w*\$)/.exec(source.slice(match.index))
  if (!quote) throw new Error(`${name} has no dollar-quoted body`)
  const end = source.indexOf(`${quote[1]};`, match.index + quote.index + quote[0].length) + quote[1].length + 1
  return source.slice(match.index, end).replace(header, `CREATE FUNCTION pg_temp.previous_${name}(`)
}

/**
 * The three reads now and before this migration for one cash account, over
 * each window, with the ledger summaries built and not: the same answers, but
 * for gl.balance_sheet, which 20261230071245 adds to the first.
 * Returns how many pairs of answers it compared.
 */
async function expectReadsUnchanged(b: Books, account: { id: string | null; ledger: string; primary: boolean }) {
  const windows: Array<[string | null, string | null]> = [
    [null, null],
    ['2026-01-01', '2026-12-31'],
    ['2026-04-01', '2026-04-30'],
    ['2025-01-01', '2025-12-31'],
  ]
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    for (const name of Object.keys(PREVIOUS) as Array<keyof typeof PREVIOUS>) {
      await client.query(previousFunction(name))
    }
    let compared = 0
    for (const indexed of [true, false]) {
      if (!indexed) {
        await client.query('DELETE FROM public.ledger_account_days_companies WHERE company_id = $1', [b.companyId])
      }
      for (const [from, to] of windows) {
        const label = `${indexed ? 'indexed' : 'journal'} ${account.ledger} ${from}..${to}`
        const reads: Array<[string, (fn: string) => string, unknown[]]> = [
          [
            'get_bank_reconciliation_facts',
            (fn) => `SELECT ${fn}($1, $2, 'SEK', $3::uuid, $4, $5::date, $6::date) AS answer`,
            [b.companyId, account.ledger, account.id, account.primary, from, to],
          ],
          [
            'get_bank_reconciliation_items',
            (fn) => `SELECT ${fn}($1, $2, 'SEK', $3::uuid, $4, $5::date, $6::date, true, true, 0, 200, false) AS answer`,
            [b.companyId, account.ledger, account.id, account.primary, from, to],
          ],
        ]
        if (account.id) {
          reads.push([
            'get_bank_balance_facts',
            (fn) => `SELECT ${fn}($1, $2::uuid, $3, 'SEK', coalesce($4::date, '2026-12-31'::date)) AS answer`,
            [b.companyId, account.id, account.primary, to],
          ])
        }
        for (const [name, sql, args] of reads) {
          const now = await client.query(sql(`public.${name}`), args)
          const before = await client.query(sql(`pg_temp.previous_${name}`), args)
          const answer = now.rows[0].answer
          if (name === 'get_bank_reconciliation_facts') {
            expect(typeof answer.gl.balance_sheet, `${name} ${label}: the balance sheet's figure`).toBe('number')
            delete answer.gl.balance_sheet
          }
          expect(answer, `${name} ${label}`).toEqual(before.rows[0].answer)
          compared += 1
        }
      }
    }
    return compared
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

describe('the reads of an account that takes no twin rows', () => {
  it('answer for a company without a twin exactly what they answered before', async () => {
    const b = await books()
    b.cash = b.old
    await getPool().query('UPDATE public.cash_accounts SET is_primary = true WHERE id = $1', [b.cash])
    // Another bank account of the company: another IBAN, its own ledger.
    const savings = await insertCashAccount({
      companyId: b.companyId,
      ledgerAccount: '1931',
      iban: 'NO9386011117947',
      source: 'open_payments',
    })
    // Booked by the pointer and by a link, open, ignored, unassigned, in two
    // years, with a verifikat no row books and a transfer between the accounts.
    const sale = await onBank(b, '2026-03-02', 10000)
    await bankRow(b, '2026-03-02', 10000, { entry: sale })
    const rent = await onBank(b, '2026-04-02', -1200)
    const rentRow = await bankRow(b, '2026-04-02', -1200)
    await junction(b, rentRow, rent, -1200)
    await bankRow(b, '2026-04-05', -300)
    await bankRow(b, '2026-04-06', -75, { ignored: true })
    const old = await onBank(b, '2025-11-11', 2500)
    await bankRow(b, '2025-11-11', 2500, { entry: old, cash: null })
    await onBank(b, '2026-04-15', -60)
    const moved = await onBank(b, '2026-04-20', 0, [
      { account: '1930', credit: 2000 },
      { account: '1931', debit: 2000 },
    ])
    await bankRow(b, '2026-04-20', -2000, { entry: moved })
    await bankRow(b, '2026-04-20', 2000, { entry: moved, cash: savings })
    await bankRow(b, '2026-04-25', 15, { cash: savings })
    await getPool().query(`UPDATE public.cash_accounts SET balance = 9000, balance_updated_at = now() WHERE id = $1`, [b.cash])

    expect(await twinRows(b)).toEqual([])
    // Three reads over four windows on both read paths, for each account; the
    // unscoped call has no cash account, so no balance facts.
    expect(await expectReadsUnchanged(b, { id: b.cash, ledger: '1930', primary: true })).toBe(24)
    expect(await expectReadsUnchanged(b, { id: savings, ledger: '1931', primary: false })).toBe(24)
    expect(await expectReadsUnchanged(b, { id: null, ledger: '1930', primary: true })).toBe(16)
  })

  it("answer for the twin's own reconciliation exactly what they answered before", async () => {
    const b = await books()
    const fee = await onBank(b, '2026-03-18', -500)
    await bankRow(b, '2026-03-18', -500, { cash: b.old, entry: fee })
    await bankRow(b, '2026-04-05', -300, { cash: b.old })
    await reconnect(b)
    const sale = await onBank(b, '2026-03-02', 10000)
    await bankRow(b, '2026-03-02', 10000, { entry: sale })
    const onTwin = await onBank(b, '2026-04-08', 0, [
      { account: '1931', credit: 250 },
      { account: '6110', debit: 250 },
    ])
    await bankRow(b, '2026-04-08', -250, { cash: b.old, entry: onTwin })

    // The account takes the twin's row; the twin takes none of the account's.
    expect(await twinRows(b)).toHaveLength(1)
    expect(await expectReadsUnchanged(b, { id: b.old, ledger: '1931', primary: false })).toBe(24)
  })
})
