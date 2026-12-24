import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import {
  BANK_REFUSED_ORDER_FILTER,
  listInvoicesAfterFailedPayment,
  listPaymentsInStoppedSignings,
  listSalariesAfterFailedPayment,
  type PayToSettle,
  type ReadPaysToSettle,
} from '../failed-payments'

const COMPANY = 'company-1'

function failedOrder(id: string, invoiceId: string, createdAt: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    supplier_invoice_id: invoiceId,
    status: 'rejected',
    amount: '4200.00',
    currency: 'SEK',
    payee_name: 'Derome Bygg AB',
    provider_error_code: 'PSU_RIGHTS_MISSING',
    provider_status_at: '2026-10-20T09:00:43Z',
    created_at: createdAt,
    ...overrides,
  }
}

function invoice(id: string, status: string, dueDate = '2026-10-11') {
  return { id, status, supplier_invoice_number: `F-${id}`, arrival_number: 12, due_date: dueDate }
}

/** payment_orders answers the failed read first, then every order of the invoices. */
function database(failed: unknown[], allOrders: unknown[], invoices: unknown[]) {
  return createTableMockSupabase({
    payment_orders: [{ data: failed }, { data: allOrders }],
    supplier_invoices: { data: invoices },
  })
}

async function list(db: ReturnType<typeof createTableMockSupabase>) {
  return listInvoicesAfterFailedPayment(db.supabase as unknown as SupabaseClient, COMPANY)
}

