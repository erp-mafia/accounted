/**
 * The bank page and the skattekonto page show the balance the balance sheet
 * shows for the account.
 *
 * Both took the balance from the latest opening balance verifikat that names
 * the account (account_ib_floor). The balance sheet opens a year on the
 * verifikat the year points at, whatever its status, or on what the year
 * before closed with (ÅRL 2 kap. 4 §), so an opening balance that was
 * corrected, cancelled or left the account out gave the pages another figure.
 *
 * The judge is the report itself: the trial balance of the year the day is in.
 * What the pages count as open, and the difference between the bank's
 * movements and the books', stay where they were.
 */
import { describe, expect, it, vi } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { bookedBalancesAt } from '@/lib/reconciliation/bank-balance-check'
import { getReconciliationStatus } from '@/lib/reconciliation/bank-reconciliation'
import { getSkattekontoReconciliationStatus } from '@/lib/reconciliation/skattekonto-reconciliation'
import { roundOre } from '@/lib/money'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import type { SkattekontoLedgerAccount } from '@/lib/skatteverket/skattekonto-account'
import { insertAuthUser, insertCashAccount, insertTransaction } from './fixtures'
import {
  books,
  build,
  cancel,
  ownOpeningBalance,
  post,
  randomBooks,
  sale,
  SCENARIOS,
  storno,
  type Books,
  type Line,
} from './opening-balance-chain-books'
import { createPgRest } from './postgrest-over-pg'
import { getPool, withUserContext } from './setup'

// The companies here have a saldo and no BankID session.
vi.mock('@/lib/skatteverket/connection-state', () => ({ readSkatteverketConnection: async () => 'connected' }))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const rest = createPgRest({ role: 'service_role' })
const client: SupabaseClient = createClient('http://pg-real.invalid', 'pg-real-service', {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: rest.fetch },
  realtime: { transport: UnusedRealtimeTransport as never },
})

async function setSaldo(b: Books, saldo: number, day: string): Promise<void> {
  const value = JSON.stringify({ saldo: { saldoSkatteverket: saldo }, fetchedAt: `${day}T12:00:00.000Z` })
  await getPool().query(`DELETE FROM public.extension_data WHERE company_id = $1 AND extension_id = 'skatteverket'`, [b.companyId])
  await getPool().query(
    `INSERT INTO public.extension_data (user_id, company_id, extension_id, key, value)
     VALUES ($1, $2, 'skatteverket', 'skattekonto_balance_snapshot', $3::jsonb)`,
    [b.userId, b.companyId, value],
  )
}

async function skattekontoRow(b: Books, day: string, amount: number, journalEntryId: string | null): Promise<void> {
  await getPool().query(
    `INSERT INTO public.skattekonto_transactions
       (company_id, dedup_key, transaktionsdatum, transaktionstext, belopp_skatteverket, status, journal_entry_id)
     VALUES ($1, $2, $3::date, 'Inbetalning', $4, 'booked', $5)`,
    [b.companyId, `${day}:${amount}`, day, amount, journalEntryId],
  )
}

const skattekonto = async (b: Books, day: string, account = '1630') => {
  const status = await getSkattekontoReconciliationStatus(client, b.companyId, {
    today: day,
    account: account as SkattekontoLedgerAccount,
  })
  if (!status?.skattekonto) throw new Error('no skattekonto status')
  return { ...status, skattekonto: status.skattekonto }
}

const bank = (b: Books, from: string | undefined, to: string, account = '1930', cash?: string) =>
  getReconciliationStatus(client, b.companyId, from, to, account, 'SEK', cash, true)

const ACCOUNTS = ['1930', '1940', '1510']

