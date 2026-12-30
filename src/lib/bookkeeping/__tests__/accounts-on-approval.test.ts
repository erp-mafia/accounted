/**
 * A standard BAS account the chart lacks is added by the approval of the
 * proposal that books on it: what staging names and what the approval adds.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { findUnresolvableAccounts } from '../account-validation'
import { accountsOutsideChart, addStagedAccounts, stagedAccountsToAdd, withAccountsAddedOnApproval } from '../accounts-on-approval'

const COMPANY = 'company-1'
const USER = 'user-1'

/** A preview that names `accounts` and books each of them. */
const naming = (...accounts: string[]) => ({ will_activate_accounts: accounts, lines: accounts.map((account_number) => ({ account_number })) })

beforeEach(() => {
  eventBus.clear()
})

describe('what a proposal may name', () => {
  it('sorts the accounts against the chart: BAS ones to add, unknown numbers, deactivated rows', () => {
    const chart = new Map([['1930', true], ['6570', false]])
    expect(accountsOutsideChart(['6990', '1930', '4020', '6570', '6990'], chart)).toEqual({
      addable: ['6990'],
      unknown: ['4020'],
      inactive: ['6570'],
    })
  })

  // 3901 Medlemsavgifter exists only in the charts of the legal forms that
  // seed it, so it is no BAS account an approval may add.
  it("never adds an account only some legal forms' charts have", () => {
    expect(accountsOutsideChart(['3901'], new Map())).toEqual({ addable: [], unknown: ['3901'], inactive: [] })
  })

  it('comes from the read that checks the accounts: one when the chart has every account', async () => {
    const complete = createTableMockSupabase({ chart_of_accounts: { data: [{ account_number: '6570' }, { account_number: '1930' }] } })
    const none: string[] = []
    expect(await findUnresolvableAccounts(complete.supabase as never, COMPANY, ['6570', '1930'], none)).toEqual([])
    expect(none).toEqual([])
    expect(complete.findCalls('chart_of_accounts', 'select')).toHaveLength(1)

    // 6990 is absent, 6570 deactivated, 4020 no BAS number.
    const lacking = createTableMockSupabase({ chart_of_accounts: [{ data: [{ account_number: '1930' }] }, { data: [{ account_number: '6570' }] }] })
    const addable: string[] = []
    expect(await findUnresolvableAccounts(lacking.supabase as never, COMPANY, ['6990', '6570', '4020', '1930'], addable)).toEqual(['6570', '4020'])
    expect(addable).toEqual(['6990'])
  })

  it('names them on the preview, with the BAS name on their lines', () => {
    const lines = [{ account_number: '6990', debit_amount: 100 }, { account_number: '1930', debit_amount: 0 }]
    expect(withAccountsAddedOnApproval(lines, ['6990'])).toEqual({
      lines: [{ account_number: '6990', debit_amount: 100, account_name: 'Övriga externa kostnader' }, lines[1]],
      will_activate_accounts: ['6990'],
    })
    expect(withAccountsAddedOnApproval(lines, [])).toEqual({ lines })
    expect(withAccountsAddedOnApproval(lines, ['5420'])).toEqual({ lines })
  })

  it.each([[null], [undefined], [{}], [{ will_activate_accounts: 'x', lines: [] }], [{ will_activate_accounts: ['6990'] }]])(
    'reads nothing to add off %j',
    (preview) => {
      expect(stagedAccountsToAdd(preview)).toEqual([])
    },
  )

  it("adds only accounts the proposal's own lines book", () => {
    expect(stagedAccountsToAdd({ will_activate_accounts: ['6990', '8999', 6990], lines: [{ account_number: '6990' }, null] })).toEqual(['6990'])
  })
})

describe('a preview that states its verifikat', () => {
  it('reads the lines of the payment and of the registration booked before it', () => {
    expect(
      stagedAccountsToAdd({
        will_activate_accounts: ['2893', '6990', '5420'],
        journal_entry: { lines: [{ account_number: '2893' }] },
        registration_entry: { lines: [{ account_number: '6990' }] },
      }),
    ).toEqual(['2893', '6990'])
  })
})

