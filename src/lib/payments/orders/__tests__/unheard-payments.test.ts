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
  run: { salary_entry_id: 'entry-run' },
  employee_id: `emp-${id}`,
  counter_account: null,
  amount: 28291,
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
/** One that is no salary. */
const other = (purpose: string, id: string, payee: string, overrides: Row = {}): Row => salary(id, payee, { purpose, salary_run_id: null, run: null, employee_id: null, ...overrides })
const invoice = (id: string, payee: string, overrides: Row = {}): Row =>
  other('supplier_invoice', id, payee, { supplier_invoice_id: `inv-${id}`, supplier_invoice: { status: 'approved' }, ...overrides })
const tax = (id: string, overrides: Row = {}): Row => other('skattekonto', id, 'Skatteverket', overrides)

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

type Booked = { entry?: string; account: string }
/** What stands in the company's books beside its payments; every debit is open unless `booked` says on which verifikat and account it stands. */
interface Rest {
  debits?: Row[]
  booked?: Record<string, Booked | Booked[]>
  /** Which invoice a person has said a bank row did not pay. */
  turnedDown?: Record<string, string>
  events?: Row[]
  accounts?: Row[]
  pays?: Row[]
}

function books(orders: Row[], { debits = [], booked = {}, turnedDown = {}, events = [], accounts = [], pays = [] }: Rest = {}) {
  const bookings = Object.entries(booked).flatMap(([id, on]) => [on].flat().map(({ entry, account }, i) => ({ id, entry: entry ?? `entry-${id}-${i}`, account })))
  return createRowsMockSupabase({
    payment_orders: orders,
    transactions: debits,
    open_bank_rows: debits.filter(({ id }) => !booked[id as string]).map(({ id }) => ({ id, company_id: COMPANY })),
    bank_row_anchors: bookings.map(({ id, entry }) => ({ company_id: COMPANY, transaction_id: id, journal_entry_id: entry })),
    journal_entries: bookings.map(({ entry, account }) => ({
      id: entry,
      company_id: COMPANY,
      lines: [{ account_number: account, debit_amount: '28291.00' }, { account_number: '1930', debit_amount: 0 }],
    })),
    payment_match_log: Object.entries(turnedDown).map(([transaction_id, supplier_invoice_id]) => ({
      company_id: COMPANY, action: 'suggestion_cleared', transaction_id, supplier_invoice_id, previous_state: null,
    })),
    payment_order_events: events,
    cash_accounts: accounts,
    salary_run_employees: pays,
    salary_runs: [{ id: 'run-1', company_id: COMPANY, status: 'approved', payment_date: '2026-12-23', payment_file_generated_at: null, salary_entry_id: null }],
  })
}
const listed = (orders: Row[], rest: Rest = {}, now = NOW) =>
  listUnheardPayments(books(orders, rest).supabase as unknown as SupabaseClient, COMPANY, now)
const told = async (...args: Parameters<typeof listed>) => (await listed(...args)).map((row) => [row.state, row.payee_names])