/** Every year of the books, on its last day: both pages against the year's own report. */
async function judge(b: Books): Promise<void> {
  for (const year of b.years) {
    const { rows } = await generateTrialBalance(client, b.companyId, year.id, { closingEntry: 'include' })
    const reported = new Map(rows.map((r) => [r.account_number, roundOre(r.closing_debit - r.closing_credit)]))
    for (const account of ACCOUNTS) {
      const on = `${account} on ${year.end}`
      const sheet = reported.get(account) ?? 0

      const ofYear = await bank(b, year.start, year.end, account)
      expect.soft(ofYear.gl_1930_balance, `bank, ${on}`).toBe(sheet)
      expect
        .soft(roundOre((ofYear.gl_1930_opening_balance ?? NaN) + ofYear.gl_1930_period_movement + ofYear.before_history_total), `bank parts, ${on}`)
        .toBe(sheet)
      const ofAll = await bank(b, undefined, year.end, account)
      expect.soft(ofAll.gl_1930_balance, `bank, all history, ${on}`).toBe(sheet)

      await setSaldo(b, 1000, year.end)
      const tax = await skattekonto(b, year.end, account)
      expect.soft(tax.ledger_balance, `skattekonto, ${on}`).toBe(sheet)
      expect.soft(tax.difference, `skattekonto difference, ${on}`).toBe(roundOre(1000 - sheet))
      expect.soft(tax.unexplained_difference, `skattekonto unexplained, ${on}`).toBe(0)
    }
  }
}

describe('both pages show the balance of the year\'s own report', () => {
  it.each(SCENARIOS)('$name', async (scenario) => {
    await judge(await build(scenario))
    expect(rest.unsupported).toEqual([])
  }, 60000)

  it.each(Array.from({ length: 8 }, (_, i) => i + 1))('random books %i', async (seed) => {
    await judge(await randomBooks(seed))
    expect(rest.unsupported).toEqual([])
  }, 60000)

  it('a day inside a year', async () => {
    const b = await books(['2024', '2025'])
    await ownOpeningBalance(b, '2024-01-01', [['1930', 1000], ['2081', -1000]])
    await post(b, '2024-05-01', sale(500))
    await post(b, '2025-02-01', sale(30))
    await post(b, '2025-08-01', sale(7))
    const sheet = (await bookedBalancesAt(client, b.companyId, b.years[1].id, '2025-06-30')).get('1930')
    expect(sheet).toBe(1530)
    // The window starts after the year's first day: still the balance, not what the window moved.
    const status = await bank(b, '2025-02-01', '2025-06-30')
    expect(status.gl_1930_balance).toBe(1530)
    expect(status.gl_1930_opening_balance).toBe(1500)
    expect(status.gl_1930_period_movement).toBe(30)
  })
})

/** 1930 closes 2025 at 1500, and the bank's rows start on 1 March 2026 with a booked deposit of 200. */
async function bankBooks(open2026: (b: Books) => Promise<unknown>): Promise<{ b: Books; cash: string }> {
  const b = await books(['2025', '2026'])
  await ownOpeningBalance(b, '2025-01-01', [['1930', 500], ['2081', -500]])
  await post(b, '2025-05-01', sale(1000))
  await open2026(b)
  const deposit = await post(b, '2026-03-01', sale(200))
  const cash = await insertCashAccount({ companyId: b.companyId, ledgerAccount: '1930', isPrimary: true })
  await getPool().query(
    `UPDATE public.cash_accounts SET balance = 1700, balance_updated_at = '2026-12-20T12:00:00Z' WHERE id = $1`,
    [cash],
  )
  await insertTransaction({ companyId: b.companyId, userId: b.userId, date: '2026-03-01', amount: 200, cashAccountId: cash, journalEntryId: deposit })
  return { b, cash }
}

const WRONG: Line[] = [['1930', 1400], ['2081', -500], ['2099', -900]]
const RIGHT: Line[] = [['1930', 1500], ['2081', -500], ['2099', -1000]]

describe('the bank page', () => {
  it('an opening balance that was corrected: last year is not counted twice before the bank\'s first row', async () => {
    const { b, cash } = await bankBooks(async (books) => {
      const own = await ownOpeningBalance(books, '2026-01-01', WRONG)
      await storno(books, own, WRONG, '2026-01-01')
      await post(books, '2026-01-01', RIGHT, { sourceType: 'correction', correctionOfId: own })
    })
    const status = await bank(b, '2026-01-01', '2026-12-31', '1930', cash)
    expect(status).toMatchObject({
      gl_1930_balance: 1700,
      ledger_balance_before_start: 1500,
      saldo_at_start: 1500,
      opening_difference: 0,
      // As before this rule: what is compared and what is open.
      gl_1930_period_movement: 200,
      difference: 0,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      unexplained_difference: 0,
    })
  })

  it('an opening balance that was cancelled while the year points at it', async () => {
    const { b, cash } = await bankBooks(async (books) => {
      await cancel(books, await ownOpeningBalance(books, '2026-01-01', RIGHT))
    })
    const status = await bank(b, '2026-01-01', '2026-12-31', '1930', cash)
    expect(status).toMatchObject({ gl_1930_balance: 1700, gl_1930_opening_balance: 1500, gl_1930_period_movement: 200, difference: 0 })
  })

  it('a year with no opening balance of its own shows what last year closed with', async () => {
    const { b, cash } = await bankBooks(async () => {})
    const status = await bank(b, '2026-01-01', '2026-12-31', '1930', cash)
    expect(status).toMatchObject({ gl_1930_balance: 1700, gl_1930_opening_balance: 1500, gl_1930_period_movement: 200, difference: 0 })
  })
})

