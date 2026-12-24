import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { listUnheardPayments } from '../unheard-payments'

const COMPANY = 'company-1'
/** The day after the payment day most of these ask for. */
const NOW = new Date('2026-12-24T09:00:00Z')

type Row = Record<string, unknown>

/** A signed salary the bank has planned for the 23rd and answered about this morning. */
const salary = (id: string, payee: string, overrides: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  purpose: 'salary',
  status: 'accepted',
  batch_id: 'batch-1',
  signing: { status: 'signed' },
  supplier_invoice_id: null,
  supplier_invoice: null,
  salary_run_id: 'run-1',
  employee_id: `emp-${id}`,
  amount: '28291.00',
  currency: 'SEK',
  fx_total_amount: null,
  debtor_snapshot: null,
  payee_name: payee,
  cash_account_id: 'acct-1',
  end_to_end_id: `ACC${id}`,
  requested_execution_date: '2026-12-23',
  provider_status_at: '2026-12-24T08:45:00Z',
  outcome_unknown_at: null,
  matched_transaction_id: null,
  created_at: '2026-12-15T09:00:00Z',
  ...overrides,
})
const invoice = (id: string, payee: string, overrides: Row = {}): Row =>
  salary(id, payee, { purpose: 'supplier_invoice', supplier_invoice_id: `inv-${id}`, supplier_invoice: { status: 'approved' }, salary_run_id: null, employee_id: null, ...overrides })
const tax = (id: string, overrides: Row = {}): Row => salary(id, 'Skatteverket', { purpose: 'skattekonto', salary_run_id: null, employee_id: null, ...overrides })

/** Money out, as the bank feed brings it: no name of the payee and no id of ours. */
const debit = (id: string, amount: number, date: string, overrides: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  amount: -amount,
  currency: 'SEK',
  date,
  value_date: null,
  cash_account_id: 'acct-1',
  description: 'Överföring',
  original_description: null,
  end_to_end_id: null,
  supplier_invoice_id: null,
  invoice_id: null,
  is_ignored: false,
  is_business: null,
  ...overrides,
})
const viaApi = (orderId: string): Row => ({
  company_id: COMPANY,
  payment_order_id: orderId,
  event_type: 'status_changed',
  to_status: 'awaiting_second_signer',
  detail: { second_signature_via_api: true },
})

function books(orders: Row[], rest: { debits?: Row[]; events?: Row[]; accounts?: Row[] } = {}) {
  const debits = rest.debits ?? []
  return createRowsMockSupabase({
    payment_orders: orders,
    transactions: debits,
    open_bank_rows: debits.map(({ id }) => ({ id, company_id: COMPANY })),
    payment_order_events: rest.events ?? [],
    cash_accounts: rest.accounts ?? [],
    salary_runs: [{ id: 'run-1', company_id: COMPANY, status: 'approved', payment_date: '2026-12-23', payment_file_generated_at: null, salary_entry_id: null }],
  })
}
const listed = (orders: Row[], rest: Parameters<typeof books>[1] = {}, now = NOW) =>
  listUnheardPayments(books(orders, rest).supabase as unknown as SupabaseClient, COMPANY, now)
const told = async (...args: Parameters<typeof listed>) => (await listed(...args)).map((row) => [row.state, row.payee_names])