describe('addStagedAccounts', () => {
  it('adds the named accounts from BAS and answers which it added', async () => {
    const mock = createTableMockSupabase({ chart_of_accounts: [{ data: [] }, { data: [{ account_number: '6990' }] }] })
    expect(await addStagedAccounts(mock.supabase as never, COMPANY, USER, naming('6990'))).toEqual(['6990'])
    expect(mock.findCall('chart_of_accounts', 'upsert')).toEqual([
      [expect.objectContaining({ account_number: '6990', account_name: 'Övriga externa kostnader', company_id: COMPANY, is_active: true })],
      { onConflict: 'company_id,account_number', ignoreDuplicates: true },
    ])
  })

  it('never adds a number outside BAS a stored proposal names', async () => {
    const mock = createTableMockSupabase({ chart_of_accounts: { data: [] } })
    expect(await addStagedAccounts(mock.supabase as never, COMPANY, USER, naming('4020'))).toEqual([])
    expect(mock.findCalls('chart_of_accounts', 'upsert')).toHaveLength(0)
  })

  it('leaves an account that came into the chart since staging as it is, a deactivated one too', async () => {
    const mock = createTableMockSupabase({ chart_of_accounts: { data: [{ account_number: '6990' }] } })
    expect(await addStagedAccounts(mock.supabase as never, COMPANY, USER, naming('6990'))).toEqual([])
    expect(mock.findCalls('chart_of_accounts', 'upsert')).toHaveLength(0)
    expect(mock.findCalls('chart_of_accounts', 'update')).toHaveLength(0)
  })

  // Two approvals at once that share 2645: each read a chart without it, and
  // the database keeps one row per company and account.
  it('adds every account of two approvals at once that share one', async () => {
    const chart = new Set<string>()
    const client = () => {
      const mock = createTableMockSupabase()
      let reads = 0
      mock.setTable('chart_of_accounts', (calls) => {
        const upsert = calls.find((c) => c.method === 'upsert')
        if (!upsert) {
          reads += 1
          return { data: [] }
        }
        expect(upsert.args[1]).toEqual({ onConflict: 'company_id,account_number', ignoreDuplicates: true })
        const fresh = (upsert.args[0] as Array<{ account_number: string }>).filter((row) => !chart.has(row.account_number))
        fresh.forEach((row) => chart.add(row.account_number))
        return { data: fresh.map((row) => ({ account_number: row.account_number })) }
      })
      return { supabase: mock.supabase as never, reads: () => reads }
    }
    const [first, second] = [client(), client()]
    const added = await Promise.all([
      addStagedAccounts(first.supabase, COMPANY, USER, naming('2645', '6990')),
      addStagedAccounts(second.supabase, COMPANY, USER, naming('2645', '5420')),
    ])
    expect([...chart].sort()).toEqual(['2645', '5420', '6990'])
    // Each answers only what it added itself, the shared account once.
    expect(added.flat().sort()).toEqual(['2645', '5420', '6990'])
    expect([first.reads(), second.reads()]).toEqual([1, 1])
  })

  it('refuses when the database takes no account from the caller', async () => {
    const mock = createTableMockSupabase({
      chart_of_accounts: [{ data: [] }, { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } }],
    })
    await expect(addStagedAccounts(mock.supabase as never, COMPANY, USER, naming('6990'))).rejects.toMatchObject({
      code: 'ACCOUNTS_NOT_IN_CHART',
      accountNumbers: ['6990'],
    })
  })

  it('asks the database nothing for a proposal that names no account', async () => {
    const mock = createTableMockSupabase()
    expect(await addStagedAccounts(mock.supabase as never, COMPANY, USER, { lines: [] })).toEqual([])
    expect(mock.tables()).toEqual([])
  })
})