describe('the skattekonto page', () => {
  /** 1630 closes 2025 at 500; Skatteverket has 550 after a payment of 50 in February 2026. */
  async function taxBooks(open2026: (b: Books) => Promise<unknown>): Promise<Books> {
    const b = await books(['2025', '2026'])
    await ownOpeningBalance(b, '2025-01-01', [['1630', 100], ['2081', -100]])
    await post(b, '2025-05-01', [['1630', 400], ['1930', -400]])
    await open2026(b)
    const payment = await post(b, '2026-02-10', [['1630', 50], ['1930', -50]])
    await skattekontoRow(b, '2026-02-10', 50, payment)
    await setSaldo(b, 550, '2026-12-20')
    return b
  }

  it('an opening balance that was corrected: the page agrees with Skatteverket and the balance sheet', async () => {
    const b = await taxBooks(async (books) => {
      const wrong: Line[] = [['1630', 450], ['1930', -350], ['2081', -100]]
      const own = await ownOpeningBalance(books, '2026-01-01', wrong)
      await storno(books, own, wrong, '2026-01-01')
      await post(books, '2026-01-01', [['1630', 500], ['1930', -400], ['2081', -100]], { sourceType: 'correction', correctionOfId: own })
    })
    const status = await skattekonto(b, '2026-12-20')
    expect(status).toMatchObject({ ledger_balance: 550, difference: 0, unexplained_difference: 0, is_reconciled: true })
    expect(status.skattekonto).toMatchObject({ ledger_balance_before_start: 500, opening_difference: 0 })
    expect(status.counts).toMatchObject({ matched: 1, unmatched_external: 0, unmatched_ledger: 0 })
  })

  it('an opening balance that leaves the account out: the page shows what the balance sheet shows', async () => {
    const b = await taxBooks((books) => ownOpeningBalance(books, '2026-01-01', [['1930', 100], ['2081', -100]]))
    const status = await skattekonto(b, '2026-12-20')
    expect(status).toMatchObject({ ledger_balance: 50, difference: 500, unexplained_difference: 0 })
    expect(status.skattekonto).toMatchObject({ opening_difference: 500 })
    // The rows and verifikat the page lists do not move.
    expect(status.counts).toMatchObject({ matched: 1, unmatched_external: 0, unmatched_ledger: 0 })
  })
})

describe('account_balance_sheet_balance', () => {
  const read = (companyId: string, through: string | null) => ({
    text: 'SELECT public.account_balance_sheet_balance($1, $2, $3::date)::float8 AS balance',
    values: [companyId, '1930', through],
  })

  it('answers a member and says nothing of the books to anyone else', async () => {
    const b = await books(['2025'])
    await ownOpeningBalance(b, '2025-01-01', [['1930', 500], ['2081', -500]])
    const stranger = await insertAuthUser()
    const as = (userId: string) => withUserContext(userId, async (c) => (await c.query(read(b.companyId, '2025-12-31'))).rows[0].balance)
    expect(await as(b.userId)).toBe(500)
    expect(await as(stranger)).toBe(0)
  })

  it('without a day reads every year, and is 0 before the first one', async () => {
    const b = await books(['2024', '2025'])
    await post(b, '2024-05-01', sale(10))
    await post(b, '2025-05-01', sale(5))
    expect((await getPool().query(read(b.companyId, null))).rows[0].balance).toBe(15)
    expect((await getPool().query(read(b.companyId, '2023-12-31'))).rows[0].balance).toBe(0)
  })
})