describe('listInvoicesAfterFailedPayment', () => {
  it('lists an unpaid invoice whose newest bank payment the bank rejected, with the bank reason (the production case: two attempts, both rejected)', async () => {
    const older = failedOrder('o1', 'inv-1', '2026-10-20T08:50:35Z')
    const newer = failedOrder('o2', 'inv-1', '2026-10-20T08:51:32Z')
    const db = database([newer, older], [older, newer], [invoice('inv-1', 'overdue')])

    expect(await list(db)).toEqual([
      {
        kind: 'supplier_invoice',
        payment_order_id: 'o2',
        supplier_invoice_id: 'inv-1',
        payee_name: 'Derome Bygg AB',
        supplier_invoice_number: 'F-inv-1',
        arrival_number: 12,
        due_date: '2026-10-11',
        amount: 4200,
        currency: 'SEK',
        status: 'rejected',
        reason_code: 'PSU_RIGHTS_MISSING',
        ended_at: '2026-10-20T09:00:43Z',
      },
    ])
    expect(db.findCall('payment_orders', 'or')).toEqual([BANK_REFUSED_ORDER_FILTER])
    expect(db.findCall('payment_orders', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('drops an invoice paid again with a newer payment, whatever became of that one', async () => {
    const failed = failedOrder('o1', 'inv-1', '2026-10-23T18:10:53Z')
    const retry = { id: 'o2', supplier_invoice_id: 'inv-1', created_at: '2026-10-24T07:00:00Z' }
    const db = database([failed], [failed, retry], [invoice('inv-1', 'approved')])

    expect(await list(db)).toEqual([])
  })

  it('drops an invoice that is paid, credited or settled another way', async () => {
    const paid = failedOrder('o1', 'inv-1', '2026-10-21T07:59:01Z')
    const credited = failedOrder('o2', 'inv-2', '2026-10-21T08:00:00Z', { status: 'failed', provider_error_code: 'FORMAT_ERROR' })
    const db = database([credited, paid], [paid, credited], [invoice('inv-1', 'paid'), invoice('inv-2', 'credited')])

    expect(await list(db)).toEqual([])
  })

  it('lists an unpaid invoice whose payment the bank refused in a signing and closed as cancelled, and no other cancelled one', async () => {
    const cancelled = (id: string, invoiceId: string, overrides: Record<string, unknown>) =>
      failedOrder(id, invoiceId, '2026-12-20T09:00:00Z', { company_id: COMPANY, purpose: 'supplier_invoice', status: 'cancelled', cancelled_by: null, provider_payment_id: `op-${id}`, ...overrides })
    const refused = cancelled('o1', 'inv-1', { provider_error_code: 'FORMAT_ERROR' })
    const closedWithIt = cancelled('o2', 'inv-2', { provider_error_code: null })
    const repeatsTheSigning = cancelled('o3', 'inv-3', { provider_error_code: 'PAYMENT_FAILED' })
    const byAPerson = cancelled('o4', 'inv-4', { cancelled_by: 'user-1', provider_error_code: 'FORMAT_ERROR' })
    // Back to approved with nothing at the bank, then cancelled: an older reason is no refusal.
    const releasedFirst = cancelled('o5', 'inv-5', { provider_payment_id: null, provider_error_code: 'FORMAT_ERROR' })
    const db = createRowsMockSupabase({
      payment_orders: [refused, closedWithIt, repeatsTheSigning, byAPerson, releasedFirst],
      supplier_invoices: ['inv-1', 'inv-2', 'inv-3', 'inv-4', 'inv-5'].map((id) => ({ ...invoice(id, 'approved'), company_id: COMPANY })),
    })

    expect(await list(db)).toEqual([expect.objectContaining({ payment_order_id: 'o1', supplier_invoice_id: 'inv-1', status: 'rejected', reason_code: 'FORMAT_ERROR' })])
  })

  it('puts the most pressing due date first', async () => {
    const late = failedOrder('o1', 'inv-late', '2026-10-20T08:00:00Z')
    const soon = failedOrder('o2', 'inv-soon', '2026-10-21T08:00:00Z')
    const db = database([soon, late], [late, soon], [invoice('inv-late', 'approved', '2026-11-30'), invoice('inv-soon', 'registered', '2026-11-02')])

    expect((await list(db)).map((row) => row.supplier_invoice_id)).toEqual(['inv-soon', 'inv-late'])
  })

  it('reads nothing more when no payment failed', async () => {
    const db = database([], [], [])

    expect(await list(db)).toEqual([])
    expect(db.tables()).toEqual(['payment_orders'])
  })

  it('throws a failed read, for the worklist to soft-fail', async () => {
    const db = createTableMockSupabase({ payment_orders: { error: { message: 'boom', code: 'XX000' } } })

    await expect(list(db)).rejects.toMatchObject({ message: 'boom' })
  })
})

type Row = Record<string, unknown>
const PAYDAY = '2026-10-25'
const run = (id: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, status: 'approved', payment_date: PAYDAY, payment_file_generated_at: null, salary_entry_id: null, ...overrides,
})
/** A salary payment the bank refused, of run-1 unless it says otherwise. */
const refused = (id: string, name: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, purpose: 'salary', status: 'rejected', salary_run_id: 'run-1', employee_id: `emp-${name}`, payee_name: name, amount: 28291, currency: 'SEK',
  cash_account_id: 'acct-1', requested_execution_date: '2026-10-23', matched_transaction_id: null, cancelled_by: null, signed_at: null, provider_payment_id: `op-${id}`, outcome_unknown_at: null,
  batch_id: `batch-${id}`, signing: { status: 'signed' }, provider_error_code: 'PSU_RIGHTS_MISSING', created_at: '2026-10-22T08:00:00Z', updated_at: '2026-10-22T08:05:00Z', ...overrides,
})
const debit = (id: string, amount: number, date: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, date, value_date: date, amount: -amount, currency: 'SEK', cash_account_id: 'acct-1', journal_entry_id: null, is_ignored: false, invoice_id: null, supplier_invoice_id: null, ...overrides,
})
/** The company's books: every bank row given is open. */
const books = (orders: Row[], { runs = [run('run-1')], debits = [] }: { runs?: Row[]; debits?: Row[] } = {}) =>
  createRowsMockSupabase({ payment_orders: orders, salary_runs: runs, transactions: debits, open_bank_rows: debits })

describe('listSalariesAfterFailedPayment', () => {
  /** What payroll says of the pays of corrected runs (earlierPaysToSettle, tested in lib/salary/payment): by payKey, and nothing of the others. */
  const settling = (toSettle: Record<string, PayToSettle> = {}): ReadPaysToSettle => async (_supabase, _companyId, pays) =>
    new Map(pays.map((pay) => `${pay.salary_run_id}:${pay.employee_id}`).flatMap((key) => (toSettle[key] ? [[key, toSettle[key]] as const] : [])))
  /** What Att göra lists on `today`. */
  const listed = (orders: Row[], { today = PAYDAY, toSettle, ...rest }: Parameters<typeof books>[1] & { today?: string; toSettle?: Record<string, PayToSettle> } = {}) =>
    listSalariesAfterFailedPayment(books(orders, rest).supabase as unknown as SupabaseClient, COMPANY, settling(toSettle), today)
  const names = async (...args: Parameters<typeof listed>) => (await listed(...args)).flatMap((row) => row.payee_names)

  it('lists a salary the bank refused with its payday and the reason, on a run marked paid too: booking marks it, whatever became of its payments', async () => {
    const booked = run('run-1', { status: 'booked', paid_at: '2026-10-22T07:58:00Z' })
    const anna = refused('o1', 'Anna', { status: 'failed', provider_payment_id: null, provider_error_code: 'SWEDBANK_CLEARING_FIVE_DIGITS' })
    const aSupplier = refused('o2', 'Leverantören AB', { purpose: 'supplier_invoice' })
    expect(await listed([anna, aSupplier], { runs: [booked] })).toEqual([
      { kind: 'salary', salary_run_id: 'run-1', open_run_id: 'run-1', next: 'pay', payee_names: ['Anna'], due_date: PAYDAY, amount: 28291, currency: 'SEK', status: 'failed', reason_code: 'SWEDBANK_CLEARING_FIVE_DIGITS' },
    ])
  })

  it('opens the last correction of a corrected run, which takes no more payments, to answer or to pay there, and leaves what is settled', async () => {
    const orders = [refused('o1', 'Anna'), refused('o2', 'Bertil'), refused('o3', 'Cecilia'), refused('o4', 'David')]
    const [ask, pay] = [{ run_id: 'run-c2', to_pay: false }, { run_id: 'run-c2', to_pay: true }]
    const toSettle = { 'run-1:emp-Anna': ask, 'run-1:emp-Bertil': pay, 'run-1:emp-Cecilia': ask }
    const rows = await listed(orders, { runs: [run('run-1', { status: 'corrected' })], toSettle })
    expect(rows.map((row) => [row.payee_names, row.salary_run_id, row.open_run_id, row.next, row.amount])).toEqual([
      [['Anna', 'Cecilia'], 'run-1', 'run-c2', 'answer_on_correction', 56582],
      [['Bertil'], 'run-1', 'run-c2', 'pay_on_correction', 28291],
    ])
  })

  it('leaves when the bank shows that the salary of a corrected run has left another way, whatever the correction asks', async () => {
    const corrected = { runs: [run('run-1', { status: 'corrected' })], toSettle: { 'run-1:emp-Anna': { run_id: 'run-c1', to_pay: true } } }
    expect(await names([refused('o1', 'Anna')], corrected)).toEqual(['Anna'])
    expect(await names([refused('o1', 'Anna')], { ...corrected, debits: [debit('tx-1', 28291, '2026-10-24')] })).toEqual([])
  })

  it('gathers the salaries of a run that ended for the same reason in one row, the earliest payday first', async () => {
    const rows = await listed(
      [
        refused('o1', 'Bertil', { amount: '20000.10' }),
        refused('o2', 'Anna', { amount: '25001.19' }),
        refused('o3', 'Cecilia', { provider_error_code: 'FORMAT_ERROR' }),
        refused('o4', 'David', { salary_run_id: 'run-0' }),
        refused('o5', 'Eva', { status: 'failed' }),
      ],
      { runs: [run('run-1'), run('run-0', { payment_date: '2026-10-20' })] },
    )
    expect(rows.map((row) => [row.salary_run_id, row.payee_names, row.amount])).toEqual([
      ['run-0', ['David'], 28291],
      ['run-1', ['Anna', 'Bertil'], 45001.29],
      ['run-1', ['Cecilia'], 28291],
      ['run-1', ['Eva'], 28291],
    ])
  })

  it('lists one cancelled at the bank with the salary still to pay, and none a person decided against', async () => {
    const cancelled = (id: string, name: string, overrides: Row = {}) => refused(id, name, { status: 'cancelled', provider_error_code: null, ...overrides })
    const rows = await listed([
      // The bank refused it in a signing, and closed the others of that signing with it.
      cancelled('o1', 'Anna', { provider_error_code: 'FORMAT_ERROR' }),
      cancelled('o2', 'Bertil'),
      // How the BankID ended is no reason any more, nor is an older one when a person takes the payment away.
      cancelled('o3', 'Cecilia', { provider_error_code: 'SIGNING_SESSION_EXPIRED' }),
      cancelled('o4', 'David', { cancelled_by: 'user-1', provider_error_code: 'FORMAT_ERROR' }),
      cancelled('o5', 'Eva', { signed_at: '2026-10-22T08:02:00Z' }),
      // Signed and then cancelled by a person, and cancelled before the bank had it.
      cancelled('o6', 'Filip', { cancelled_by: 'user-1', signed_at: '2026-10-22T08:02:00Z' }),
      cancelled('o7', 'Greta', { cancelled_by: 'user-1', provider_payment_id: null }),
    ])
    expect(rows.map((row) => [row.payee_names, row.status, row.reason_code])).toEqual([
      [['Anna'], 'rejected', 'FORMAT_ERROR'],
      [['Bertil', 'Cecilia', 'David', 'Eva'], 'cancelled', null],
    ])
  })

  it('rests while another payment of the salary is open or paid, and comes back when that one is cancelled', async () => {
    const [anna, bertil] = [refused('o1', 'Anna'), refused('o2', 'Bertil')]
    const again = (status: string, overrides: Row = {}) => ({ ...anna, id: 'o3', status, created_at: '2026-10-22T09:00:00Z', provider_payment_id: null, provider_error_code: null, ...overrides })
    for (const status of ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed']) {
      expect(await names([anna, bertil, again(status)])).toEqual(['Bertil'])
    }
    expect((await listed([anna, again('cancelled', { cancelled_by: 'user-1' })])).map((row) => [row.payee_names, row.reason_code])).toEqual([[['Anna'], 'PSU_RIGHTS_MISSING']])
    // Another month's payment of the same employee, or a colleague's on the run, is another salary.
    const nextMonth = again('accepted', { salary_run_id: 'run-2' })
    expect(await names([anna, nextMonth], { runs: [run('run-1'), run('run-2', { payment_date: '2026-11-25' })] })).toEqual(['Anna'])
  })

  it('tells the newest of several that ended, whichever is read first', async () => {
    const newer = { status: 'rejected', provider_error_code: 'FORMAT_ERROR', created_at: '2026-10-22T09:00:00Z' }
    for (const orders of [[refused('o1', 'Anna'), refused('o2', 'Anna', newer)], [refused('o1', 'Anna', newer), refused('o2', 'Anna')]]) {
      expect((await listed(orders)).map((row) => [row.payee_names, row.reason_code])).toEqual([[['Anna'], 'FORMAT_ERROR']])
    }
  })

  it('drops one whose run got a payment file after it ended, not before it', async () => {
    const filed = (at: string) => names([refused('o1', 'Anna')], { runs: [run('run-1', { payment_file_generated_at: at })] })
    expect(await filed('2026-10-22T09:00:00Z')).toEqual([])
    expect(await filed('2026-10-21T09:00:00Z')).toEqual(['Anna'])
  })

  it('drops one the bank shows has left another way, from another account too, and keeps both when one row may be either\'s', async () => {
    const orders = [refused('o1', 'Anna'), refused('o2', 'Bertil')]
    const elsewhere = (id: string) => debit(id, 28291, '2026-10-24', { cash_account_id: 'acct-2' })
    expect(await names(orders, { debits: [elsewhere('tx-1'), elsewhere('tx-2')] })).toEqual([])
    expect(await names(orders, { debits: [elsewhere('tx-1')] })).toEqual(['Anna', 'Bertil'])
    // The company's own transfer that brings the money to the paying account comes in there as it leaves.
    const [left, cameIn] = [elsewhere('tx-1'), debit('tx-2', -28291, '2026-10-24')]
    expect(await names([orders[0]], { debits: [left] })).toEqual([])
    expect(await names([orders[0]], { debits: [left, cameIn] })).toEqual(['Anna'])
  })

  it('ends a week after payday, the payment\'s own day or the day it ended, whichever is last', async () => {
    const on = (today: string, overrides: Row = {}) => names([refused('o1', 'Anna', overrides)], { today })
    expect(await on('2026-11-01')).toEqual(['Anna'])
    expect(await on('2026-11-02')).toEqual([])
    const late = { requested_execution_date: '2026-11-05', created_at: '2026-10-22T08:00:00Z' }
    expect(await on('2026-11-12', late)).toEqual(['Anna'])
    expect(await on('2026-11-13', late)).toEqual([])
    // The bank's answer came after payday, half an hour before midnight UTC: the 29th in Stockholm.
    const answeredLate = { updated_at: '2026-10-28T23:30:00Z' }
    expect(await on('2026-11-05', answeredLate)).toEqual(['Anna'])
    expect(await on('2026-11-06', answeredLate)).toEqual([])
  })

  it('reads the company\'s own payments and runs alone', async () => {
    const db = books([refused('o1', 'Anna')])
    await listSalariesAfterFailedPayment(db.supabase as unknown as SupabaseClient, COMPANY, settling(), PAYDAY)
    for (const table of ['payment_orders', 'salary_runs']) {
      const companies = db.findCalls(table, 'eq').filter(([column]) => column === 'company_id')
      expect(companies).toHaveLength(db.findCalls(table, 'select').length)
      expect(new Set(companies.map(([, id]) => id))).toEqual(new Set([COMPANY]))
    }
  })

  it('asks for the runs in lists a gateway takes, however many have had a payment that ended', async () => {
    const runs = Array.from({ length: 120 }, (_, i) => run(`run-${i}`))
    const db = books(runs.map(({ id }) => refused(`o-${id}`, 'Anna', { salary_run_id: id })), { runs })
    expect(await listSalariesAfterFailedPayment(db.supabase as unknown as SupabaseClient, COMPANY, settling(), PAYDAY)).toHaveLength(120)
    expect(db.findCalls('salary_runs', 'in').slice(0, 2).map(([, ids]) => (ids as string[]).length)).toEqual([100, 20])
  })

  it('reads the payments alone when none ended, and throws a failed read', async () => {
    const none = createTableMockSupabase({ payment_orders: { data: [] } })
    expect(await listSalariesAfterFailedPayment(none.supabase as unknown as SupabaseClient, COMPANY, settling(), PAYDAY)).toEqual([])
    expect(none.tables()).toEqual(['payment_orders'])
    const failing = createTableMockSupabase({ payment_orders: { data: [refused('o1', 'Anna')] }, salary_runs: { data: null, error: { message: 'boom' } } })
    await expect(listSalariesAfterFailedPayment(failing.supabase as unknown as SupabaseClient, COMPANY, settling(), PAYDAY)).rejects.toMatchObject({ message: 'boom' })
    // What a corrected run waits for cannot be read: the worklist soft-fails that too.
    const unread = books([refused('o1', 'Anna')], { runs: [run('run-1', { status: 'corrected' })] }).supabase as unknown as SupabaseClient
    await expect(listSalariesAfterFailedPayment(unread, COMPANY, () => Promise.reject(new Error('boom')), PAYDAY)).rejects.toThrow('boom')
  })
})

describe('listPaymentsInStoppedSignings', () => {
  /** A payment the bank holds unsigned, in a signing that stopped unless it says otherwise. */
  const kept = (id: string, payee: string, overrides: Row = {}): Row =>
    refused(id, payee, { status: 'submitted', signing: { status: 'failed' }, provider_error_code: 'PSU_OPEN_BANKING_RIGHTS_MISSING', ...overrides })
  const toASupplier = (id: string, payee: string, overrides: Row = {}): Row =>
    kept(id, payee, { purpose: 'supplier_invoice', supplier_invoice: { status: 'approved' }, salary_run_id: null, employee_id: null, ...overrides })
  const listed = (orders: Row[], rest: Parameters<typeof books>[1] = {}) => listPaymentsInStoppedSignings(books(orders, rest).supabase as unknown as SupabaseClient, COMPANY)

  it('gathers the payments that stopped for the same reason in one row, whatever they were to pay, the earliest day first', async () => {
    expect(
      await listed([
        toASupplier('o1', 'Derome Bygg AB', { amount: '496.00', requested_execution_date: '2026-10-26' }),
        kept('o2', 'Anna', { amount: '28291.10' }),
        toASupplier('o3', 'Acme GmbH', { currency: 'EUR', amount: 90, supplier_invoice: { status: 'overdue' } }),
        // Entered by hand, for no invoice.
        toASupplier('o4', 'Bygg AB', { purpose: 'manual', supplier_invoice: null, provider_error_code: null, requested_execution_date: '2026-10-21' }),
      ]),
    ).toEqual([
      { kind: 'stopped_signing', status: 'unsigned', payee_names: ['Bygg AB'], due_date: '2026-10-21', amount: 28291, currency: 'SEK', reason_code: null },
      { kind: 'stopped_signing', status: 'unsigned', payee_names: ['Acme GmbH'], due_date: '2026-10-23', amount: 90, currency: 'EUR', reason_code: 'PSU_OPEN_BANKING_RIGHTS_MISSING' },
      { kind: 'stopped_signing', status: 'unsigned', payee_names: ['Anna', 'Derome Bygg AB'], due_date: '2026-10-23', amount: 28787.1, currency: 'SEK', reason_code: 'PSU_OPEN_BANKING_RIGHTS_MISSING' },
    ])
  })

  it('leaves out one that can be signed again or is on its way, an unknown outcome and the skattekonto', async () => {
    expect(
      await listed([
        kept('o1', 'Anna', { signing: { status: 'created' } }),
        kept('o2', 'Bertil', { signing: { status: 'awaiting_signature' } }),
        kept('o3', 'Cecilia', { outcome_unknown_at: '2026-10-22T08:01:00Z', provider_payment_id: null }),
        kept('o4', 'David', { status: 'accepted' }),
        kept('o5', 'Skatteverket', { purpose: 'skattekonto', salary_run_id: null, employee_id: null }),
        kept('o6', 'Eva', { company_id: 'company-2' }),
      ]),
    ).toEqual([])
  })

  it('leaves out a salary the bank shows has left another way, from another account too, and an invoice paid or credited since', async () => {
    const orders = [
      kept('o1', 'Anna'),
      kept('o2', 'Bertil', { amount: 30000 }),
      kept('o3', 'Cecilia', { amount: 31000 }),
      ...['paid', 'credited'].map((status) => toASupplier(`o-${status}`, 'Bygg AB', { supplier_invoice: { status } })),
    ]
    const debits = [debit('tx-1', 28291, '2026-10-24'), debit('tx-2', 31000, '2026-10-24', { cash_account_id: 'acct-2' })]
    expect((await listed(orders, { debits })).map((row) => row.payee_names)).toEqual([['Bertil']])
  })

  it('throws a failed read, for the worklist to soft-fail', async () => {
    const db = createTableMockSupabase({ payment_orders: { data: null, error: { message: 'boom' } } })
    await expect(listPaymentsInStoppedSignings(db.supabase as unknown as SupabaseClient, COMPANY)).rejects.toMatchObject({ message: 'boom' })
  })
})