describe('listUnheardPayments: which payments are told', () => {
  it('tells a signed payment whose day has passed, whatever it pays, in one row', async () => {
    const orders = [
      invoice('o1', 'Derome Bygg AB', { amount: '1357.10' }),
      salary('o2', 'Anna', { requested_execution_date: '2026-12-22', provider_status_at: '2026-12-23T22:15:00Z' }),
      tax('o3', { amount: 9000 }),
      salary('o4', 'Bertil', { purpose: 'expense_payout', salary_run_id: null, employee_id: null, amount: 400 }),
      // Entered by hand, for no invoice.
      invoice('o5', 'Bygg AB', { purpose: 'manual', supplier_invoice_id: null, supplier_invoice: null, amount: 500 }),
    ]
    expect(await listed(orders)).toEqual([
      {
        kind: 'unheard',
        state: 'day_passed',
        payee_names: ['Anna', 'Bertil', 'Bygg AB', 'Derome Bygg AB', 'Skatteverket'],
        amount: 39548.1,
        currency: 'SEK',
        due_date: '2026-12-22',
        answered_at: '2026-12-23T22:15:00Z',
      },
    ])
  })

  it('waits until the day is over in Sweden', async () => {
    // Half past midnight on the 24th in Stockholm is still the 23rd in UTC.
    expect(await told([salary('o1', 'Anna')], {}, new Date('2026-12-23T22:30:00Z'))).toEqual([])
    expect(await told([salary('o1', 'Anna')], {}, new Date('2026-12-23T23:30:00Z'))).toEqual([['day_passed', ['Anna']]])
  })

  it('tells one the bank has not answered about for three days, not one it was quiet about for a day or two', async () => {
    const planned = (id: string, payee: string, answeredAt: string | null) => invoice(id, payee, { requested_execution_date: '2027-01-05', provider_status_at: answeredAt })
    const orders = [
      planned('o1', 'Acme', '2026-12-07T10:00:00Z'),
      planned('o2', 'Bygg AB', '2026-12-21T08:59:00Z'),
      planned('o3', 'Cykel AB', '2026-12-21T09:01:00Z'),
      // Never answered about since it was made, on the 15th.
      planned('o4', 'Derome', null),
    ]
    expect(await listed(orders)).toMatchObject([{ state: 'no_answer', payee_names: ['Acme', 'Bygg AB', 'Derome'], due_date: '2027-01-05', answered_at: '2026-12-07T10:00:00Z' }])
  })

  it('tells one that waits for a second signatory at once, and where that one signs: a signing is signed as a whole', async () => {
    const waiting = (id: string, payee: string, batch: string) => salary(id, payee, { status: 'awaiting_second_signer', batch_id: batch, requested_execution_date: '2027-01-05' })
    const orders = [waiting('o1', 'Anna', 'batch-1'), waiting('o2', 'Bertil', 'batch-1'), waiting('o3', 'Cecilia', 'batch-2'), waiting('o4', 'David', 'batch-2')]
    expect(await told(orders, { events: ['o1', 'o2', 'o3'].map(viaApi) })).toEqual([
      ['second_signature', ['Anna', 'Bertil']],
      ['second_signature_in_bank', ['Cecilia', 'David']],
    ])
  })

  it('asks whether the money left once the day has passed, and whether the bank answers before it asks for a signature', async () => {
    const waiting = (id: string, payee: string, overrides: Row) => salary(id, payee, { status: 'awaiting_second_signer', ...overrides })
    const orders = [
      waiting('o1', 'Anna', {}),
      waiting('o2', 'Bertil', { provider_status_at: '2026-12-17T12:49:40Z' }),
      waiting('o3', 'Cecilia', { requested_execution_date: '2027-01-05', provider_status_at: '2026-12-17T12:49:40Z' }),
    ]
    expect(await told(orders, { events: ['o1', 'o2', 'o3'].map(viaApi) })).toEqual([
      ['day_passed', ['Anna', 'Bertil']],
      ['no_answer', ['Cecilia']],
    ])
  })

  it('tells one whose making the bank never answered, before its day too', async () => {
    const lost = tax('o1', { status: 'submitted', signing: { status: 'failed' }, outcome_unknown_at: '2026-12-24T08:00:00Z', provider_status_at: null, requested_execution_date: '2027-01-12' })
    expect(await told([lost])).toEqual([['answer_lost', ['Skatteverket']]])
  })

  it('takes a payment whose BankID finished for signed while the bank confirms it, and no other that nobody has signed', async () => {
    const unsigned = (id: string, status: string, signing: string) => salary(id, id, { status, signing: { status: signing }, provider_status_at: '2026-12-07T10:00:00Z' })
    const orders = [
      unsigned('confirming', 'awaiting_signature', 'signed'),
      unsigned('in BankID', 'awaiting_signature', 'awaiting_signature'),
      // Told as "signerades aldrig", and asked for as Signera igen (failed-payments.ts, unsigned-payments.ts).
      unsigned('stopped', 'submitted', 'failed'),
      unsigned('to sign again', 'submitted', 'created'),
      ...['draft', 'approved', 'executed', 'rejected', 'cancelled', 'failed'].map((status) => unsigned(status, status, 'signed')),
    ]
    expect(await told(orders)).toEqual([['day_passed', ['confirming']]])
  })

  it('leaves out an invoice that needs no payment any more, whatever its payment waits for', async () => {
    const waiting = { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' }
    const orders = ['paid', 'credited', 'reversed'].flatMap((status, i) => [
      invoice(`o${i}`, status, { supplier_invoice: { status } }),
      invoice(`w${i}`, status, { supplier_invoice: { status }, ...waiting }),
    ])
    expect(await told([...orders, invoice('o9', 'Bygg AB', { supplier_invoice: { status: 'overdue' } })])).toEqual([['day_passed', ['Bygg AB']]])
  })

  it('leaves out a salary to be signed that the bank shows has left another way, and tells a signed one of it all the same', async () => {
    const debits = [debit('tx-1', 28291, '2026-12-22', { cash_account_id: 'acct-2' })]
    const later = { requested_execution_date: '2027-01-05' }
    expect(await told([salary('o1', 'Anna', { status: 'awaiting_second_signer', ...later })], { debits })).toEqual([])
    expect(await told([salary('o1', 'Anna', { provider_status_at: '2026-12-17T12:00:00Z', ...later })], { debits })).toEqual([['no_answer', ['Anna']]])
  })
})

describe('listUnheardPayments: when the bank row answers', () => {
  it('takes a payment for paid when its own debit stands among the bank rows', async () => {
    const orders = [salary('o1', 'Anna')]
    for (const date of ['2026-12-22', '2026-12-23', '2026-12-26']) expect(await told(orders, { debits: [debit('tx-1', 28291, date)] })).toEqual([])
    expect(await told(orders, { debits: [debit('tx-1', 28291, '2026-12-23', { cash_account_id: null })] })).toEqual([])
    // It carries the payment's own id: whatever the day.
    expect(await told(orders, { debits: [debit('tx-1', 28291, '2026-12-29', { end_to_end_id: 'acco1' })] })).toEqual([])
  })

  it('does not take another debit for it', async () => {
    const orders = [salary('o1', 'Anna')]
    const others: Row[] = [
      debit('tx-1', 28291, '2026-12-27'),
      debit('tx-1', 28291, '2026-12-21'),
      debit('tx-1', 28290.99, '2026-12-23'),
      debit('tx-1', -28291, '2026-12-23'),
      debit('tx-1', 28291, '2026-12-23', { currency: 'EUR' }),
      debit('tx-1', 28291, '2026-12-23', { cash_account_id: 'acct-2' }),
      debit('tx-1', 28291, '2026-12-23', { is_ignored: true }),
      debit('tx-1', 28291, '2026-12-23', { is_business: false }),
      debit('tx-1', 28291, '2026-12-23', { supplier_invoice_id: 'inv-9' }),
      debit('tx-1', 28291, '2026-12-23', { end_to_end_id: 'ACC0123456789abcdef0123456789abcdef' }),
      debit('tx-1', 28291, '2026-12-23', { company_id: 'company-2' }),
    ]
    for (const other of others) expect(await told(orders, { debits: [other] })).toEqual([['day_passed', ['Anna']]])
  })

  it('takes no payment for paid by a row that may be the debit of another of the same amount', async () => {
    const [anna, bertil] = [salary('o1', 'Anna'), salary('o2', 'Bertil')]
    const one = [debit('tx-1', 28291, '2026-12-23')]
    const two = [...one, debit('tx-2', 28291, '2026-12-23')]
    expect(await told([anna, bertil], { debits: one })).toEqual([['day_passed', ['Anna', 'Bertil']]])
    expect(await told([anna, bertil], { debits: two })).toEqual([])
    for (const other of [
      // The bank has paid this one, and its debit names it too poorly to be linked.
      { status: 'executed' },
      { status: 'executed', requested_execution_date: '2026-12-24' },
      // This one is on its way today, and leaves the same account.
      { requested_execution_date: '2026-12-24' },
    ]) {
      expect(await told([anna, salary('o2', 'Bertil', other)], { debits: one })).toEqual([['day_passed', ['Anna']]])
      expect(await told([anna, salary('o2', 'Bertil', other)], { debits: two })).toEqual([])
    }
    // The row is known to be the other's.
    expect(await told([anna, salary('o2', 'Bertil', { status: 'executed', matched_transaction_id: 'tx-1' })], { debits: one })).toEqual([['day_passed', ['Anna']]])
    // One nobody has signed pays nothing, and one for another day has other rows.
    for (const other of [{ status: 'submitted' }, { requested_execution_date: '2027-01-25' }, { status: 'executed', requested_execution_date: '2026-11-25' }]) {
      expect(await told([anna, salary('o2', 'Bertil', other)], { debits: one })).toEqual([])
    }
  })

  it('tells the payments rather than takes them for paid when there are more than it looks into', async () => {
    const many = (count: number, overrides: Row = {}) => Array.from({ length: count }, (_, i) => salary(`m${i}`, 'Anna', overrides))
    const rows = many(101).map(({ id }) => debit(`tx-${id}`, 28291, '2026-12-23'))
    expect(await told(many(100), { debits: rows })).toEqual([])
    expect(await told(many(101), { debits: rows })).toEqual([['day_passed', expect.anything()]])

    // Among more confirmed payments than are read, one may have this row for its own.
    const confirmed = { status: 'executed', amount: 500 }
    const one = { debits: [debit('tx-1', 28291, '2026-12-23')] }
    expect(await told([salary('o1', 'Anna'), ...many(1999, confirmed)], one)).toEqual([])
    expect(await told([salary('o1', 'Anna'), ...many(2000, confirmed)], one)).toEqual([['day_passed', ['Anna']]])
  })

  it('knows the account again after a reconnect, and the debit of a payment abroad by its quote', async () => {
    const reconnected = { debits: [debit('tx-1', 28291, '2026-12-23', { cash_account_id: 'acct-2' })] }
    const account = (id: string, iban: string) => ({ id, company_id: COMPANY, iban, currency: 'SEK' })
    const [first, again] = ['SE4550000000058398257466', 'SE0000000000000000000001']
    expect(await told([salary('o1', 'Anna')], { ...reconnected, accounts: [account('acct-1', first), account('acct-2', first)] })).toEqual([])
    expect(await told([salary('o1', 'Anna')], { ...reconnected, accounts: [account('acct-1', first), account('acct-2', again)] })).toEqual([['day_passed', ['Anna']]])

    const abroad = invoice('o1', 'Acme GmbH', { amount: 100, currency: 'EUR', fx_total_amount: '1163.50', debtor_snapshot: { currency: 'SEK' } })
    expect(await told([abroad], { debits: [debit('tx-1', 100, '2026-12-23', { currency: 'EUR' })] })).toEqual([['day_passed', ['Acme GmbH']]])
    expect(await told([abroad], { debits: [debit('tx-1', 1163.5, '2026-12-23')] })).toEqual([])
  })
})

describe('listUnheardPayments: how they are told', () => {
  it('gives a row to each thing that is known and to each currency, the earliest day first', async () => {
    const lost = invoice('o1', 'Acme', { status: 'submitted', outcome_unknown_at: '2026-12-24T08:00:00Z', requested_execution_date: '2027-01-02' })
    const silent = { requested_execution_date: '2027-01-05', provider_status_at: '2026-12-07T10:00:00Z' }
    const orders = [invoice('o2', 'Bygg AB', silent), lost, salary('o3', 'Anna'), invoice('o4', 'Zinc GmbH', { currency: 'EUR', amount: 90 })]
    expect((await listed(orders)).map((row) => [row.state, row.payee_names, row.amount, row.currency])).toEqual([
      ['day_passed', ['Anna'], 28291, 'SEK'],
      ['day_passed', ['Zinc GmbH'], 90, 'EUR'],
      ['answer_lost', ['Acme'], 28291, 'SEK'],
      ['no_answer', ['Bygg AB'], 28291, 'SEK'],
    ])
  })

  it('reads the payments alone when every one is on its way, and only the company\'s own', async () => {
    const planned = salary('o1', 'Anna', { requested_execution_date: '2027-01-05' })
    const db = books([planned, salary('o2', 'Bertil', { company_id: 'company-2' })])
    expect(await listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)).toEqual([])
    expect(db.tables()).toEqual(['payment_orders'])

    // One whose day has passed asks the bank rows, and the payments the bank has confirmed only when there is one.
    const passed = async (debits: Row[]) => {
      const db = books([salary('o1', 'Anna')], { debits })
      await listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)
      return db.tables()
    }
    expect(await passed([debit('tx-1', 500, '2026-12-23')])).toEqual(['payment_orders', 'transactions'])
    expect(await passed([debit('tx-1', 28291, '2026-12-23')])).toEqual(['payment_orders', 'transactions', 'payment_orders'])
  })

  it('throws a failed read, for the worklist to soft-fail', async () => {
    const failed = { data: null, error: { message: 'boom' } }
    const unread = [createTableMockSupabase({ payment_orders: failed }), createTableMockSupabase({ payment_orders: { data: [salary('o1', 'Anna')] }, transactions: failed })]
    for (const db of unread) await expect(listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)).rejects.toMatchObject({ message: 'boom' })
  })
})