describe('listUnheardPayments: which payments are told', () => {
  it('tells a signed payment whose day has passed, whatever it pays, in one row', async () => {
    const orders = [
      invoice('o1', 'Derome Bygg AB', { amount: '1357.10' }),
      salary('o2', 'Anna', { requested_execution_date: '2026-12-22', provider_status_at: '2026-12-23T22:15:00Z' }),
      tax('o3', { amount: 9000 }),
      other('expense_payout', 'o4', 'Bertil', { amount: 400 }),
      // Entered by hand, for no invoice.
      other('manual', 'o5', 'Bygg AB', { amount: 500 }),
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
    // One that is not told of is signed with the others all the same.
    const paid = { ...waiting('o4', 'David', 'batch-2'), supplier_invoice: { status: 'paid' } }
    expect(await told([...orders.slice(0, 3), paid], { events: ['o1', 'o2', 'o3'].map(viaApi) })).toEqual([
      ['second_signature', ['Anna', 'Bertil']],
      ['second_signature_in_bank', ['Cecilia']],
    ])
  })

  it('asks whether the money left once the day has passed, and until then for the signature, however long the bank has been quiet', async () => {
    const waiting = (id: string, payee: string, overrides: Row) => salary(id, payee, { status: 'awaiting_second_signer', ...overrides })
    const orders = [
      waiting('o1', 'Anna', {}),
      waiting('o2', 'Bertil', { provider_status_at: '2026-12-17T12:49:40Z' }),
      waiting('o3', 'Cecilia', { requested_execution_date: '2027-01-05', provider_status_at: '2026-12-17T12:49:40Z' }),
    ]
    expect(await told(orders, { events: ['o1', 'o2', 'o3'].map(viaApi) })).toEqual([
      ['day_passed', ['Anna', 'Bertil']],
      ['second_signature', ['Cecilia']],
    ])
  })

  it('tells one whose making the bank never answered, before its day too', async () => {
    const lost = tax('o1', { status: 'submitted', signing: { status: 'failed' }, outcome_unknown_at: '2026-12-24T08:00:00Z', provider_status_at: null, requested_execution_date: '2027-01-12' })
    expect(await told([lost])).toEqual([['answer_lost', ['Skatteverket']]])
  })

  it('takes a payment whose BankID finished for signed while the bank confirms it, and no other that nobody has signed', async () => {
    const unsigned = (id: string, status: string, signing: string, overrides: Row = {}) => salary(id, id, { status, signing: { status: signing }, ...overrides })
    const silent = { provider_status_at: '2026-12-07T10:00:00Z' }
    const orders = [
      unsigned('confirming', 'awaiting_signature', 'signed'),
      unsigned('in BankID', 'awaiting_signature', 'awaiting_signature'),
      // Told as "signerades aldrig", and asked for as Signera igen (failed-payments.ts, unsigned-payments.ts).
      unsigned('stopped', 'submitted', 'failed', silent),
      unsigned('to sign again', 'submitted', 'created', silent),
      ...['draft', 'approved', 'executed', 'rejected', 'cancelled', 'failed'].map((status) => unsigned(status, status, 'signed', silent)),
    ]
    expect(await told(orders)).toEqual([['day_passed', ['confirming']]])
  })

  it('tells one in a BankID the bank has said nothing of for days: it may be signed', async () => {
    const inBankId = (id: string, payee: string, overrides: Row) => salary(id, payee, { status: 'awaiting_signature', signing: { status: 'awaiting_signature' }, provider_status_at: '2026-12-20T10:00:00Z', ...overrides })
    const orders = [inBankId('o1', 'Anna', {}), inBankId('o2', 'Bertil', { requested_execution_date: '2027-01-05' }), inBankId('o3', 'Cecilia', { provider_status_at: '2026-12-22T10:00:00Z' })]
    expect(await told(orders)).toEqual([
      ['day_passed', ['Anna']],
      ['no_answer', ['Bertil']],
    ])
    // It was: its debit stands there.
    expect(await told(orders, { debits: [debit('tx-1', 28291, '2026-12-23')] })).toEqual([['no_answer', ['Bertil']]])
  })

  it('leaves out an invoice that needs no payment any more, whatever its payment waits for', async () => {
    const waiting = { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' }
    const lost = { status: 'submitted', outcome_unknown_at: '2026-12-24T08:00:00Z' }
    const orders = ['paid', 'credited', 'reversed'].flatMap((status, i) => [
      invoice(`o${i}`, status, { supplier_invoice: { status } }),
      invoice(`w${i}`, status, { supplier_invoice: { status }, ...waiting }),
      invoice(`l${i}`, status, { supplier_invoice: { status }, ...lost }),
    ])
    expect(await told([...orders, invoice('o9', 'Bygg AB', { supplier_invoice: { status: 'overdue' } })])).toEqual([['day_passed', ['Bygg AB']]])
  })

  it('leaves out a salary nobody has signed to the end that the bank shows has left another way, and tells a signed one of it all the same', async () => {
    const debits = [debit('tx-1', 28291, '2026-12-22', { cash_account_id: 'acct-2' })]
    const later = { requested_execution_date: '2027-01-05' }
    for (const day of [{}, later]) expect(await told([salary('o1', 'Anna', { status: 'awaiting_second_signer', ...day })], { debits })).toEqual([])
    expect(await told([salary('o1', 'Anna', { status: 'submitted', outcome_unknown_at: '2026-12-24T08:00:00Z', ...later })], { debits })).toEqual([])
    expect(await told([salary('o1', 'Anna', { provider_status_at: '2026-12-17T12:00:00Z', ...later })], { debits })).toEqual([['no_answer', ['Anna']]])
    expect(await told([salary('o1', 'Anna')], { debits })).toEqual([['day_passed', ['Anna']]])
  })
})

describe('listUnheardPayments: when the bank row answers', () => {
  const ANNA_TOLD = [['day_passed', ['Anna']]]

  it('takes a payment for paid when its own debit stands among the bank rows', async () => {
    const orders = [salary('o1', 'Anna')]
    for (const date of ['2026-12-22', '2026-12-23', '2026-12-26']) expect(await told(orders, { debits: [debit('tx-1', 28291, date)] })).toEqual([])
    expect(await told(orders, { debits: [debit('tx-1', 28291, '2026-12-23', { cash_account_id: null })] })).toEqual([])
    // On the payment day too, of one the bank does not answer about.
    const today = [salary('o1', 'Anna', { requested_execution_date: '2026-12-24', provider_status_at: '2026-12-17T10:00:00Z' })]
    expect(await told(today)).toEqual([['no_answer', ['Anna']]])
    expect(await told(today, { debits: [debit('tx-1', 28291, '2026-12-24')] })).toEqual([])
  })

  it('takes a row that carries the payment\'s own id for its debit, whatever its day and whatever a person has made of it', async () => {
    const named = (overrides: Row = {}) => [debit('tx-1', 28291, '2026-12-29', { end_to_end_id: ' acco1 ', ...overrides })]
    for (const made of [{}, { is_ignored: true }, { is_business: false }]) expect(await told([salary('o1', 'Anna')], { debits: named(made) })).toEqual([])
    expect(await told([salary('o1', 'Anna')], { debits: named(), booked: { 'tx-1': { account: '5410' } } })).toEqual([])
  })

  it('does not take another debit for it', async () => {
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
    for (const one of others) expect(await told([salary('o1', 'Anna')], { debits: [one] })).toEqual(ANNA_TOLD)
    // A person has said that it did not pay this invoice, or another one.
    const turnedDown = (invoiceId: string) => told([invoice('o1', 'Acme')], { debits: [debit('tx-1', 28291, '2026-12-23')], turnedDown: { 'tx-1': invoiceId } })
    expect(await turnedDown('inv-o1')).toEqual([['day_passed', ['Acme']]])
    expect(await turnedDown('inv-9')).toEqual([])
  })

  it('takes a booked row for its debit when it is booked as what it pays, and none that is booked as something else', async () => {
    const debits = [debit('tx-1', 28291, '2026-12-23')]
    const onRun = { entry: 'entry-run', account: '7210' }
    const on = (account: string) => ({ account })
    const cases: { order: Row; own: (Booked | Booked[])[]; not?: Booked[] }[] = [
      { order: salary('o1', 'Anna'), own: [onRun], not: [on('7210'), on('2820')] },
      { order: salary('o1', 'Anna', { run: [{ salary_entry_id: 'entry-run' }] }), own: [onRun] },
      { order: salary('o1', 'Anna', { run: { salary_entry_id: null } }), own: [], not: [onRun] },
      { order: invoice('o1', 'Acme'), own: [on('2440'), on('2890'), [on('2440'), on('6570')]], not: [on('5410'), on('1630'), on('2650')] },
      { order: tax('o1'), own: [on('1630'), on('2012'), on('2510')], not: [on('1940'), on('2890')] },
      { order: other('expense_payout', 'o1', 'Bertil'), own: [on('2820'), on('2893')], not: [on('5410'), on('2440')] },
      { order: other('manual', 'o1', 'Bygg AB', { counter_account: '1685' }), own: [on('1685')], not: [on('5410')] },
      // Every verifikat here credits 1930: what it credits is where the money left.
      { order: other('manual', 'o1', 'Bygg AB', { counter_account: '1930' }), own: [], not: [on('1940')] },
      // Nobody has said what it is for, so nothing speaks against the booking.
      { order: other('manual', 'o1', 'Bygg AB'), own: [on('5410')] },
    ]
    for (const { order, own, not = [] } of cases) {
      for (const booking of own) expect(await told([order], { debits, booked: { 'tx-1': booking } })).toEqual([])
      for (const booking of not) expect(await told([order], { debits, booked: { 'tx-1': booking } })).toEqual([['day_passed', [order.payee_name]]])
    }
    // Matched to its own invoice, and booked straight on the cost, as with the cash method.
    const matched = { debits: [debit('tx-1', 28291, '2026-12-23', { supplier_invoice_id: 'inv-o1' })], booked: { 'tx-1': on('5410') } }
    expect(await told([invoice('o1', 'Acme')], matched)).toEqual([])
  })

  it('takes no payment for paid by a row that may be the debit of another of the same amount', async () => {
    const [anna, bertil] = [salary('o1', 'Anna'), salary('o2', 'Bertil')]
    const one = [debit('tx-1', 28291, '2026-12-23')]
    const two = [...one, debit('tx-2', 28291, '2026-12-23')]
    expect(await told([anna, bertil], { debits: one })).toEqual([['day_passed', ['Anna', 'Bertil']]])
    expect(await told([anna, bertil], { debits: two })).toEqual([])
    for (const overrides of [
      // The bank has paid this one, and its debit names it too poorly to be linked.
      { status: 'executed' },
      { status: 'executed', requested_execution_date: '2026-12-24' },
      { status: 'executed', requested_execution_date: '2026-12-20' },
      // This one is on its way today, and leaves the same account.
      { requested_execution_date: '2026-12-24' },
    ]) {
      expect(await told([anna, salary('o2', 'Bertil', overrides)], { debits: one })).toEqual(ANNA_TOLD)
      expect(await told([anna, salary('o2', 'Bertil', overrides)], { debits: two })).toEqual([])
    }
    // The bank paid this one four days before, and one row may be of either.
    const before = salary('o2', 'Bertil', { status: 'executed', requested_execution_date: '2026-12-19' })
    const between = debit('tx-1', 28291, '2026-12-22')
    expect(await told([anna, before], { debits: [between] })).toEqual(ANNA_TOLD)
    expect(await told([anna, before], { debits: [between, debit('tx-2', 28291, '2026-12-18')] })).toEqual([])
    // The row is known to be the other's, or the one beside it is.
    for (const day of ['2026-12-23', '2026-12-10']) {
      expect(await told([anna, salary('o2', 'Bertil', { status: 'executed', matched_transaction_id: 'tx-1', requested_execution_date: day })], { debits: one })).toEqual(ANNA_TOLD)
    }
    expect(await told([anna, salary('o2', 'Bertil', { status: 'executed', matched_transaction_id: 'tx-2' })], { debits: two })).toEqual([])
    // One nobody has signed pays nothing, and one for another day has other rows.
    for (const overrides of [{ status: 'submitted' }, { requested_execution_date: '2027-01-25' }, { status: 'executed', requested_execution_date: '2026-11-25' }]) {
      expect(await told([anna, salary('o2', 'Bertil', overrides)], { debits: one })).toEqual([])
    }
  })

  it('tells only those the rows are too few for, whichever is read first', async () => {
    const on = (id: string, payee: string, day: string) => invoice(id, payee, { requested_execution_date: `2026-12-${day}` })
    const row = (id: string, day: string) => debit(id, 28291, `2026-12-${day}`)
    const later = new Date('2026-12-30T09:00:00Z')
    const both = async (orders: Row[], debits: Row[]) => {
      const answers = [await told(orders, { debits }, later), await told(orders.map(({ id }, i) => ({ ...orders.at(-1 - i)!, id })), { debits }, later)]
      expect(answers[1]).toEqual(answers[0])
      return answers[0]
    }
    // Acme and Bygg can both have the row of the 23rd, Cykel has the later one to itself.
    expect(await both([on('o1', 'Acme', '23'), on('o2', 'Bygg AB', '23'), on('o3', 'Cykel AB', '28')], [row('tx-1', '23'), row('tx-2', '28')])).toEqual([['day_passed', ['Acme', 'Bygg AB']]])
    // Acme can have either row and Bygg the first alone, so there is one for each.
    expect(await both([on('o1', 'Acme', '23'), on('o2', 'Bygg AB', '24')], [row('tx-1', '23'), row('tx-2', '22')])).toEqual([])
    // A third can have the row the first two are too many for, and one of its own.
    expect(await both([on('o1', 'Acme', '23'), on('o2', 'Bygg AB', '23'), on('o3', 'Cykel AB', '24')], [row('tx-1', '23'), row('tx-2', '27')])).toEqual([['day_passed', ['Acme', 'Bygg AB']]])
  })

  it('takes no salary for paid by a row that may be the pay of a colleague who is paid some other way', async () => {
    const pay = (id: string, overrides: Row = {}): Row => ({ id: `pay-${id}`, company_id: COMPANY, salary_run_id: 'run-1', employee_id: `emp-${id}`, net_salary: 28291, ...overrides })
    const one = [debit('tx-1', 28291, '2026-12-23')]
    const two = [...one, debit('tx-2', 28291, '2026-12-23')]
    // Anna has the payment, Bertil has none here.
    const pays = [pay('o1'), pay('o2')]
    expect(await told([salary('o1', 'Anna')], { debits: one, pays })).toEqual(ANNA_TOLD)
    expect(await told([salary('o1', 'Anna')], { debits: two, pays })).toEqual([])
    // His payment ended unpaid, or the bank has paid it: it is counted once either way.
    expect(await told([salary('o1', 'Anna'), salary('o2', 'Bertil', { status: 'rejected' })], { debits: one, pays })).toEqual(ANNA_TOLD)
    expect(await told([salary('o1', 'Anna'), salary('o2', 'Bertil', { status: 'executed' })], { debits: two, pays })).toEqual([])
    for (const elsewhere of [{ net_salary: 28000 }, { salary_run_id: 'run-0' }, { company_id: 'company-2' }]) {
      expect(await told([salary('o1', 'Anna')], { debits: one, pays: [pay('o1'), pay('o2', elsewhere)] })).toEqual([])
    }
    // A colleague's row is of the colleague's own pay, and never one that carries the payment's id.
    const cecilia = salary('o3', 'Cecilia', { amount: 20000 })
    expect(await told([salary('o1', 'Anna'), cecilia], { debits: [...one, debit('tx-3', 20000, '2026-12-23')], pays: [...pays.slice(0, 1), pay('o2', { net_salary: 20000 }), pay('o3', { net_salary: 20000 })] })).toEqual([
      ['day_passed', ['Cecilia']],
    ])
    const id = `ACC${'0123456789abcdef'.repeat(2)}`
    expect(await told([salary('o1', 'Anna', { end_to_end_id: id })], { debits: [debit('tx-1', 28291, '2026-12-23', { end_to_end_id: id })], pays })).toEqual([])
  })

  it('takes no payment for paid when the money may have come back, until a person has booked what came in', async () => {
    const left = debit('tx-1', 28291, '2026-12-23')
    const cameIn = (overrides: Row = {}) => debit('tx-2', -28291, '2026-12-24', overrides)
    const orders = [salary('o1', 'Anna')]
    expect(await told(orders, { debits: [left, cameIn()] })).toEqual(ANNA_TOLD)
    expect(await told(orders, { debits: [{ ...left, end_to_end_id: 'ACCo1' }, cameIn({ date: '2026-12-23' })] })).toEqual(ANNA_TOLD)
    expect(await told(orders, { debits: [left, cameIn()], booked: { 'tx-2': { account: '1940' } } })).toEqual([])
    // Before it left, on another account, set aside, or paid by a customer or back by a supplier.
    for (const overrides of [{ date: '2026-12-22' }, { cash_account_id: 'acct-2' }, { is_ignored: true }, { is_business: false }, { invoice_id: 'inv-1' }, { supplier_invoice_id: 'inv-9' }]) {
      expect(await told(orders, { debits: [left, cameIn(overrides)] })).toEqual([])
    }
    // Only one of its own amount is in doubt.
    const cecilia = salary('o3', 'Cecilia', { amount: 20000 })
    expect(await told([...orders, cecilia], { debits: [left, debit('tx-3', 20000, '2026-12-23'), cameIn({ amount: 20000 })] })).toEqual([['day_passed', ['Cecilia']]])
    // Whose it was, nobody can say: another's whose debit stands there, or is known.
    const bertils = debit('tx-3', 28291, '2026-12-23')
    expect(await told([...orders, salary('o2', 'Bertil')], { debits: [left, bertils, cameIn()] })).toEqual([['day_passed', ['Anna', 'Bertil']]])
    expect(await told([...orders, salary('o2', 'Bertil', { status: 'executed', matched_transaction_id: 'tx-3' })], { debits: [left, bertils, cameIn()] })).toEqual(ANNA_TOLD)
  })

  it('tells the payments rather than takes them for paid when there are more than it looks into', async () => {
    const many = (count: number, of: (i: number) => Row) => Array.from({ length: count }, (_, i) => salary(`m${i}`, 'Bertil', of(i)))
    const each = many(500, (i) => ({ amount: 1000 + i }))
    const rows = [salary('o1', 'Anna'), ...each].map(({ id, amount }) => debit(`tx-${id}`, amount as number, '2026-12-23'))
    expect(await told(each, { debits: rows })).toEqual([])
    expect((await told([salary('o1', 'Anna'), ...each], { debits: rows })).map(([, payees]) => payees.length)).toEqual([501])

    // Among more rows or payments of the amount than are read, one may speak against it.
    const debits = [debit('tx-1', 28291, '2026-12-23')]
    const before = (count: number) => Array.from({ length: count }, (_, i) => debit(`tx-before-${i}`, -28291, '2026-12-22'))
    expect(await told([salary('o1', 'Anna')], { debits: [...debits, ...before(1998)] })).toEqual([])
    expect(await told([salary('o1', 'Anna')], { debits: [...debits, ...before(1999)] })).toEqual(ANNA_TOLD)
    const abroad = (count: number) => many(count, () => ({ status: 'executed', currency: 'EUR', fx_total_amount: 300000 }))
    expect(await told([salary('o1', 'Anna'), ...abroad(1999)], { debits })).toEqual([])
    expect(await told([salary('o1', 'Anna'), ...abroad(2000)], { debits })).toEqual(ANNA_TOLD)
    const pays = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `pay-${i}`, company_id: COMPANY, salary_run_id: 'run-0', employee_id: `emp-${i}`, net_salary: 28291 }))
    expect(await told([salary('o1', 'Anna')], { debits, pays: pays(1999) })).toEqual([])
    expect(await told([salary('o1', 'Anna')], { debits, pays: pays(2000) })).toEqual(ANNA_TOLD)
  })

  it('knows the account again after a reconnect, and the debit of a payment abroad by its quote', async () => {
    const reconnected = { debits: [debit('tx-1', 28291, '2026-12-23', { cash_account_id: 'acct-2' })] }
    const account = (id: string, iban: string) => ({ id, company_id: COMPANY, iban, currency: 'SEK' })
    const [first, again] = ['SE4550000000058398257466', 'SE0000000000000000000001']
    expect(await told([salary('o1', 'Anna')], { ...reconnected, accounts: [account('acct-1', first), account('acct-2', first)] })).toEqual([])
    expect(await told([salary('o1', 'Anna')], { ...reconnected, accounts: [account('acct-1', first), account('acct-2', again)] })).toEqual(ANNA_TOLD)

    const quoted = (id: string, payee: string, overrides: Row = {}) => invoice(id, payee, { amount: 100, currency: 'EUR', fx_total_amount: 1163.5, debtor_snapshot: { currency: 'SEK' }, ...overrides })
    const debits = [debit('tx-1', 1163.5, '2026-12-23')]
    expect(await told([quoted('o1', 'Acme GmbH')], { debits: [debit('tx-1', 100, '2026-12-23', { currency: 'EUR' })] })).toEqual([['day_passed', ['Acme GmbH']]])
    expect(await told([quoted('o1', 'Acme GmbH')], { debits })).toEqual([])
    // Nor is it taken for paid by a row that may be of another the bank has paid under a quote.
    expect(await told([quoted('o1', 'Acme GmbH'), quoted('o2', 'Zinc GmbH', { status: 'executed', amount: 101 })], { debits })).toEqual([['day_passed', ['Acme GmbH']]])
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

    // One whose day has passed asks the bank rows, and whose they are only when there is one.
    const passed = async (debits: Row[]) => {
      const db = books([salary('o1', 'Anna')], { debits })
      await listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)
      return db.tables()
    }
    expect(await passed([debit('tx-1', 500, '2026-12-23')])).toEqual(['payment_orders', 'transactions'])
    expect(await passed([debit('tx-1', 28291, '2026-12-23')])).toEqual(['payment_orders', 'transactions', 'payment_orders', 'payment_orders', 'salary_run_employees', 'bank_row_anchors'])
  })

  it('reads the company\'s own books alone', async () => {
    const waiting = invoice('o2', 'Acme', { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' })
    const orders = [salary('o1', 'Anna'), invoice('o3', 'Bygg AB'), waiting]
    const db = books(orders, { debits: [debit('tx-1', 28291, '2026-12-23')], booked: { 'tx-1': { account: '2440' } } })
    await listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)
    const tables = ['payment_orders', 'transactions', 'salary_run_employees', 'bank_row_anchors', 'journal_entries', 'payment_match_log', 'payment_order_events']
    expect(new Set(db.tables())).toEqual(new Set(tables))
    for (const table of tables) {
      expect(db.findCalls(table, 'eq').filter(([column, id]) => column === 'company_id' && id === COMPANY)).toHaveLength(db.findCalls(table, 'select').length)
    }
  })

  it('throws a failed read, for the worklist to soft-fail', async () => {
    const failed = { data: null, error: { message: 'boom' } }
    const anna = { data: [salary('o1', 'Anna')] }
    const rest = {
      transactions: { data: [debit('tx-1', 28291, '2026-12-23')] },
      salary_run_employees: { data: [] },
      bank_row_anchors: { data: [{ transaction_id: 'tx-1', journal_entry_id: 'entry-1' }] },
      journal_entries: { data: [] },
    }
    const unread = [
      createTableMockSupabase({ payment_orders: failed }),
      createTableMockSupabase({ payment_orders: { data: [salary('o1', 'Anna', { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' })] }, payment_order_events: failed }),
      ...Object.keys(rest).map((table) => createTableMockSupabase({ payment_orders: anna, ...rest, [table]: failed })),
      // The payments the bank has confirmed, and the one the row is linked to.
      ...['executed', 'matched_transaction_id'].map((asked) =>
        createTableMockSupabase({ ...rest, payment_orders: (chain) => (chain.some(({ args }) => args.includes(asked)) ? failed : anna) }),
      ),
    ]
    for (const db of unread) await expect(listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)).rejects.toMatchObject({ message: 'boom' })
  })
})
