/**
 * What speaks for a salary having left the bank before its payment is signed
 * (../salary-looks-paid.ts). The tables answer from rows through the filters
 * the read sets, so a row the read should never have asked for shows here.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { salariesLookingPaid, salariesThatLeft, type SalaryPayment } from '../salary-looks-paid'

const COMPANY = 'company-1'
const ACCOUNT = 'acct-1'
const PAYDAY = '2026-10-25'

type Row = Record<string, unknown>

/** Rows behind the filters a read sets, as PostgREST answers them. */
function table(rows: Row[]): TableMockResolver {
  return (chain) => ({
    data: rows.filter((row) =>
      chain.every(({ method, args: [key, value] }) => {
        const field = row[key as string]
        if (method === 'eq' || method === 'is') return field === value
        if (method === 'in') return (value as unknown[]).includes(field)
        if (method === 'gte') return String(field) >= String(value)
        if (method === 'lte') return String(field) <= String(value)
        return true
      }),
    ),
  })
}

const run = (id: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, status: 'approved', payment_date: PAYDAY, payment_file_generated_at: null, salary_entry_id: null, ...overrides,
})

/** A salary payment waiting for its BankID, on run-1 unless it says otherwise. */
const salary = (id: string, amount: number, overrides: Row = {}): Row & SalaryPayment =>
  ({
    id, company_id: COMPANY, status: 'approved', amount, salary_run_id: 'run-1', employee_id: `emp-${id}`, cash_account_id: ACCOUNT,
    requested_execution_date: '2026-10-23', matched_transaction_id: null, created_at: '2026-10-20T08:00:00Z', ...overrides,
  }) as Row & SalaryPayment

const debit = (id: string, amount: number, date: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, date, value_date: date, amount: -amount, currency: 'SEK', cash_account_id: ACCOUNT, journal_entry_id: null,
  is_ignored: false, is_business: null, is_booked: false, invoice_id: null, supplier_invoice_id: null, ...overrides,
})

function world({ runs, debits = [], orders = [] }: { runs: Row[]; debits?: Row[]; orders?: Row[] }) {
  const open = debits.filter((row) => !row.is_booked && !row.is_ignored && row.is_business !== false)
  const withRun = orders.map((order) => ({ run: runs.find(({ id }) => id === order.salary_run_id) ?? null, ...order }))
  const db = createTableMockSupabase({ salary_runs: table(runs), transactions: table(debits), open_bank_rows: table(open), payment_orders: table(withRun) })
  return {
    db,
    looksPaid: async (asked: SalaryPayment[]) =>
      Object.fromEntries(await salariesLookingPaid(db.supabase as unknown as SupabaseClient, COMPANY, asked)),
  }
}

