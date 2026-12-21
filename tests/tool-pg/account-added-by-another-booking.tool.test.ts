/**
 * Two bookings of one company at once that both need a standard account its
 * chart lacks: 3740 on the first öresavrundning, 2099 and 8999 at the first
 * bokslut. The engine reads the chart, finds the account missing and has it
 * added (backfillStandardBASAccounts), and the check many doors make before
 * they book (findUnresolvableAccounts) reads it twice as well. When the other
 * booking had added the account between the two reads, both took it for one
 * the company has deactivated, and the booking was refused with
 * AccountsNotInChartError on an account that stood active in the chart.
 *
 * Over a real PostgREST and Postgres.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { AccountsNotInChartError } from '@/lib/bookkeeping/errors'
import { whenInitialized } from '@/lib/initialized'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Company = Awaited<ReturnType<typeof seedCompany>>

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

async function company(): Promise<Company> {
  const seeded = await seedCompany()
  await getPool().query(`INSERT INTO public.company_settings (user_id, company_id, vat_registered) VALUES ($1, $2, false)`, [
    seeded.userId,
    seeded.companyId,
  ])
  return seeded
}

const input = (c: Company, description: string) => ({
  fiscal_period_id: c.fiscalPeriodId,
  entry_date: '2026-03-14',
  description,
  source_type: 'manual' as const,
  lines: [
    { account_number: '6580', debit_amount: 1250, credit_amount: 0 },
    { account_number: '2893', debit_amount: 0, credit_amount: 1250 },
  ],
})

const book = (client: ReturnType<typeof createToolPgClient>, c: Company, description: string) =>
  createJournalEntry(client, c.companyId, c.userId, input(c, description))

/**
 * A client during whose second read of the chart another booking is made
 * whole. The first read asks for the active accounts, the second for them
 * whatever their state.
 */
function interruptedBy(other: () => Promise<unknown>) {
  let ran = false
  return createToolPgClient({
    beforeRequest: async (method, url) => {
      const { pathname, searchParams } = new URL(url)
      if (ran || method !== 'GET' || pathname !== '/chart_of_accounts' || searchParams.has('is_active')) return
      ran = true
      await other()
    },
  })
}

async function chart(c: Company) {
  const { rows } = await getPool().query<{ account_number: string; is_active: boolean }>(
    `SELECT account_number, is_active FROM public.chart_of_accounts WHERE company_id = $1 ORDER BY account_number`,
    [c.companyId],
  )
  return rows
}

const bothActive = [
  { account_number: '2893', is_active: true },
  { account_number: '6580', is_active: true },
]

describe('a standard account another booking adds first', () => {
  it('both bookings are posted when one adds the accounts between the reads of the other', async () => {
    const c = await company()
    let other: Awaited<ReturnType<typeof book>> | undefined
    const client = interruptedBy(async () => {
      other = await book(createToolPgClient(), c, 'Juristarvode mars')
    })

    const entry = await book(client, c, 'Juristarvode april')

    expect(other).toMatchObject({ status: 'posted', voucher_number: 1 })
    expect(entry).toMatchObject({ status: 'posted', voucher_number: 2 })
    expect(await chart(c)).toEqual(bothActive)
  })

  it('the check before a booking lets the accounts through too, and names none of them to add', async () => {
    const c = await company()
    const addable: string[] = []
    const client = interruptedBy(() => book(createToolPgClient(), c, 'Juristarvode mars'))

    const unresolvable = await findUnresolvableAccounts(client, c.companyId, ['6580', '2893'], addable)

    expect({ unresolvable, addable }).toEqual({ unresolvable: [], addable: [] })
    expect(await chart(c)).toEqual(bothActive)
  })

  it('two bookings that add the same accounts in opposite order do not lock each other out', async () => {
    const c = await company()
    // The other booking's insert, stopped half way: 2893 is added, 6580 comes
    // next. The booking here names 6580 first and 2893 second.
    const other = await getPool().connect()
    const add = (number: string, accountClass: number, type: string, balance: string) =>
      other.query(
        `INSERT INTO public.chart_of_accounts
           (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
         VALUES ($1, $2, $3, $3, $4, $5, $6)
         ON CONFLICT (company_id, account_number) DO NOTHING`,
        [c.userId, c.companyId, number, accountClass, type, balance],
      )
    try {
      await other.query('BEGIN')
      await add('2893', 2, 'liability', 'credit')
      const pid = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid

      const booked = book(createToolPgClient(), c, 'Juristarvode april').then(
        (entry) => entry.status,
        (error: unknown) => error,
      )
      let waiting = false
      for (let poll = 0; poll < 500 && !waiting; poll++) {
        const { rowCount } = await getPool().query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])
        waiting = (rowCount ?? 0) > 0
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)

      await add('6580', 6, 'expense', 'debit')
      await other.query('COMMIT')
      expect(await booked).toBe('posted')
    } finally {
      await other.query('ROLLBACK').catch(() => {})
      other.release()
    }
    expect(await chart(c)).toEqual(bothActive)
  })

  it('an account the company has deactivated is still refused, and stays deactivated', async () => {
    const c = await company()
    await book(createToolPgClient(), c, 'Juristarvode mars')
    await getPool().query(
      `UPDATE public.chart_of_accounts SET is_active = false WHERE company_id = $1 AND account_number = '6580'`,
      [c.companyId],
    )

    await expect(book(createToolPgClient(), c, 'Juristarvode april')).rejects.toBeInstanceOf(AccountsNotInChartError)
    expect(await findUnresolvableAccounts(createToolPgClient(), c.companyId, ['6580', '2893'])).toEqual(['6580'])
    expect(await chart(c)).toEqual([
      { account_number: '2893', is_active: true },
      { account_number: '6580', is_active: false },
    ])
  })
})