describe('salariesLookingPaid: what speaks for a salary having left already', () => {
  it('nothing for a salary that waits as it should, and nothing is read for a payment that is no salary', async () => {
    const waiting = world({ runs: [run('run-1')], orders: [salary('a', 28291)] })
    expect(await waiting.looksPaid([salary('a', 28291)])).toEqual({})

    const supplier = world({ runs: [run('run-1', { status: 'paid' })] })
    expect(await supplier.looksPaid([salary('a', 28291, { salary_run_id: null, employee_id: null })])).toEqual({})
    expect(supplier.db.calls).toEqual([])
  })

  it('a bank row of exactly its amount that left the paying account around payday, by its date', async () => {
    const { looksPaid } = world({
      runs: [run('run-1')],
      debits: [debit('tx-a', 28291.5, '2026-10-23'), debit('tx-near', 28291, '2026-10-23')],
      orders: [salary('a', 28291.5), salary('b', 28000)],
    })
    expect(await looksPaid([salary('a', 28291.5), salary('b', 28000)])).toEqual({
      a: { signs: [{ code: 'bank_row', date: '2026-10-23' }], settled: true },
    })
    // Of several, the one nearest payday.
    const days = ['2026-10-19', '2026-10-24', '2026-10-29'].map((date) => debit(`tx-${date}`, 28291, date))
    const several = world({ runs: [run('run-1')], debits: days, orders: [salary('a', 28291)] })
    expect((await several.looksPaid([salary('a', 28291)])).a.signs).toEqual([{ code: 'bank_row', date: '2026-10-24' }])
  })

  it('the run marked paid or booked, and the day its payment file was made in Sweden', async () => {
    const { looksPaid } = world({
      runs: [
        run('run-1', { status: 'paid' }),
        run('run-2', { status: 'booked' }),
        // 23:30 UTC is the 21st in Stockholm.
        run('run-3', { payment_file_generated_at: '2026-10-20T23:30:00Z' }),
      ],
    })
    expect(await looksPaid([salary('a', 1000), salary('b', 1000, { salary_run_id: 'run-2' }), salary('c', 1000, { salary_run_id: 'run-3' })])).toEqual({
      a: { signs: [{ code: 'run_paid' }], settled: false },
      b: { signs: [{ code: 'run_paid' }], settled: false },
      c: { signs: [{ code: 'payment_file', date: '2026-10-21' }], settled: false },
    })
    // Corrected by a later run, it was booked before that.
    const corrected = world({ runs: [run('run-1', { status: 'corrected' })] })
    expect((await corrected.looksPaid([salary('a', 1000)])).a.signs).toEqual([{ code: 'run_paid' }])
  })

  it('says every reason there is, the bank row first', async () => {
    const { looksPaid } = world({
      runs: [run('run-1', { status: 'booked', payment_file_generated_at: '2026-10-19T12:00:00Z' })],
      debits: [debit('tx-a', 1000, PAYDAY)],
      orders: [salary('a', 1000)],
    })
    expect((await looksPaid([salary('a', 1000)])).a.signs).toEqual([
      { code: 'bank_row', date: PAYDAY },
      { code: 'run_paid' },
      { code: 'payment_file', date: '2026-10-19' },
    ])
  })

  it('not last month\'s salary of the same amount, nor a row on another account, ignored, or booked on an invoice', async () => {
    const { looksPaid } = world({
      runs: [run('run-1')],
      debits: [
        debit('last-month', 28291, '2026-09-25'),
        debit('other-account', 28291, PAYDAY, { cash_account_id: 'acct-2' }),
        debit('ignored', 28291, PAYDAY, { is_ignored: true }),
        debit('supplier', 28291, PAYDAY, { supplier_invoice_id: 'inv-1' }),
        debit('refund', 28291, PAYDAY, { invoice_id: 'inv-2' }),
        debit('euro', 28291, PAYDAY, { currency: 'EUR' }),
        debit('incoming', -28291, PAYDAY),
        debit('other-company', 28291, PAYDAY, { company_id: 'company-2' }),
      ],
      orders: [salary('a', 28291)],
    })
    expect(await looksPaid([salary('a', 28291)])).toEqual({})
  })

  it('not a row further from its payday than a payout may be, when the runs of several months are asked about together', async () => {
    const { looksPaid } = world({
      runs: [run('run-1'), run('run-2', { payment_date: '2026-11-25' })],
      debits: [debit('tx', 28291, '2026-11-03')],
      orders: [salary('a', 28291), salary('b', 28291, { salary_run_id: 'run-2' })],
    })
    expect(await looksPaid([salary('a', 28291), salary('b', 28291, { salary_run_id: 'run-2' })])).toEqual({})
  })

  it('a row around the day the payment asks for, when that is long after payday; the next month\'s pay may be it, so it settles nothing', async () => {
    const late = [salary('a', 28291, { requested_execution_date: '2026-11-19' })]
    const { looksPaid } = world({ runs: [run('run-1')], debits: [debit('tx', 28291, '2026-11-25')], orders: late })
    expect(await looksPaid(late)).toEqual({ a: { signs: [{ code: 'bank_row', date: '2026-11-25' }], settled: false } })
  })

  it('a row whose account nobody knows', async () => {
    const { looksPaid } = world({ runs: [run('run-1')], debits: [debit('tx', 28291, PAYDAY, { cash_account_id: null })], orders: [salary('a', 28291)] })
    expect((await looksPaid([salary('a', 28291)])).a.signs).toEqual([{ code: 'bank_row', date: PAYDAY }])
  })

  it('not the debit of a colleague with the same net pay whom the bank has paid, matched to it or not yet', async () => {
    const nothingFor = async (paid: Row, row: Row = {}) => {
      const orders = [salary('a', 28291), salary('b', 28291, paid)]
      expect(await world({ runs: [run('run-1')], debits: [debit('tx-b', 28291, '2026-10-23', row)], orders }).looksPaid([salary('a', 28291)])).toEqual({})
    }
    for (const paid of [{ status: 'executed', matched_transaction_id: 'tx-b' }, { status: 'executed' }, { status: 'accepted' }]) await nothingFor(paid)
    // Booked by the bank days later, with the value of the day asked for.
    await nothingFor({ status: 'executed' }, { date: '2026-10-28', value_date: '2026-10-23' })
    // Two such colleagues, each with a debit of their own.
    const three = [salary('a', 28291), salary('b', 28291, { status: 'executed' }), salary('c', 28291, { status: 'executed' })]
    const debits = ['tx-b', 'tx-c'].map((id) => debit(id, 28291, '2026-10-23'))
    expect(await world({ runs: [run('run-1')], debits, orders: three }).looksPaid([salary('a', 28291)])).toEqual({})
    // Of two rows theirs is the one of the day asked for, whichever is read first: the earlier one is from before this payment was made.
    for (const [first, second] of [['tx-1', 'tx-2'], ['tx-2', 'tx-1']]) {
      const madeSince = [salary('a', 28291, { created_at: '2026-10-22T08:00:00Z' }), salary('b', 28291, { status: 'executed', requested_execution_date: '2026-10-22' })]
      const rows = [debit(first, 28291, '2026-10-21'), debit(second, 28291, '2026-10-22')].sort((x, y) => String(x.id).localeCompare(String(y.id)))
      expect(await world({ runs: [run('run-1')], debits: rows, orders: madeSince }).looksPaid([madeSince[0]])).toEqual({ a: { signs: [{ code: 'bank_row', date: '2026-10-21' }], settled: false } })
    }
    // A row days after the one the bank was to pay them is not theirs for certain.
    const late = world({ runs: [run('run-1')], debits: [debit('tx', 28291, '2026-10-28')], orders: three.slice(0, 2) })
    expect(await late.looksPaid([salary('a', 28291)])).toEqual({ a: { signs: [{ code: 'bank_row', date: '2026-10-28' }], settled: false } })
  })

  it('a row no payment of another amount, in another currency, or from another account, can have taken', async () => {
    const orders = [
      salary('a', 28291), salary('b', 28000), salary('c', 28000, { status: 'executed' }), salary('d', 28291, { status: 'executed', cash_account_id: 'acct-2' }),
      // A supplier paid in euro, the same figure on the same day.
      salary('e', 28291, { status: 'executed', currency: 'EUR', salary_run_id: null, employee_id: null }),
    ]
    const { looksPaid } = world({ runs: [run('run-1')], debits: [debit('tx', 28291, '2026-10-23')], orders })
    expect(await looksPaid(orders.slice(0, 2))).toEqual({ a: { signs: [{ code: 'bank_row', date: '2026-10-23' }], settled: false } })
  })

  it('a row up to a week from payday, no further', async () => {
    const on = async (date: string) => Object.keys(await world({ runs: [run('run-1')], debits: [debit('tx', 28291, date)], orders: [salary('a', 28291)] }).looksPaid([salary('a', 28291)]))
    expect(await on('2026-11-01')).toEqual(['a'])
    expect(await on('2026-11-02')).toEqual([])
  })

  it('from the company\'s own rows alone, also for a signing link, which reads past the row policies', async () => {
    const { db, looksPaid } = world({ runs: [run('run-1')], debits: [debit('tx', 28291, PAYDAY)], orders: [salary('a', 28291)] })
    await looksPaid([salary('a', 28291)])
    // Every read of theirs: the bank's rows are read twice, what left and what came back.
    for (const [name, reads] of [['salary_runs', 1], ['transactions', 2], ['open_bank_rows', 1], ['payment_orders', 1]] as const) {
      expect(db.findCalls(name, 'eq')).toEqual(Array.from({ length: reads }, () => ['company_id', COMPANY]))
    }
    // The vouchers a row is linked to come with the row.
    expect(db.findCall('transactions', 'select')?.[0]).toContain('transaction_voucher_links(journal_entry_id, role)')
  })

  it('to the second signatory too, when the run was marked paid since the first one signed', async () => {
    const { looksPaid } = world({ runs: [run('run-1', { status: 'paid' })] })
    expect((await looksPaid([salary('a', 1000, { status: 'awaiting_second_signer' })])).a.signs).toEqual([{ code: 'run_paid' }])
  })

  it('throws when the run cannot be read, for its caller to leave the reasons out; unread bank rows leave the run\'s own', async () => {
    const boom = { data: null, error: { message: 'boom' } }
    const paid = table([run('run-1', { status: 'paid' })])
    const said = async (tables: Parameters<typeof createTableMockSupabase>[0]) =>
      Object.fromEntries(await salariesLookingPaid(createTableMockSupabase(tables).supabase as unknown as SupabaseClient, COMPANY, [salary('a', 1000)]))
    await expect(said({ salary_runs: boom })).rejects.toMatchObject({ message: 'boom' })
    const withRow = { salary_runs: paid, transactions: table([debit('tx', 1000, PAYDAY)]) }
    for (const tables of [{ salary_runs: paid, transactions: boom }, { ...withRow, payment_orders: boom }, { ...withRow, open_bank_rows: boom }]) {
      expect(await said(tables)).toEqual({ a: { signs: [{ code: 'run_paid' }], settled: false } })
    }
  })

  it('asks about the rows near the days the salaries are due alone, in lists a gateway takes, however old a payment is', async () => {
    // One salary left unsigned in January beside October's, in a company that pays many the same amount every month.
    const asked = [salary('a', 28291), salary('old', 28291, { salary_run_id: 'january', requested_execution_date: '2026-01-23' })]
    const paid = (month: string, count: number) => Array.from({ length: count }, (_, i) => debit(`${month}-${i}`, 28291, `2026-${month}-23`))
    const { db, looksPaid } = world({
      runs: [run('run-1'), run('january', { payment_date: '2026-01-25' })],
      debits: [...paid('01', 60), ...paid('06', 60), ...paid('10', 60)],
      orders: asked,
    })
    expect(Object.keys(await looksPaid(asked))).toEqual(['a', 'old'])
    const slices = db.findCalls('open_bank_rows', 'in').map(([, ids]) => ids as string[])
    expect(slices.map((ids) => ids.length)).toEqual([100, 20])
    expect(slices.flat().some((id) => id.startsWith('06'))).toBe(false)
    // What left, a week around the days they are due; what came back, since the first of those rows.
    expect(db.findCalls('transactions', 'gte')).toEqual([['date', '2026-01-16'], ['date', '2026-01-23']])
    expect(db.findCalls('transactions', 'lte')[0]).toEqual(['date', '2026-11-01'])
  })

  it('asks by the amounts in such lists too, for as many salaries as a company has unsigned', async () => {
    const asked = Array.from({ length: 120 }, (_, i) => salary(`${i}`, 20000 + i))
    const { db, looksPaid } = world({ runs: [run('run-1')], debits: [debit('first', 20000, PAYDAY), debit('last', 20119, PAYDAY)], orders: asked })
    expect(Object.keys(await looksPaid(asked))).toEqual(['0', '119'])
    const amountsAsked = (name: string) => db.findCalls(name, 'in').map(([, amounts]) => (amounts as number[]).length)
    expect(amountsAsked('transactions')).toEqual([100, 20, 100, 20])
    expect(amountsAsked('payment_orders')).toEqual([100, 20])
  })
})

describe('settled: nobody is asked to sign it any more', () => {
  const settled = async (tables: Parameters<typeof world>[0], asked: SalaryPayment[]) =>
    Object.fromEntries(Object.entries(await world(tables).looksPaid(asked)).map(([id, paid]) => [id, paid.settled]))

  it('not by its run being booked, which marks it paid by itself, nor by a payment file: only the bank shows that the pay has left', async () => {
    const runs = [run('run-1', { status: 'booked', payment_file_generated_at: '2026-10-19T12:00:00Z' })]
    expect(await settled({ runs }, [salary('a', 1000)])).toEqual({ a: false })
    expect(await settled({ runs, debits: [debit('tx', 1000, PAYDAY)], orders: [salary('a', 1000)] }, [salary('a', 1000)])).toEqual({ a: true })
  })

  it('one row settles neither of two colleagues with the same net pay, two rows settle both', async () => {
    const both = [salary('a', 28291), salary('b', 28291)]
    expect(await settled({ runs: [run('run-1')], debits: [debit('tx-1', 28291, '2026-10-23')], orders: both }, both)).toEqual({ a: false, b: false })
    expect(
      await settled({ runs: [run('run-1')], debits: [debit('tx-1', 28291, '2026-10-23'), debit('tx-2', 28291, '2026-10-23')], orders: both }, both),
    ).toEqual({ a: true, b: true })
    // A colleague's payment made again is still one pay.
    const again = [...both, salary('b0', 28291, { employee_id: 'emp-b', status: 'cancelled' })]
    expect(
      await settled({ runs: [run('run-1')], debits: [debit('tx-1', 28291, '2026-10-23'), debit('tx-2', 28291, '2026-10-23')], orders: again }, both),
    ).toEqual({ a: true, b: true })
  })

  it('a colleague paid another way after their payment was cancelled may be the one the row paid', async () => {
    const orders = [salary('a', 28291), salary('b', 28291, { status: 'cancelled' })]
    expect(await settled({ runs: [run('run-1')], debits: [debit('tx', 28291, '2026-10-23')], orders }, [salary('a', 28291)])).toEqual({ a: false })
    // Paid by the bank, the colleague needs no other row.
    const paid = [salary('a', 28291), salary('b', 28291, { status: 'executed', matched_transaction_id: 'tx-b' })]
    const debits = [debit('tx', 28291, '2026-10-23'), debit('tx-b', 28291, '2026-10-23')]
    expect(await settled({ runs: [run('run-1')], debits, orders: paid }, [salary('a', 28291)])).toEqual({ a: true })
  })

  it('so may an employee on another run whose payment is due the same days, or a colleague whose payment was moved to a later one', async () => {
    const settledBoth = async (other: Row) => {
      const both = [salary('a', 28291), salary('b', 28291, other)]
      const runs = [run('run-1'), run('run-2', { payment_date: '2026-10-28' }), run('run-0', { payment_date: '2026-09-25' })]
      return settled({ runs, debits: [debit('tx', 28291, '2026-10-24')], orders: both }, both)
    }
    expect(await settledBoth({ salary_run_id: 'run-2', requested_execution_date: '2026-10-27' })).toEqual({ a: false, b: false })
    expect(await settledBoth({ requested_execution_date: '2026-11-10' })).toEqual({ a: false, b: false })
    expect(await settledBoth({ salary_run_id: 'run-2', requested_execution_date: '2026-11-10' })).toEqual({ a: false, b: false })
    expect(await settledBoth({ salary_run_id: 'run-0', requested_execution_date: '2026-10-24' })).toEqual({ a: false, b: false })
    // One employee on two runs is owed two pays.
    expect(await settledBoth({ employee_id: 'emp-a', salary_run_id: 'run-2', requested_execution_date: '2026-10-27' })).toEqual({ a: false, b: false })
    // Last month's payment has nothing to do with this payday's row, and a supplier's is no salary.
    const lastMonth = salary('b', 28291, { salary_run_id: 'run-0', requested_execution_date: '2026-09-23' })
    const supplier = salary('c', 28291, { salary_run_id: null, employee_id: null })
    const runs = [run('run-1'), run('run-0', { payment_date: '2026-09-25' })]
    expect(await settled({ runs, debits: [debit('tx', 28291, '2026-10-23')], orders: [salary('a', 28291), lastMonth, supplier] }, [salary('a', 28291)])).toEqual({ a: true })
  })

  it('a colleague the bank has paid needs a row until their debit is known, on an account or on none', async () => {
    const orders = [salary('a', 28291), salary('b', 28291, { status: 'executed' })]
    const rows = (...debits: Row[]) => settled({ runs: [run('run-1', { status: 'paid' })], debits, orders }, [salary('a', 28291)])
    // Their own debit, without its account, or days after the day asked for.
    expect(await rows(debit('tx-b', 28291, '2026-10-23', { cash_account_id: null }))).toEqual({ a: false })
    expect(await rows(debit('tx-b', 28291, '2026-10-28'))).toEqual({ a: false })
    expect(await rows(debit('tx-b', 28291, '2026-10-23', { cash_account_id: null }), debit('tx-a', 28291, '2026-10-24'))).toEqual({ a: true })
  })

  it('a row booked by the run itself settles it; one booked as something else is said, and settles nothing', async () => {
    const booked = (row: Row, salary_entry_id: string | null = 'je-run') =>
      settled({ runs: [run('run-1', { status: 'booked', salary_entry_id })], debits: [debit('tx', 1000, PAYDAY, { is_booked: true, ...row })], orders: [salary('a', 1000)] }, [salary('a', 1000)])
    expect(await booked({ journal_entry_id: 'je-run' })).toEqual({ a: true })
    expect(await booked({ journal_entry_id: 'je-rent' })).toEqual({ a: false })
    // A voucher of several bank rows holds them in the link table, and the row itself names none.
    const linked = (journal_entry_id: string) => booked({ journal_entry_id: null, transaction_voucher_links: [{ journal_entry_id, role: 'bank_line' }] })
    expect(await linked('je-run')).toEqual({ a: true })
    expect(await linked('je-rent')).toEqual({ a: false })
    // Booked through a link the pointer does not show, on a run without a verifikat too, or set aside as private.
    expect(await booked({ journal_entry_id: null })).toEqual({ a: false })
    expect(await booked({ journal_entry_id: null }, null)).toEqual({ a: false })
    expect(await booked({ is_booked: false, is_business: false })).toEqual({ a: false })
  })

  it('not a transfer the bank sent back, for the payment that waited or the one made after it', async () => {
    const back = debit('back', -28291, '2026-10-27')
    const waited = [salary('a', 28291)]
    const sent = debit('tx', 28291, '2026-10-23')
    // Said all the same: money in of the same amount may be something else, and the person looks in the bank.
    expect(await world({ runs: [run('run-1')], debits: [sent, back], orders: waited }).looksPaid(waited)).toEqual({
      a: { signs: [{ code: 'bank_row', date: '2026-10-23' }], settled: false },
    })
    // The same day, or weeks later.
    for (const date of ['2026-10-23', '2026-11-20']) {
      expect(await settled({ runs: [run('run-1')], debits: [sent, debit('back', -28291, date)], orders: waited }, waited)).toEqual({ a: false })
    }
    // Sent once more since: the pay has left.
    expect(await settled({ runs: [run('run-1')], debits: [sent, back, debit('again', 28291, '2026-10-28')], orders: waited }, waited)).toEqual({ a: true })
    // Money of the same amount that came in before is no return, though a colleague's pay had left by then, nor is another salary's that came back.
    const two = [salary('a', 28291), salary('b', 28000)]
    expect(await settled({ runs: [run('run-1')], debits: [debit('tx-b', 28000, '2026-10-20'), debit('earlier', -28291, '2026-10-21'), sent], orders: two }, two)).toEqual({ a: true, b: true })
    expect(await settled({ runs: [run('run-1')], debits: [sent, debit('tx-b', 28000, '2026-10-23'), debit('back-b', -28000, '2026-10-27')], orders: two }, two)).toEqual({ a: true, b: false })
    const madeAfter = [salary('a', 28291, { requested_execution_date: '2026-10-29', created_at: '2026-10-28T08:00:00Z' })]
    expect(await settled({ runs: [run('run-1')], debits: [sent], orders: madeAfter }, madeAfter)).toEqual({ a: false })
  })

  it('not a row from before the payment was made, last month\'s pay sent late; one from that day on, whatever day the payment is moved to', async () => {
    const on = (date: string, overrides: Row = {}) => {
      // 23:30 UTC on the 19th is the 20th in Stockholm.
      const made = [salary('a', 28291, { created_at: '2026-10-19T23:30:00Z', ...overrides })]
      return settled({ runs: [run('run-1')], debits: [debit('tx', 28291, date)], orders: made }, made)
    }
    expect(await on('2026-10-19')).toEqual({ a: false })
    expect(await on('2026-10-20')).toEqual({ a: true })
    // A BankID started later and not finished moved the payment's day.
    expect(await on('2026-10-22', { requested_execution_date: '2026-11-10' })).toEqual({ a: true })
  })
})

describe('salariesThatLeft: the settled ones, by payment', () => {
  it('answers none when the runs cannot be read: a salary nobody signed is never silent', async () => {
    const asked = [salary('a', 1000), salary('b', 2000)]
    const { db } = world({ runs: [run('run-1', { status: 'paid' })], debits: [debit('tx', 1000, PAYDAY)], orders: asked })
    expect([...(await salariesThatLeft(db.supabase as unknown as SupabaseClient, COMPANY, asked))]).toEqual(['a'])
    const unread = createTableMockSupabase({ salary_runs: { data: null, error: { message: 'boom' } } })
    expect([...(await salariesThatLeft(unread.supabase as unknown as SupabaseClient, COMPANY, asked))]).toEqual([])
  })
})
