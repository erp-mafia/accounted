import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, daysBetweenIso } from '@/lib/dates/iso'
import { createRowsMockSupabase, makeTransaction } from '@/tests/helpers'
import type { Transaction } from '@/types'
import { COMPANY, order } from '@/lib/payments/orders/__tests__/fixtures'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { listPaymentsPaidTwice, listRowsToProposeNothingFor } from '../paid-twice'

const DAY = '2026-12-22'
const NET = 25140.25

type Order = PaymentOrderRow & { claims?: { expense_claim_id: string }[] }

/** A payment the bank carried out on DAY. */
const paid = (id: string, overrides: Partial<Order> = {}): Order => ({
  ...order(id, {
    status: 'executed',
    provider_payment_id: `pay-${id}`,
    provider_status: 'ACSC',
    signed_at: '2026-12-21T08:00:00Z',
    requested_execution_date: DAY,
    created_at: '2026-12-21T07:55:00Z',
  }),
  claims: [],
  ...overrides,
})

/** The same payment made earlier and cancelled here, while the bank only said that it had received it. */
const cancelled = (again: Order, overrides: Partial<Order> = {}): Order => ({
  ...again,
  id: `${again.id}-first`,
  status: 'cancelled',
  provider_payment_id: `pay-${again.id}-first`,
  provider_status: 'RCVD',
  end_to_end_id: `ACC${again.id}-first`,
  signed_at: null,
  matched_transaction_id: null,
  cancelled_by: 'support',
  created_at: '2026-12-18T11:04:00Z',
  ...overrides,
})

const salary = (employee: string, overrides: Partial<Order> = {}): Order =>
  paid(`salary-${employee}`, {
    purpose: 'salary',
    supplier_invoice_id: null,
    salary_run_id: 'run-december',
    employee_id: employee,
    amount: NET,
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_clearing: '8327',
    payee_account: `90123456${employee.length}${employee.charCodeAt(0)}`,
    payee_name: `${employee} Lindqvist`,
    reference_type: 'message',
    reference: 'Lön 2026-12',
    ...overrides,
  })

const on = (day: string) => ({ date: day, value_date: day })
const says = (text: string) => ({ description: text, original_description: text })

/** What a bank that names nobody writes of a salary: the message of the run. */
const debit = (id: string, overrides: Partial<Transaction> = {}): Transaction =>
  makeTransaction({
    id,
    company_id: COMPANY,
    ...on(DAY),
    amount: -NET,
    currency: 'SEK',
    ...says('Lön 2026-12 000123456'),
    reference: 'Lön 2026-12',
    counterparty_iban: null,
    counterparty_account: null,
    end_to_end_id: null,
    cash_account_id: 'acct-1',
    import_source: 'open_payments',
    journal_entry_id: null,
    ...overrides,
  })

interface Books {
  orders: Order[]
  rows: Transaction[]
  /** Rows a person has booked, each by the accounts its verifikat debits. */
  booked?: Record<string, readonly string[]>
  /** Who the December run pays, by net pay; the ones with an order by default. */
  run?: Record<string, number>
}
/**
 * Equal payments four days apart, each leaving three days late. The last is
 * cancelled here on the 18th and made again, so debits from the 11th on are
 * looked at, and the first of them is of the payment of the 9th. Were that one
 * missed, each debit would take the payment after its own and one be left over.
 */
const EVERY_FOURTH_DAY = ['2026-12-01', '2026-12-05', '2026-12-09', '2026-12-13', '2026-12-17', '2026-12-21']

/** Booked as the salary or the invoice, and as money to get back from the payee. */
const AS_PAYMENT = ['7210', '2440']
const AS_CLAIM = ['1610']

function database({ orders, rows, booked = {}, run }: Books, tables: Record<string, Record<string, unknown>[]> = {}) {
  const nets = run ?? Object.fromEntries(orders.flatMap((o) => (o.employee_id ? [[o.employee_id, Number(o.amount)]] : [])))
  return createRowsMockSupabase({
    payment_orders: orders.map((o) => ({ ...o })),
    transactions: rows.map((row) => ({ ...row })),
    open_bank_rows: rows.filter((row) => !booked[row.id] && !row.is_ignored && row.is_business !== false).map((row) => ({ ...row })),
    bank_row_anchors: Object.keys(booked).map((id) => ({ company_id: COMPANY, transaction_id: id, journal_entry_id: `entry-${id}` })),
    journal_entries: Object.entries(booked).map(([id, accounts]) => ({
      id: `entry-${id}`,
      company_id: COMPANY,
      lines: [...accounts.map((account_number) => ({ account_number, debit_amount: 100 })), { account_number: '1930', debit_amount: 0 }],
    })),
    salary_runs: [runOf('run-december')],
    salary_run_employees: Object.entries(nets).map(([employee, net]) => netOf('run-december', employee, net)),
    ...tables,
  })
}
const runOf = (id: string, overrides: Record<string, unknown> = {}) => ({ id, company_id: COMPANY, corrects_run_id: null, payment_date: DAY, ...overrides })
const netOf = (run: string, employee: string, net: number, company = COMPANY) => ({
  id: `${run}-${employee}`,
  company_id: company,
  salary_run_id: run,
  employee_id: employee,
  net_salary: net,
  tax_withheld: 7000,
  tax_withheld_override: null,
})

const list = (...books: Parameters<typeof database>) =>
  listPaymentsPaidTwice(database(...books).supabase as unknown as SupabaseClient, COMPANY)
/** Each row told: which, and who was paid twice. */
const told = async (...books: Parameters<typeof database>) => (await list(...books)).map((due) => [due.transaction_id, due.payee_name])

describe('listPaymentsPaidTwice', () => {
  const anna = salary('Anna')
  const first = cancelled(anna)
  const both = [debit('row-1'), debit('row-2')]

  it('tells of the second debit of a salary that was cancelled here, signed again and paid by the bank both times', async () => {
    expect(await list({ orders: [first, { ...anna, matched_transaction_id: 'row-1' }], rows: both })).toEqual([
      { transaction_id: 'row-2', purpose: 'salary', payee_name: 'Anna Lindqvist', amount: NET, currency: 'SEK', date: DAY },
    ])
    expect(await told({ orders: [first, { ...anna, matched_transaction_id: 'row-2' }], rows: both })).toEqual([['row-1', 'Anna Lindqvist']])
  })

  it('tells of one row while neither debit is linked to the new payment', async () => {
    expect(await told({ orders: [first, anna], rows: both })).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it.each([
    ['only one of them has left', { rows: [debit('row-1')] }],
    ['the extra row is booked as money to get back', { rows: both, booked: { 'row-2': AS_CLAIM } }],
    ['the extra row is ignored', { rows: [debit('row-1'), debit('row-2', { is_ignored: true })] }],
    ['the extra row is private', { rows: [debit('row-1'), debit('row-2', { is_business: false })] }],
    ['both are booked', { rows: both, booked: { 'row-1': AS_PAYMENT, 'row-2': AS_PAYMENT } }],
    ['the other row is of another account', { rows: [debit('row-1'), debit('row-2', { cash_account_id: 'acct-2' })] }],
    ['the other row came in with a file', { rows: [debit('row-1'), debit('row-2', { import_source: 'csv' })] }],
    ['the other row is of another week', { rows: [debit('row-1'), debit('row-2', on('2026-12-28'))] }],
    ['two others are of another week', { rows: [debit('row-1'), debit('row-2', on('2026-12-28')), debit('row-3', on('2026-12-28'))] }],
    ['a third equal one comes after the extra row was dealt with', { rows: [...both, debit('row-3')], booked: { 'row-1': AS_PAYMENT, 'row-2': AS_CLAIM } }],
    ['the salary was not paid again', { orders: [first], rows: both }],
  ])('says nothing when %s', async (_when, books) => {
    expect(await told({ orders: [first, { ...anna, matched_transaction_id: 'row-1' }], ...books })).toEqual([])
  })

  it('tells of the one that is left, whichever of the two was booked as the salary', async () => {
    for (const own of [anna, { ...anna, matched_transaction_id: 'row-1' }, { ...anna, matched_transaction_id: 'row-2' }]) {
      expect(await told({ orders: [first, own], rows: both, booked: { 'row-1': AS_PAYMENT } })).toEqual([['row-2', 'Anna Lindqvist']])
      expect(await told({ orders: [first, own], rows: both, booked: { 'row-2': AS_PAYMENT } })).toEqual([['row-1', 'Anna Lindqvist']])
    }
  })

  it.each([
    [['1510'], 0],
    [['1610'], 0],
    [['1685'], 0],
    [['2893'], 0],
    // The tax account is where a payment to it belongs, and a cost or a debt is what the payment itself is booked on.
    [['1630'], 1],
    [['2440'], 1],
    [['7210', '1610'], 1],
  ])('takes a row booked on %j for the extra one only when that is money to get back', async (accounts, count) => {
    expect(await told({ orders: [first, anna], rows: both, booked: { 'row-2': accounts } })).toHaveLength(count)
  })

  it.each(['CANC', 'RJCT'])('looks for nothing after a payment the bank itself ended (%s)', async (code) => {
    const db = database({ orders: [cancelled(anna, { provider_status: code }), anna], rows: both })

    expect(await listPaymentsPaidTwice(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual([])
    // The two reads nearly every company costs.
    expect(db.calls.filter((call) => call.method === 'select').map((call) => call.table)).toEqual(['payment_orders', 'payment_order_events'])
  })

  it('reads bank rows only for what was made again, of its amounts and from a week before it was first made', async () => {
    const read = (books: ReturnType<typeof database>) => books.calls.filter((call) => call.method === 'select').map((call) => call.table)
    const run = async (...books: Parameters<typeof database>) => {
      const db = database(...books)
      return { found: await listPaymentsPaidTwice(db.supabase as unknown as SupabaseClient, COMPANY), db }
    }
    // A colleague's salary was cancelled as well, and not made again.
    const bo = cancelled(salary('Bo', { amount: 31000 }), { created_at: '2026-12-10T08:00:00Z' })
    const raised = { ...anna, amount: 25300 }
    const told = await run({ orders: [first, raised, bo], rows: [both[0]!, debit('row-2', { amount: -25300 })] })
    const asked = (table: string) => told.db.calls.filter((call) => call.table === table && ['in', 'gte'].includes(call.method)).map((call) => call.args)
    expect(told.found).toHaveLength(1)
    expect(asked('open_bank_rows')).toEqual([['amount', [-NET, -25300]], ['date', '2026-12-11']])
    expect(asked('transactions')).toEqual(asked('open_bank_rows'))
    expect(asked('salary_runs')).toEqual([['payment_date', '2026-12-04']])
    expect(asked('salary_run_employees')).toEqual([['salary_run_id', ['run-december']]])

    const nothingOpen = await run({ orders: [first, anna], rows: both, booked: { 'row-1': AS_PAYMENT, 'row-2': AS_PAYMENT } })
    expect(nothingOpen.found).toEqual([])
    expect(read(nothingOpen.db)).toEqual(['payment_orders', 'payment_order_events', 'payment_orders', 'open_bank_rows'])
    const notMadeAgain = await run({ orders: [first, bo], rows: both })
    expect(notMadeAgain.found).toEqual([])
    expect(read(notMadeAgain.db)).toEqual(['payment_orders', 'payment_order_events', 'payment_orders'])
    const neverSent = await run({ orders: [{ ...first, provider_payment_id: null }, anna], rows: both })
    expect(neverSent.found).toEqual([])
    expect(read(neverSent.db)).toEqual(['payment_orders', 'payment_order_events'])
  })

  it('tells of a payment the bank never answered about', async () => {
    expect(await told({ orders: [cancelled(anna, { provider_status: null }), anna], rows: both })).toHaveLength(1)
  })

  it('says nothing of an order cancelled before the bank held a payment for it', async () => {
    const never = cancelled(anna, { provider_payment_id: null, provider_status: null })
    expect(await told({ orders: [never, anna], rows: both })).toEqual([])
  })

  it.each(['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed'] as const)(
    'counts the new payment while the bank holds it, whatever it has said so far (%s)',
    async (status) => {
      expect(await told({ orders: [first, { ...anna, status }], rows: both })).toHaveLength(1)
    },
  )

  it.each(['draft', 'approved', 'rejected', 'failed'] as const)('says nothing when the new payment never reached the bank or was refused (%s)', async (status) => {
    expect(await told({ orders: [first, { ...anna, status }], rows: both })).toEqual([])
  })

  it('tells of each payment made for one salary when two were cancelled and all three left', async () => {
    const orders = [first, cancelled(anna, { id: 'second', created_at: '2026-12-19T09:00:00Z' }), anna]
    expect(await told({ orders, rows: both })).toHaveLength(1)
    expect(await told({ orders, rows: [...both, debit('row-3')] })).toHaveLength(2)
    expect(await told({ orders: [first, anna], rows: [...both, debit('row-3')] })).toEqual([['row-3', 'Anna Lindqvist']])
  })

  it('counts against the payment that was made in the end, whatever day the ones cancelled before it were for', async () => {
    const orders = [first, cancelled(anna, { id: 'second', created_at: '2026-12-19T09:00:00Z', requested_execution_date: '2026-12-30' }), anna]
    expect(await told({ orders, rows: both })).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('says nothing of the one payment that left while the last one made is still to come', async () => {
    const later = { ...anna, requested_execution_date: '2026-12-28' }
    const orders = [first, cancelled(anna, { id: 'second', created_at: '2026-12-19T09:00:00Z' }), later]
    expect(await told({ orders, rows: [debit('row-1')] })).toEqual([])
    expect(await told({ orders, rows: [debit('row-1'), debit('row-2', on('2026-12-28'))] })).toEqual([['row-1', 'Anna Lindqvist']])
  })

  it('tells of one when both payments were cancelled here and both left', async () => {
    const orders = [first, cancelled(anna, { id: 'second', created_at: '2026-12-19T09:00:00Z' })]
    expect(await told({ orders, rows: both })).toEqual([['row-2', 'Anna Lindqvist']])
    expect(await told({ orders, rows: [debit('row-1')] })).toEqual([])
  })

  it('tells of every salary of a large run', async () => {
    const people = Array.from({ length: 150 }, (_, i) => salary(`Anna${i}`, { amount: 20000 + i, matched_transaction_id: `own-${i}` }))
    const rows = people.flatMap((p, i) => [debit(`own-${i}`, { amount: -Number(p.amount) }), debit(`extra-${i}`, { amount: -Number(p.amount) })])
    const found = await told({ orders: [...people.map((p) => cancelled(p)), ...people], rows })
    expect(found).toHaveLength(150)
    expect(found).toEqual(expect.arrayContaining(people.map((p, i) => [`extra-${i}`, p.payee_name])))
  })

  it('counts only what is the company\'s own', async () => {
    const other = { company_id: 'company-2' }
    expect(await told({ orders: [{ ...first, ...other }, anna], rows: both })).toEqual([])
    expect(await told({ orders: [first, { ...anna, ...other }], rows: both })).toEqual([])
    expect(await told({ orders: [first, anna], rows: [debit('row-1', other), debit('row-2')] })).toEqual([])
    expect(await told({ orders: [first, anna], rows: both }, { open_bank_rows: both.map((row) => ({ ...row, ...other })) })).toEqual([])
    const bo = netOf('run-december', 'Bo', NET, 'company-2')
    expect(await told({ orders: [first, anna], rows: both }, { salary_run_employees: [bo] })).toHaveLength(1)
    const [run, cecilia] = [runOf('run-other', other), netOf('run-other', 'Cecilia', NET)]
    expect(await told({ orders: [first, anna], rows: both }, { salary_runs: [run], salary_run_employees: [cecilia] })).toHaveLength(1)
    const books = { orders: [first, anna], rows: both, booked: { 'row-2': AS_CLAIM } }
    expect(await told(books, { bank_row_anchors: [{ ...other, transaction_id: 'row-2', journal_entry_id: 'entry-row-2' }] })).toHaveLength(1)
    expect(await told(books, { journal_entries: [{ ...other, id: 'entry-row-2', lines: [{ account_number: '1610', debit_amount: NET }] }] })).toHaveLength(1)
  })

  it.each(['payment_orders', 'payment_order_events', 'open_bank_rows', 'transactions', 'salary_runs', 'salary_run_employees', 'bank_row_anchors', 'journal_entries'])(
    'throws when %s cannot be read, for the worklist to soft-fail',
    async (table) => {
      const books = database({ orders: [first, anna], rows: both, booked: { 'row-1': AS_PAYMENT } })
      books.setTable(table, { data: null, error: { message: 'timeout' } })
      await expect(listPaymentsPaidTwice(books.supabase as unknown as SupabaseClient, COMPANY)).rejects.toMatchObject({ message: 'timeout' })
    },
  )

  it('throws when the run a correction corrects cannot be read', async () => {
    const correction = { salary_runs: [runOf('run-december', { corrects_run_id: 'run-gone' })] }
    await expect(told({ orders: [first, anna], rows: both }, correction)).rejects.toThrow('run-gone')
  })
})

describe('a payment left at the bank unsigned, whose order was then signed again', () => {
  const anna = salary('Anna')
  const rows = [debit('row-1'), debit('row-2')]
  /** What release_payment_order recorded an hour after the order was made: the payment it had then. */
  const left = (overrides: Record<string, unknown> = {}) => ({
    id: 'event-1',
    company_id: COMPANY,
    event_type: 'left_unsigned',
    payment_order_id: anna.id,
    occurred_at: '2026-12-21T08:55:00Z',
    provider_payment_id: 'pay-first',
    end_to_end_id: 'ACCfirst',
    requested_execution_date: DAY,
    cash_account_id: 'acct-1',
    // Text, as the database answers a value read out of the event's detail.
    amount: String(NET),
    fx_total_amount: null,
    ...overrides,
  })
  const toldOf = (orders: Order[], debits: Transaction[], events = [left()]) => told({ orders, rows: debits }, { payment_order_events: events })

  it('is told of when the bank carried it out as well', async () => {
    expect(await toldOf([anna], rows)).toEqual([['row-2', 'Anna Lindqvist']])
    // By the id the bank writes on each debit: the extra one is that of the payment left there.
    const byId = [debit('row-1', { end_to_end_id: anna.end_to_end_id }), debit('row-2', { end_to_end_id: 'ACCfirst' })]
    expect(await toldOf([{ ...anna, matched_transaction_id: 'row-1' }], byId)).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('is looked for on its own day, when the order was given a new one', async () => {
    const early = [debit('friday', on('2026-12-18')), debit('tuesday')]
    expect(await toldOf([anna], early, [left({ requested_execution_date: '2026-12-18' })])).toEqual([['friday', 'Anna Lindqvist']])
    expect(await toldOf([anna], early, [left()])).toEqual([])
  })

  it.each([
    ['another account', salary('Anna', { cash_account_id: 'acct-2' }), {}, [debit('row-1', { cash_account_id: 'acct-2' }), debit('row-2')]],
    [
      'another currency exchange quote',
      paid('abroad', { amount: 1000, currency: 'EUR', fx_total_amount: 11250.1 }),
      { amount: '1000.00', fx_total_amount: '11234.50' },
      [debit('row-1', { amount: -11250.1 }), debit('row-2', { amount: -11234.5 })],
    ],
    [
      'more tax in it',
      paid('tax', { purpose: 'skattekonto', supplier_invoice_id: null, amount: 15000 }),
      { amount: '10000.00' },
      [debit('row-1', { amount: -15000 }), debit('row-2', { amount: -10000 })],
    ],
  ])('is looked for as it was, when the order was signed again with %s', async (_what, again, then, debits) => {
    const event = left({ payment_order_id: again.id, ...then })
    expect(await toldOf([again], debits, [event])).toEqual([['row-2', again.payee_name]])
    expect(await toldOf([again], debits.slice(0, 1), [event])).toEqual([])
  })

  it('is told of when its order left another there after it, with more tax in it', async () => {
    const tax = paid('tax', { purpose: 'skattekonto', supplier_invoice_id: null, amount: 15000, status: 'approved' })
    const twice = [
      left({ payment_order_id: tax.id, amount: '10000.00' }),
      left({ payment_order_id: tax.id, amount: '15000.00', id: 'event-2', occurred_at: '2026-12-21T09:55:00Z', end_to_end_id: 'ACCsecond' }),
    ]
    expect(await toldOf([tax], [debit('row-1', { amount: -15000 }), debit('row-2', { amount: -10000 })], twice)).toEqual([['row-2', tax.payee_name]])
  })

  it('is told of also when another order was made in place of that one', async () => {
    const gone = { ...anna, status: 'cancelled' as const, provider_payment_id: null }
    const next = { ...anna, id: 'next', end_to_end_id: 'ACCnext', created_at: '2026-12-21T09:30:00Z' }
    expect(await toldOf([gone, next], rows)).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it.each([
    ['a transfer signed again a week later', 'manual', '2026-12-15'],
    ['a payment to the tax account signed again three weeks later', 'skattekonto', '2026-12-01'],
  ] as const)('does not hide that %s, cancelled here and made anew, was paid by the bank both times', async (_what, purpose, firstDay) => {
    const what = { purpose, supplier_invoice_id: null, amount: 4200 }
    const gone = paid('signed-again', { ...what, status: 'cancelled', provider_status: 'RCVD', signed_at: null, created_at: `${firstDay}T07:55:00Z` })
    const event = left({ payment_order_id: gone.id, amount: '4200.00', requested_execution_date: firstDay, occurred_at: `${firstDay}T08:55:00Z` })
    const debits = ['row-1', 'row-2'].map((id) => debit(id, { amount: -4200 }))
    expect(await toldOf([gone, paid('made-anew', what)], debits, [event])).toEqual([['row-2', gone.payee_name]])
  })

  it('is told of once for each that was carried out', async () => {
    const twice = [left(), left({ id: 'event-2', occurred_at: '2026-12-21T09:55:00Z', end_to_end_id: 'ACCsecond' })]
    expect(await toldOf([anna], [...rows, debit('row-3')], twice)).toHaveLength(2)
    expect(await toldOf([anna], rows, twice)).toHaveLength(1)
  })

  it('is told of though its order was let go of again and waits to be signed, or was refused before another was made', async () => {
    const twice = [left(), left({ id: 'event-2', occurred_at: '2026-12-21T09:55:00Z', end_to_end_id: 'ACCsecond' })]
    expect(await toldOf([{ ...anna, status: 'approved' }], rows, twice)).toEqual([['row-2', 'Anna Lindqvist']])

    const next = { ...anna, id: 'next', end_to_end_id: 'ACCnext', created_at: '2026-12-21T10:30:00Z' }
    expect(await toldOf([{ ...anna, status: 'rejected' }, next], rows)).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it.each([
    ['only one debit came', [anna], rows.slice(0, 1), [left()]],
    ['the order was not signed again', [{ ...anna, status: 'approved' as const }], rows, [left()]],
    ['another company let it go', [anna], rows, [left({ company_id: 'company-2' })]],
    ['the bank had cancelled it', [anna], rows, [left({ event_type: 'provider_cancelled' })]],
  ])('is not told of when %s', async (_when, orders, debits, events) => {
    expect(await toldOf(orders, debits, events)).toEqual([])
  })
})

describe('the days', () => {
  // Ordered for the Friday and cancelled; made again for the Tuesday. A debit
  // may land a day before its day and three after.
  const early = { requested_execution_date: '2026-12-18' }
  const rows = [debit('monday', on('2026-12-21')), debit('tuesday', on('2026-12-22'))]
  const anna = salary('Anna')

  it('tell of the row that is left when the new payment was linked to the first debit that came', async () => {
    const orders = [cancelled(anna, early), { ...anna, matched_transaction_id: 'monday' }]
    expect(await told({ orders, rows })).toEqual([['tuesday', 'Anna Lindqvist']])
  })

  it('give the new payment the debit closest to its own day', async () => {
    expect(await told({ orders: [cancelled(anna, early), anna], rows })).toEqual([['monday', 'Anna Lindqvist']])
    // The cancelled one was for a later day than the new one.
    const [wednesday, sooner] = [{ requested_execution_date: '2026-12-23' }, { requested_execution_date: '2026-12-21' }]
    const orders = [cancelled(anna, wednesday), { ...anna, ...sooner }]
    expect(await told({ orders, rows: [debit('a-wednesday', on('2026-12-23')), debit('tuesday', on('2026-12-22'))] })).toEqual([['a-wednesday', 'Anna Lindqvist']])
  })

  it('tell of the cancelled payment\'s debit when that is the closer one but too early to be the new one\'s', async () => {
    const orders = [cancelled(anna, { requested_execution_date: '2026-12-16' }), { ...anna, requested_execution_date: '2026-12-18' }]
    const rows = [debit('wednesday', on('2026-12-16')), debit('monday', on('2026-12-21'))]
    expect(await told({ orders, rows })).toEqual([['wednesday', 'Anna Lindqvist']])
  })

  it('tell of the second debit when it comes, however long after the first one was booked', async () => {
    const orders = [cancelled(anna, early), { ...anna, matched_transaction_id: 'tuesday' }]
    const booked = { friday: AS_PAYMENT }
    expect(await told({ orders, rows: [debit('friday', on('2026-12-18')), debit('tuesday')], booked })).toEqual([['tuesday', 'Anna Lindqvist']])
    const november = cancelled(anna, { requested_execution_date: '2026-11-24', created_at: '2026-11-23T08:00:00Z' })
    expect(await told({ orders: [november, anna], rows: [debit('friday', on('2026-11-24')), debit('tuesday')], booked })).toEqual([['tuesday', 'Anna Lindqvist']])
  })

  it('tell of a payment cancelled long before its day and made again at once, when its own day comes', async () => {
    const orders = [
      cancelled(anna, { created_at: '2026-12-01T08:00:00Z', requested_execution_date: '2026-12-30' }),
      { ...anna, requested_execution_date: '2026-12-02', matched_transaction_id: 'soon' },
    ]
    for (const day of ['2026-12-30', '2027-01-02']) {
      const rows = [debit('soon', on('2026-12-02')), debit('later', on(day))]
      expect(await told({ orders, rows, booked: { soon: AS_PAYMENT } })).toEqual([['later', 'Anna Lindqvist']])
    }
  })

  it('put the newest first', async () => {
    const bo = salary('Bo', { amount: 31000, requested_execution_date: '2026-12-23' })
    const rows = [debit('a-1'), debit('a-2'), ...['b-1', 'b-2'].map((id) => debit(id, { amount: -31000, ...on('2026-12-23') }))]
    expect(await told({ orders: [cancelled(anna), anna, cancelled(bo), bo], rows })).toEqual([['b-2', 'Bo Lindqvist'], ['a-2', 'Anna Lindqvist']])
  })

  it('tell of a payment that left later than its day, together with the one made in its place', async () => {
    // A second person can sign the first one long after its day.
    const late = cancelled(anna, { requested_execution_date: '2026-12-15', created_at: '2026-12-14T08:00:00Z' })
    expect(await told({ orders: [late, anna], rows })).toEqual([['monday', 'Anna Lindqvist']])
    expect(await told({ orders: [late, anna], rows: rows.slice(1) })).toEqual([])
    // Signed with the new one, it leaves at once, and the new one on its day.
    const between = { ...anna, requested_execution_date: '2026-12-29' }
    const days = [debit('monday', on('2026-12-21')), debit('its-day', on('2026-12-29'))]
    expect(await told({ orders: [late, between], rows: days })).toEqual([['monday', 'Anna Lindqvist']])
    expect(await told({ orders: [late, between], rows: days.slice(0, 1) })).toEqual([])
    // Every one of them was cancelled, and two left as the last one was signed.
    const [second, third] = ['19', '20'].map((day) => cancelled(anna, { id: `of-${day}`, created_at: `2026-12-${day}T09:00:00Z` }))
    expect(await told({ orders: [late, second!], rows })).toHaveLength(1)
    expect(await told({ orders: [late, second!, third!], rows })).toHaveLength(1)
    // The new one is of another amount, and is booked.
    const raised = { ...anna, amount: 25300 }
    const both = [debit('old'), debit('new', { amount: -25300 })]
    expect(await told({ orders: [late, raised], rows: both, booked: { new: AS_PAYMENT } })).toEqual([['old', 'Anna Lindqvist']])
    expect(await told({ orders: [late, raised], rows: both.slice(0, 1) })).toEqual([])
  })

  it('say nothing of a payment whose own day has not come', async () => {
    expect(await told({ orders: [cancelled(anna, { requested_execution_date: '2026-12-30' }), anna], rows })).toEqual([])
  })

  it('say nothing of a debit that comes later than the days of both payments', async () => {
    const orders = [cancelled(anna), anna]
    expect(await told({ orders, rows: [debit('row-1'), debit('row-2', on('2026-12-25'))] })).toHaveLength(1)
    expect(await told({ orders, rows: [debit('row-1'), debit('row-2', on('2026-12-26'))] })).toEqual([])
  })
})

describe('two people with the same salary on the same day', () => {
  const [anna, bo] = [salary('Anna'), salary('Bo')]
  const rows = (count: number, overrides: Partial<Transaction> = {}) => Array.from({ length: count }, (_, i) => debit(`row-${i + 1}`, overrides))

  it('are two debits of two payments, however often each was cancelled here', async () => {
    expect(await told({ orders: [cancelled(anna), anna, bo], rows: rows(2) })).toEqual([])
    expect(await told({ orders: [cancelled(anna), cancelled(bo), anna, bo], rows: rows(2) })).toEqual([])
  })

  it('are two payments also when both were cancelled and one of them is made again for a later day', async () => {
    const later = { ...bo, requested_execution_date: '2026-12-28' }
    const orders = [cancelled(anna), cancelled(bo), anna, later]
    expect(await told({ orders, rows: rows(2) })).toEqual([])
    expect(await told({ orders, rows: [...rows(2), debit('row-3', on('2026-12-28'))] })).toHaveLength(1)
  })

  it('are told of once per debit too many, by name only when one of them can have been paid twice', async () => {
    expect(await told({ orders: [cancelled(anna), anna, bo], rows: rows(3) })).toEqual([['row-3', 'Anna Lindqvist']])
    expect(await told({ orders: [cancelled(anna), cancelled(bo), anna, bo], rows: rows(3) })).toEqual([['row-3', null]])
    expect(await told({ orders: [cancelled(anna), cancelled(bo), anna, bo], rows: rows(4) })).toEqual([['row-3', null], ['row-4', null]])
  })

  it('are told of by no name when either can be the one paid twice, by a first payment of another amount', async () => {
    const less = { amount: 24640.25 }
    const books = { rows: [debit('less', { amount: -less.amount }), ...rows(2)], booked: { less: AS_PAYMENT } }
    expect(await told({ ...books, orders: [cancelled(anna, less), cancelled(bo, less), anna, bo] })).toEqual([['row-2', null]])
    expect(await told({ ...books, orders: [cancelled(anna, less), anna, bo] })).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('never tell of the row that is linked to a colleague\'s payment', async () => {
    const orders = [cancelled(anna), { ...anna, matched_transaction_id: 'row-1' }, { ...bo, matched_transaction_id: 'row-3' }]
    expect(await told({ orders, rows: rows(3) })).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('stay one row too many until it is dealt with, whichever of the three are booked first', async () => {
    const books = { orders: [cancelled(anna), anna, bo], rows: rows(3) }
    expect(await told({ ...books, booked: { 'row-1': AS_PAYMENT } })).toEqual([['row-3', 'Anna Lindqvist']])
    expect(await told({ ...books, booked: { 'row-3': AS_PAYMENT } })).toEqual([['row-2', 'Anna Lindqvist']])
    expect(await told({ ...books, booked: { 'row-2': AS_PAYMENT, 'row-3': AS_PAYMENT } })).toEqual([['row-1', 'Anna Lindqvist']])
    // The two that are left are the two salaries.
    expect(await told({ ...books, booked: { 'row-3': AS_CLAIM } })).toEqual([])
    const twice = { orders: [cancelled(anna), cancelled(bo), anna, bo], rows: rows(4) }
    expect(await told({ ...twice, booked: { 'row-3': AS_PAYMENT, 'row-4': AS_PAYMENT } })).toEqual([['row-1', null], ['row-2', null]])
    expect(await told({ ...twice, booked: { 'row-3': AS_PAYMENT, 'row-4': AS_CLAIM } })).toHaveLength(1)
  })

  it('tell of a row of the day the salary was paid twice, not of the colleague\'s the day after', async () => {
    const later = { ...bo, requested_execution_date: '2026-12-23' }
    const days = [debit('row-1'), debit('row-2'), debit('row-3', on('2026-12-23'))]
    expect(await told({ orders: [cancelled(anna), anna, later], rows: days })).toEqual([['row-2', 'Anna Lindqvist']])
    expect(await told({ orders: [cancelled(anna), { ...anna, matched_transaction_id: 'row-2' }, later], rows: days })).toEqual([['row-1', 'Anna Lindqvist']])
  })

  it('count the colleague whose own first payment was cancelled and never made again', async () => {
    expect(await told({ orders: [cancelled(anna), anna, cancelled(bo)], rows: rows(2) })).toEqual([])
    // That colleague cannot have been paid twice, so the third row is Anna's.
    expect(await told({ orders: [cancelled(anna), anna, cancelled(bo)], rows: rows(3) })).toEqual([['row-3', 'Anna Lindqvist']])
    expect(await told({ orders: [cancelled(anna), anna, cancelled(bo), cancelled(bo, { id: 'bo-2', created_at: '2026-12-19T09:00:00Z' })], rows: rows(2) })).toEqual([])
  })

  it('count the colleague the company pays some other way', async () => {
    const run = { Anna: NET, Bo: NET, Cecilia: 31000 }
    expect(await told({ orders: [cancelled(anna), anna], rows: rows(2), run })).toEqual([])
    expect(await told({ orders: [cancelled(anna), anna], rows: rows(3), run })).toEqual([['row-3', 'Anna Lindqvist']])
    // In a run of its own as well, paid the same week.
    const own = (day: string) => ({
      salary_runs: [runOf('run-december'), runOf('run-bo', { payment_date: day })],
      salary_run_employees: [netOf('run-december', 'Anna', NET), netOf('run-bo', 'Bo', NET)],
    })
    for (const payday of ['2026-12-15', '2026-12-23', '2026-12-29']) {
      expect(await told({ orders: [cancelled(anna), anna], rows: rows(2) }, own(payday))).toEqual([])
    }
    expect(await told({ orders: [cancelled(anna), anna, bo], rows: rows(3) }, own('2026-12-23'))).toEqual([])
    expect(await told({ orders: [cancelled(anna), anna], rows: rows(2) }, own('2026-12-30'))).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('count the colleague paid some other way just before the first debit looked at', async () => {
    const orders = EVERY_FOURTH_DAY.map((day, i) => salary(`P${i}`, { salary_run_id: `run-${i}`, requested_execution_date: day }))
    const tables = {
      salary_runs: EVERY_FOURTH_DAY.map((day, i) => runOf(`run-${i}`, { payment_date: day })),
      salary_run_employees: orders.map((o, i) => netOf(`run-${i}`, o.employee_id!, NET)),
    }
    const rows = EVERY_FOURTH_DAY.map((day, i) => debit(`row-${i}`, on(addDaysIso(day, 3))))
    expect(await told({ orders: [cancelled(orders.at(-1)!), ...orders.slice(1)], rows }, tables)).toEqual([])
  })

  it('are not one person\'s salary of two months', async () => {
    const first = salary('Anna', { id: 'november', salary_run_id: 'run-november', requested_execution_date: '2026-11-24' })
    const november = cancelled(first, { created_at: '2026-11-23T08:00:00Z' })
    expect(await told({ orders: [november, anna], rows: [debit('november', on('2026-11-24')), debit('december')] })).toEqual([])
  })

  it('do not count the colleague of another month', async () => {
    const november = cancelled(salary('Cecilia', { salary_run_id: 'run-november', amount: 31000, requested_execution_date: '2026-11-24' }))
    const tables = {
      salary_runs: [runOf('run-december'), runOf('run-november', { payment_date: '2026-11-24' })],
      salary_run_employees: [netOf('run-december', 'Anna', NET), netOf('run-november', 'Bo', NET), netOf('run-november', 'Cecilia', 31000)],
    }
    expect(await told({ orders: [cancelled(anna), anna, november], rows: rows(2) }, tables)).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('count what a correction may pay a colleague: the difference, or the whole salary when the run before it was never paid', async () => {
    const raised = salary('Anna', { amount: 500 })
    const tables = {
      salary_runs: [runOf('run-december', { corrects_run_id: 'run-wrong' }), runOf('run-wrong')],
      salary_run_employees: ['Anna', 'Bo'].flatMap((name, i) => [netOf('run-december', name, 25500 + i * 4000), netOf('run-wrong', name, 25000 + i * 4000)]),
    }
    expect(await told({ orders: [cancelled(raised), raised], rows: rows(2, { amount: -500 }) }, tables)).toEqual([])
    expect(await told({ orders: [cancelled(raised), raised], rows: rows(3, { amount: -500 }) }, tables)).toEqual([['row-3', 'Anna Lindqvist']])
    const whole = salary('Anna', { amount: 29500 })
    expect(await told({ orders: [cancelled(whole), whole], rows: rows(2, { amount: -29500 }) }, tables)).toEqual([])
    // One of the two, never both: of a double payment of each amount, one is still one too many.
    const cecilia = salary('Cecilia', { amount: 29500 })
    const both = [...rows(2, { amount: -500 }), debit('whole-1', { amount: -29500 }), debit('whole-2', { amount: -29500 })]
    expect(await told({ orders: [cancelled(raised), raised, cancelled(cecilia), cecilia], rows: both }, tables)).toHaveLength(1)
    // Once somebody has said that the colleague had got nothing, it is one amount.
    const payment_order_events = [{ payment_order_id: null, company_id: raised.company_id, event_type: 'earlier_pay_answered', detail: { salary_run_id: 'run-december', employee_id: 'Bo', amount: 0 }, 'detail->>salary_run_id': 'run-december', occurred_at: '2026-12-21T08:00:00Z' }]
    expect(await told({ orders: [cancelled(raised), raised], rows: rows(2, { amount: -500 }) }, { ...tables, payment_order_events })).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('count a colleague\'s salary once when a correction may pay it instead of the run before it', async () => {
    const earlier = salary('Anna', { salary_run_id: 'run-wrong' })
    const tables = {
      salary_runs: [runOf('run-december', { corrects_run_id: 'run-wrong' }), runOf('run-wrong')],
      salary_run_employees: ['Anna', 'Bo'].flatMap((name) => [netOf('run-december', name, NET), netOf('run-wrong', name, NET)]),
    }
    expect(await told({ orders: [cancelled(earlier), earlier], rows: rows(2) }, tables)).toEqual([])
    expect(await told({ orders: [cancelled(earlier), earlier], rows: rows(3) }, tables)).toEqual([['row-3', 'Anna Lindqvist']])
  })

  it('are told apart where the bank names the payee, a shared surname too', async () => {
    const named = (id: string, name: string) => debit(id, says(`LÖN 2026-12 ${name}`))
    const orders = [cancelled(anna), { ...anna, matched_transaction_id: 'anna-1' }]
    const run = { Anna: NET, Bo: NET }

    expect(await told({ orders, rows: [named('anna-1', 'ANNA LINDQVIST'), named('anna-2', 'ANNA LINDQVIST')], run })).toEqual([['anna-2', 'Anna Lindqvist']])
    expect(await told({ orders, rows: [named('anna-1', 'ANNA LINDQVIST'), named('bo-1', 'BO LINDQVIST')], run })).toEqual([])
    const rows = [named('anna-1', 'ANNA LINDQVIST'), named('anna-2', 'ANNA LINDQVIST'), named('bo-1', 'BO LINDQVIST')]
    expect(await told({ orders: [cancelled(anna), anna, bo], rows })).toEqual([['anna-2', 'Anna Lindqvist']])
    expect(await told({ orders: [cancelled(anna), anna, bo], rows: rows.slice(1) })).toEqual([])
  })

  it.each([
    ['name', { Anna: 'ANNA LINDQVIST', Bo: 'BO LINDQVIST', others: ['CECILIA EK', 'DAVID BERG'] }],
    ['account', { Anna: `Banken konto 8327 90 ${anna.payee_account!.slice(2)}`, Bo: `Banken konto 8327${bo.payee_account}`, others: ['Banken konto 8327 11 22334', 'Banken konto 8327 11 22335'] }],
  ])('are told apart by the payee a bank writes beside the message (%s)', async (_as, payee) => {
    const to = (id: string, name: string) => debit(id, { merchant_name: name })
    const orders = [cancelled(anna), anna]
    const rows = [to('row-1', payee.Anna), to('row-2', payee.Anna)]
    expect(await told({ orders, rows, run: { Anna: NET, Bo: NET } })).toEqual([['row-2', 'Anna Lindqvist']])
    expect(await told({ orders: [...orders, bo], rows: [...rows, to('row-3', payee.Bo)] })).toEqual([['row-2', 'Anna Lindqvist']])
    expect(await told({ orders, rows: payee.others.map((name, i) => to(`row-${i}`, name)) })).toEqual([])
  })

  it('are not told apart by a surname they share', async () => {
    const rows = ['row-1', 'row-2'].map((id) => debit(id, says('LINDQVIST')))
    expect(await told({ orders: [cancelled(anna), anna], rows, run: { Anna: NET, Bo: NET } })).toEqual([])
    expect(await told({ orders: [cancelled(anna), anna], rows })).toEqual([['row-2', 'Anna Lindqvist']])
  })

  it('count what the colleague gets after a tax withheld by hand', async () => {
    const raised = { ...netOf('run-december', 'Bo', NET - 1000), tax_withheld: 7000, tax_withheld_override: 6000 }
    expect(await told({ orders: [cancelled(anna), anna], rows: rows(2) }, { salary_run_employees: [raised] })).toEqual([])
  })
})

describe('every kind of payment', () => {
  /** A debit whose text the bank writes itself, naming no message of ours. */
  const row = (id: string, amount: number, text: string, overrides: Partial<Transaction> = {}) =>
    debit(id, { amount: -amount, ...says(text), reference: null, ...overrides })

  // order(): 737,50 to bankgiro 5050-1055.
  const invoice = paid('invoice')
  const GIRO = 'DEROME BYGG BG 0000050501055'

  it('tells of a supplier invoice paid twice, whether the bank names the supplier or nobody', async () => {
    const orders = [cancelled(invoice), invoice]
    expect(await told({ orders, rows: [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)] })).toEqual([['row-2', 'Derome Bygg AB']])
    // The bank's own running number is no difference.
    expect(await told({ orders, rows: [row('row-1', 737.5, 'BETALNING 4711'), row('row-2', 737.5, 'BETALNING 4712')] })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('tells of the second debit of an invoice the first one is settled by', async () => {
    const settled = { ...invoice, matched_transaction_id: 'row-1', supplier_invoice_payment_id: 'payment-1' }
    const rows = [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)]
    expect(await told({ orders: [cancelled(invoice), settled], rows, booked: { 'row-1': AS_PAYMENT } })).toEqual([['row-2', 'Derome Bygg AB']])
    expect(await told({ orders: [cancelled(invoice), settled], rows: [rows[0]!], booked: { 'row-1': AS_PAYMENT } })).toEqual([])
  })

  it('tells of a row of the invoice\'s own day, not of the next invoice\'s', async () => {
    const monday = paid('invoice-2', { requested_execution_date: '2026-12-25' })
    const rows = [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO), row('row-3', 737.5, GIRO, on('2026-12-25'))]
    expect(await told({ orders: [cancelled(invoice), invoice, monday], rows })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('counts the invoice paid just before the first debit looked at', async () => {
    const orders = EVERY_FOURTH_DAY.map((day, i) => paid(`invoice-${i}`, { requested_execution_date: day }))
    const rows = EVERY_FOURTH_DAY.map((day, i) => row(`row-${i}`, 737.5, GIRO, on(addDaysIso(day, 3))))
    expect(await told({ orders: [cancelled(orders.at(-1)!), ...orders], rows })).toEqual([])
    expect(await told({ orders: [cancelled(orders.at(-1)!), ...orders], rows: [...rows, row('row-6', 737.5, GIRO)] })).toHaveLength(1)
  })

  it.each([GIRO, 'BETALNING'])('leaves out another purchase of the same amount, which the bank writes otherwise than %j', async (text) => {
    const orders = [cancelled(invoice), { ...invoice, matched_transaction_id: 'row-1' }]
    expect(await told({ orders, rows: [row('row-1', 737.5, text), row('row-2', 737.5, 'KORTKÖP CIRCLE K')] })).toEqual([])
  })

  it('leaves out a payment to another giro where the bank writes nothing but the number', async () => {
    const orders = [cancelled(invoice), { ...invoice, matched_transaction_id: 'row-1' }]
    expect(await told({ orders, rows: [row('row-1', 737.5, '50501055'), row('row-2', 737.5, '52189351')] })).toEqual([])
    expect(await told({ orders, rows: [row('row-1', 737.5, '50501055'), row('row-2', 737.5, '50501055')] })).toHaveLength(1)
  })

  it('counts another invoice of the same amount from the same supplier', async () => {
    const orders = [cancelled(invoice), invoice, paid('invoice-2')]
    const rows = [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)]
    expect(await told({ orders, rows })).toEqual([])
    expect(await told({ orders, rows: [...rows, row('row-3', 737.5, GIRO)] })).toEqual([['row-3', 'Derome Bygg AB']])
  })

  it.each([
    ['names the payee', GIRO],
    ['carries the reference', 'BETALNING 4400112233'],
  ])('does not count another supplier\'s invoice of the same amount where the bank %s', async (_what, text) => {
    const other = paid('invoice-2', { payee_bankgiro: '52189351', payee_name: 'Kestrel Montage AB', reference: '9911' })
    expect(await told({ orders: [cancelled(invoice), invoice, other], rows: [row('row-1', 737.5, text), row('row-2', 737.5, text)] })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('does not count another invoice whose own debit is of another day', async () => {
    const other = paid('invoice-2', { requested_execution_date: '2026-12-19', matched_transaction_id: 'saturday' })
    const rows = [row('saturday', 737.5, GIRO, on('2026-12-19')), row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)]
    expect(await told({ orders: [cancelled(invoice), invoice, other], rows })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('says nothing of an invoice that was not paid again, however alike another one is', async () => {
    expect(await told({ orders: [cancelled(invoice), paid('invoice-2')], rows: [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)] })).toEqual([])
  })

  it('tells of an invoice paid again with another amount, whichever of the two is booked', async () => {
    const first = cancelled(invoice, { amount: 750 })
    const orders = [first, { ...invoice, matched_transaction_id: 'row-2', supplier_invoice_payment_id: 'payment-1' }]
    const both = [row('row-1', 750, GIRO), row('row-2', 737.5, GIRO)]
    expect(await told({ orders, rows: both })).toEqual([['row-1', 'Derome Bygg AB']])
    expect(await told({ orders, rows: both, booked: { 'row-1': AS_PAYMENT } })).toEqual([['row-2', 'Derome Bygg AB']])
    expect(await told({ orders, rows: [row('row-1', 750, GIRO)] })).toEqual([])
    // The row of the amount that was cancelled, not another invoice's.
    const rows = [row('row-1', 750, GIRO), row('row-2', 737.5, GIRO), row('row-3', 737.5, GIRO)]
    expect(await told({ orders: [first, invoice, paid('invoice-2')], rows })).toEqual([['row-1', 'Derome Bygg AB']])
  })

  it.each<[string, Partial<Order>]>([
    ['invoice', {}],
    ['salary', { purpose: 'salary', supplier_invoice_id: null, salary_run_id: 'run-december', employee_id: 'Derome' }],
    ['utlägg', { purpose: 'expense_payout', supplier_invoice_id: null, claims: [{ expense_claim_id: 'taxi' }] }],
  ])('knows a payment made again as an ordinary transfer, and the other way round, by payee, amount and reference (%s)', async (_kind, kind) => {
    const named = { ...invoice, ...kind }
    const transfer = { ...invoice, id: 'transfer', purpose: 'manual' as const, supplier_invoice_id: null }
    const rows = [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)]
    expect(await told({ orders: [cancelled(named), transfer], rows })).toEqual([['row-2', 'Derome Bygg AB']])
    expect(await told({ orders: [cancelled(transfer), named], rows })).toEqual([['row-2', 'Derome Bygg AB']])
    expect(await told({ orders: [cancelled(named), { ...transfer, reference: '9911' }], rows })).toEqual([])
  })

  it('counts against the transfer that was made, whatever became of one ordered after it', async () => {
    const transfer = { ...invoice, purpose: 'manual' as const, supplier_invoice_id: null }
    const third = cancelled(transfer, { id: 'third', created_at: '2026-12-21T09:00:00Z', requested_execution_date: '2026-12-30' })
    const rows = [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)]
    expect(await told({ orders: [cancelled(transfer), transfer, third], rows })).toEqual([['row-2', 'Derome Bygg AB']])
    // The next of its kind is a payment of its own, before it leaves and after.
    const next = { ...third, status: 'executed' as const, requested_execution_date: '2026-12-28' }
    for (const orders of [[next, transfer, cancelled(transfer)], [cancelled(transfer), transfer, next]]) {
      expect(await told({ orders, rows })).toEqual([['row-2', 'Derome Bygg AB']])
      expect(await told({ orders, rows: [...rows, row('row-3', 737.5, GIRO, on('2026-12-28'))] })).toEqual([['row-2', 'Derome Bygg AB']])
      expect(await told({ orders, rows: [rows[0]!, row('row-3', 737.5, GIRO, on('2026-12-28'))] })).toEqual([])
    }
  })

  it('tells of a payment abroad whose two debits differ by the rate of the day', async () => {
    const abroad = paid('abroad', { currency: 'EUR', amount: 100, fx_total_amount: 1123.4, payee_name: 'Kestrel GmbH' })
    const orders = [cancelled(abroad, { fx_total_amount: 1121.15 }), abroad]
    const rows = [row('row-1', 1123.4, 'KESTREL GMBH'), row('row-2', 1121.15, 'KESTREL GMBH')]
    expect(await told({ orders, rows })).toEqual([['row-2', 'Kestrel GmbH']])
    expect(await told({ orders, rows, booked: { 'row-2': AS_PAYMENT } })).toEqual([['row-1', 'Kestrel GmbH']])
  })

  it('tells equal invoices from one supplier apart by the reference the bank writes', async () => {
    const [one, two] = [invoice.reference!, '4400998877']
    const named = (id: string, reference: string) => row(id, 737.5, `DEROME BYGG ${reference}`)
    const next = paid('invoice-2', { reference: two })
    // The other one was paid outside Accounted.
    expect(await told({ orders: [cancelled(invoice), invoice], rows: [named('row-1', one), named('row-2', two)] })).toEqual([])
    expect(await told({ orders: [cancelled(invoice), invoice, next], rows: [named('row-1', one), named('row-2', two), named('row-3', one)] })).toEqual([['row-3', 'Derome Bygg AB']])
    expect(await told({ orders: [cancelled(invoice), invoice, next], rows: [named('row-1', one), named('row-2', one)] })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('leaves out a debit that is booked on another invoice', async () => {
    const orders = [cancelled(invoice), invoice]
    const on = (id: string | null) => [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO, { supplier_invoice_id: id })]
    const booked = { 'row-2': AS_PAYMENT }
    expect(await told({ orders, rows: on('inv-other'), booked })).toEqual([])
    expect(await told({ orders, rows: on(invoice.supplier_invoice_id), booked })).toEqual([['row-1', 'Derome Bygg AB']])
    // Nor is it a transfer to the same supplier.
    const transfer = { ...invoice, purpose: 'manual' as const, supplier_invoice_id: null }
    expect(await told({ orders: [cancelled(transfer), transfer], rows: on('inv-other'), booked })).toEqual([])
    expect(await told({ orders: [cancelled(transfer), transfer], rows: on(null), booked })).toEqual([['row-1', 'Derome Bygg AB']])
  })

  it.each(['counterparty_iban', 'counterparty_account'] as const)('takes debits to two accounts (%s) for two payments, unless the bank names the payee', async (field) => {
    const orders = [cancelled(invoice), invoice]
    const to = (id: string, account: string, text: string) => row(id, 737.5, text, { [field]: account })
    const [one, other] = ['SE0050000000054910000003', 'SE4550000000058398257466']
    expect(await told({ orders, rows: [to('row-1', one, 'BETALNING'), to('row-2', other, 'BETALNING')] })).toEqual([])
    expect(await told({ orders, rows: [to('row-1', one, 'BETALNING'), to('row-2', one, 'BETALNING')] })).toEqual([['row-2', 'Derome Bygg AB']])
    expect(await told({ orders, rows: [to('row-1', one, GIRO), to('row-2', other, GIRO)] })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('says nothing of two equal purchases beside the payment', async () => {
    const shop = [row('shop-1', 737.5, 'KORTKÖP CIRCLE K'), row('shop-2', 737.5, 'KORTKÖP CIRCLE K')]
    expect(await told({ orders: [cancelled(invoice), invoice], rows: [row('row-1', 737.5, GIRO), ...shop] })).toEqual([])
  })

  it('does not take the debit of an invoice for a salary of the same amount', async () => {
    const rows = [row('row-1', 737.5, 'BETALNING'), row('row-2', 737.5, 'BETALNING')]
    expect(await told({ orders: [cancelled(invoice), invoice], rows, run: { Bo: 737.5 } })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('takes a payment made before the cancelled one, and paid back since, for a payment of its own', async () => {
    const returned = { ...invoice, id: 'returned', created_at: '2026-12-16T08:00:00Z', requested_execution_date: '2026-12-17' }
    const rows = [row('row-1', 737.5, GIRO, on('2026-12-17')), row('row-2', 737.5, GIRO)]
    expect(await told({ orders: [returned, cancelled(invoice)], rows })).toEqual([])
  })

  const OCR = '1655560002345'
  const tax = paid('tax', { purpose: 'skattekonto', supplier_invoice_id: null, amount: 20255, payee_bankgiro: '50501055', payee_name: 'Skatteverket', reference: OCR })

  it.each([
    ['skattekonto', ['2026-12-21', '2026-12-11', '2026-12-02'], '2026-12-01'],
    ['manual', ['2026-12-21', '2026-12-16'], '2026-12-15'],
  ] as const)('tells of a payment made again sooner than the next of a standing one (%s)', async (purpose, near, far) => {
    const again = { ...tax, purpose }
    const books = (day: string) => ({
      orders: [cancelled(again, { requested_execution_date: day, created_at: `${day}T07:00:00Z` }), again],
      rows: [row('row-1', 20255, `SKATTEVERKET ${OCR}`, on(day)), row('row-2', 20255, `SKATTEVERKET ${OCR}`)],
    })
    for (const day of near) expect(await told(books(day))).toEqual([['row-1', 'Skatteverket']])
    expect(await told(books(far))).toEqual([])
  })

  it.each<[string, Partial<Order>, string[]]>([
    ['supplier_invoice', { supplier_invoice_id: 'inv-1' }, ['row-2']],
    ['salary', { salary_run_id: 'run-december', employee_id: 'Anna' }, ['row-2']],
    ['expense_payout', { claims: [{ expense_claim_id: 'taxi' }] }, ['row-2']],
    // Booked like the first one also when it left twice.
    ['skattekonto', {}, []],
    ['manual', {}, []],
  ])('has no booking proposed for the extra row where that would count the payment twice (%s)', async (purpose, own, ids) => {
    const again = { ...tax, ...own, purpose: purpose as Order['purpose'] }
    const books = { orders: [cancelled(again), again], rows: [row('row-1', 20255, `SKATTEVERKET ${OCR}`), row('row-2', 20255, `SKATTEVERKET ${OCR}`)] }
    expect(await told(books)).toEqual([['row-2', 'Skatteverket']])
    expect(await listRowsToProposeNothingFor(database(books).supabase as unknown as SupabaseClient, COMPANY)).toEqual(ids)
  })

  it('takes two equal transfers of one basket for two payments, though one was cancelled', async () => {
    const [one, two] = ['one', 'two'].map((id) => ({ ...tax, id, purpose: 'manual' as const }))
    const rows = [row('row-1', 20255, `SKATTEVERKET ${OCR}`), row('row-2', 20255, `SKATTEVERKET ${OCR}`)]
    expect(await told({ orders: [cancelled(one!, { created_at: two!.created_at }), two!], rows })).toEqual([])
    expect(await told({ orders: [cancelled(one!), two!], rows })).toHaveLength(1)
  })

  it('tells of a payment to the tax account that was ended here after two weeks and left with the new one', async () => {
    const first = cancelled(tax, { requested_execution_date: '2026-12-04', created_at: '2026-12-03T08:00:00Z' })
    const rows = [row('row-1', 20255, `SKATTEVERKET ${OCR}`), row('row-2', 20255, `SKATTEVERKET ${OCR}`)]
    expect(await told({ orders: [first, tax], rows })).toEqual([['row-2', 'Skatteverket']])
  })

  it('tells of the week a transfer made every week left twice', async () => {
    const week = (id: string, day: string) => ({ ...tax, id, purpose: 'manual' as const, requested_execution_date: day })
    const [first, second, third] = [week('w1', '2026-12-08'), week('w2', '2026-12-15'), week('w3', '2026-12-22')]
    const rows = ['2026-12-08', '2026-12-15', '2026-12-22'].map((day) => row(day, 20255, 'SKATTEVERKET', on(day)))
    const orders = [first, cancelled(second), second, third]
    expect(await told({ orders, rows })).toEqual([])
    expect(await told({ orders, rows: [...rows, row('again', 20255, 'SKATTEVERKET', on('2026-12-15'))] })).toEqual([['again', 'Skatteverket']])
    // The bank paid the one that was cancelled, and nobody made it again: each week left once.
    expect(await told({ orders: [first, cancelled(second), third], rows })).toEqual([])
  })

  it.each(['skattekonto', 'manual'] as const)('keeps a standing amount paid every month apart (%s)', async (purpose) => {
    const december = { ...tax, purpose }
    const november = cancelled(december, { requested_execution_date: '2026-11-24', created_at: '2026-11-23T08:00:00Z' })
    const rows = [row('november', 20255, `SKATTEVERKET ${OCR}`, on('2026-11-24')), row('december', 20255, `SKATTEVERKET ${OCR}`)]
    expect(await told({ orders: [november, december], rows })).toEqual([])
  })

  it.each<[string, Partial<Order>]>([
    ['skattekonto', {}],
    ['manual', { purpose: 'manual' }],
    ['salary', { purpose: 'salary', salary_run_id: 'run-november', employee_id: 'Anna' }],
    ['supplier_invoice', { purpose: 'supplier_invoice', supplier_invoice_id: 'inv-november' }],
  ])('says no more once both are booked, however many equal payments follow (%s)', async (purpose, kind) => {
    const month = (id: string, day: string, own: Partial<Order> = {}) =>
      ({ ...tax, ...kind, id, requested_execution_date: day, created_at: `${day}T07:00:00Z`, ...own })
    const next = (name: string) => (purpose === 'salary' ? { salary_run_id: `run-${name}` } : purpose === 'supplier_invoice' ? { supplier_invoice_id: `inv-${name}` } : {})
    const [november, december, january] = [month('november', '2026-11-12'), month('december', '2026-12-12', next('december')), month('january', '2027-01-12', next('january'))]
    const at = (id: string, day: string) => row(id, 20255, `SKATTEVERKET ${OCR}`, on(day))
    const first = cancelled(november, { created_at: '2026-11-11T08:00:00Z' })
    const twice = [at('n-1', '2026-11-12'), at('n-2', '2026-11-12')]
    const booked = { 'n-1': AS_PAYMENT, 'n-2': AS_PAYMENT }

    for (const matched of [null, 'd-1']) {
      const orders = [first, november, { ...december, matched_transaction_id: matched }, january]
      expect(await told({ orders, rows: [...twice, at('d-1', '2026-12-12')], booked })).toEqual([])
      expect(await told({ orders, rows: [...twice, at('d-1', '2026-12-12'), at('j-1', '2027-01-12')], booked: { ...booked, 'd-1': AS_PAYMENT } })).toEqual([])
      // One that leaves twice later is told of all the same.
      const again = [...orders, cancelled(december, { created_at: '2026-12-11T08:00:00Z' })]
      expect(await told({ orders: again, rows: [...twice, at('d-1', '2026-12-12'), at('d-2', '2026-12-12')], booked })).toEqual([['d-2', 'Skatteverket']])
    }
  })

  it.each(['1682', '2893'])('knows a transfer booked on its own account (%s) from money to get back', async (loan) => {
    for (const matched of ['row-1', null]) {
      const transfer = paid('loan', { purpose: 'manual', supplier_invoice_id: null, reference: 'Lån', counter_account: loan, matched_transaction_id: matched })
      const books = { orders: [cancelled(transfer), transfer], rows: [row('row-1', 737.5, GIRO), row('row-2', 737.5, GIRO)] }
      expect(await told({ ...books, booked: { 'row-1': [loan] } })).toEqual([['row-2', 'Derome Bygg AB']])
      expect(await told({ ...books, booked: { 'row-1': [loan], 'row-2': ['1684'] } })).toEqual([])
      expect(await told({ ...books, booked: { 'row-1': [loan], 'row-2': [loan] } })).toEqual([])
      // The first one is the one to get back, so the other is the payment.
      expect(await told({ ...books, booked: { 'row-1': ['1684'] } })).toEqual([])
      // A payment is booked on the account of either order, and can be booked on another beside it.
      const other = [cancelled(transfer, { counter_account: '1610' }), transfer]
      for (const accounts of [['1610'], [loan, '1684']]) {
        expect(await told({ ...books, orders: other, booked: { 'row-1': accounts } })).toEqual([['row-2', 'Derome Bygg AB']])
      }
    }
  })

  it.each<[string, Partial<Order>]>([
    ['message', { reference: 'Hyra lokal B' }],
    ['account', { payee_bankgiro: '52189351' }],
    ['amount', { amount: 700 }],
    ['currency', { currency: 'EUR', fx_total_amount: 737.5, debtor_snapshot: { currency: 'EUR' } as Order['debtor_snapshot'] }],
  ])('takes a transfer with another %s for another payment', async (_what, other) => {
    const rent = paid('rent', { purpose: 'manual', supplier_invoice_id: null, reference: 'Hyra lokal A' })
    const rows = [row('row-1', 737.5, 'HYRA'), row('row-2', Number(other.amount ?? 737.5), 'HYRA', { currency: (other.currency ?? 'SEK') as Transaction['currency'] })]
    expect(await told({ orders: [cancelled(rent, other), rent], rows })).toEqual([])
    expect(await told({ orders: [cancelled(rent), rent], rows: [rows[0]!, row('row-2', 737.5, 'HYRA')] })).toEqual([['row-2', 'Derome Bygg AB']])
  })

  it('knows an utlägg paid twice by the claims both payments pay, whatever the bank writes', async () => {
    const claim = (id: string) => ({ expense_claim_id: id })
    const claims = paid('claims', { purpose: 'expense_payout', supplier_invoice_id: null, payee_name: 'Bo Ek Stensson', reference: 'Utlägg', claims: [claim('taxi'), claim('hotel')] })
    for (const text of ['BO EK STENSSON', 'Utlägg 000123456']) {
      const rows = [row('row-1', 737.5, text), row('row-2', 737.5, text)]
      expect(await told({ orders: [cancelled(claims, { claims: [claim('hotel'), claim('taxi')] }), claims], rows })).toEqual([['row-2', 'Bo Ek Stensson']])
      expect(await told({ orders: [cancelled(claims, { claims: [claim('train')] }), claims], rows })).toEqual([])
    }
    // One of them paid by itself first, then both together.
    const rows = [row('row-1', 300, 'BO EK STENSSON'), row('row-2', 737.5, 'BO EK STENSSON')]
    expect(await told({ orders: [cancelled(claims, { claims: [claim('taxi')], amount: 300 }), claims], rows })).toEqual([['row-1', 'Bo Ek Stensson']])
    // Both together first, then each by itself, of which one has left.
    const each = ['taxi', 'hotel'].map((id, i) => ({ ...claims, id, claims: [claim(id)], amount: [300, 437.5][i]!, created_at: `2026-12-21T0${i}:00:00Z` }))
    expect(await told({ orders: [cancelled(claims), ...each], rows })).toEqual([['row-2', 'Bo Ek Stensson']])
    expect(await told({ orders: [cancelled(claims), ...each], rows: [rows[0]!, row('row-3', 437.5, 'BO EK STENSSON')] })).toEqual([])
  })

  it('looks for a payment until the day of the last one made after it', async () => {
    const madeOn = (day: string) => ({ requested_execution_date: day, created_at: `${addDaysIso(day, -1)}T08:00:00Z` })
    const toBo = (id: string, amount: number, day: string, claims: string[]) =>
      paid(id, { purpose: 'expense_payout', supplier_invoice_id: null, payee_name: 'Bo Ek Stensson', reference: 'Utlägg', amount, ...madeOn(day), claims: claims.map((expense_claim_id) => ({ expense_claim_id })) })
    // Made again as two, for two days, and left with the second of them.
    const both = toBo('both', 5000, '2026-12-01', ['taxi', 'hotel'])
    const [taxi, hotel] = [toBo('taxi', 2000, '2026-12-02', ['taxi']), toBo('hotel', 3000, '2026-12-09', ['hotel'])]
    const orders = [cancelled(both, madeOn('2026-12-01')), taxi, hotel]
    const rows = (text: string) => [row('both', 5000, text, on('2026-12-09')), row('taxi', 2000, text, on('2026-12-02')), row('hotel', 3000, text, on('2026-12-09'))]
    expect(await told({ orders, rows: rows('BO EK STENSSON') })).toEqual([['both', 'Bo Ek Stensson']])
    const hotelFirst = { ...hotel, created_at: '2026-12-01T07:00:00Z' }
    expect(await told({ orders: [orders[0]!, hotelFirst, taxi], rows: rows('BO EK STENSSON') })).toEqual([['both', 'Bo Ek Stensson']])
    // Where the bank names nobody, an invoice of the same amount that was paid once is not what is named.
    const once = { ...invoice, amount: 5000, ...madeOn('2026-12-08') }
    const beside = [...rows('BETALNING'), row('once', 5000, 'BETALNING', on('2026-12-08'))]
    expect(await told({ orders: [...orders, cancelled(once, madeOn('2026-12-07')), once], rows: beside })).toEqual([[expect.stringMatching(/both|once/), null]])
    // The next of equal transfers, six days after the one made again.
    const [again, next] = ['2026-12-15', '2026-12-21'].map((day) => ({ ...tax, id: day, purpose: 'manual' as const, ...madeOn(day) }))
    const days = ['2026-12-15', '2026-12-21', '2026-12-21'].map((day, i) => row(`row-${i}`, 20255, 'SKATTEVERKET', on(day)))
    const first = cancelled(again!, { created_at: '2026-12-13T08:00:00Z' })
    expect(await told({ orders: [first, again!, next!], rows: days })).toHaveLength(1)
    expect(await told({ orders: [first, again!, next!], rows: days.slice(0, 2) })).toEqual([])
  })

  it('knows an utlägg paid to an owner, which is booked on 2893, from money to get back', async () => {
    const claims = paid('claims', { purpose: 'expense_payout', supplier_invoice_id: null, payee_name: 'Bo Ek Stensson', claims: [{ expense_claim_id: 'taxi' }] })
    const books = { orders: [cancelled(claims), claims], rows: [row('row-1', 737.5, 'BO EK STENSSON'), row('row-2', 737.5, 'BO EK STENSSON')] }
    expect(await told({ ...books, booked: { 'row-1': ['2893'] } })).toEqual([['row-2', 'Bo Ek Stensson']])
    expect(await told({ ...books, booked: { 'row-1': ['2893'], 'row-2': ['1610'] } })).toEqual([])
  })
})

describe('the rows of the bank feeds', () => {
  const anna = salary('Anna')
  const orders = [cancelled(anna), { ...anna, matched_transaction_id: 'op-1' }]
  const other = { import_source: 'enable_banking' }

  it('are counted together: the import stores a movement two feeds hold once', async () => {
    const rows = [debit('op-1'), debit('eb-1', other)]
    expect(await told({ orders, rows })).toEqual([['eb-1', 'Anna Lindqvist']])
    expect(await told({ orders, rows, booked: { 'eb-1': AS_PAYMENT } })).toEqual([['op-1', 'Anna Lindqvist']])
    expect(await told({ orders: [...orders, salary('Bo', { matched_transaction_id: 'eb-1' })], rows })).toEqual([])
  })

  it('leave out a copy that is set aside', async () => {
    expect(await told({ orders, rows: [debit('op-1', { is_ignored: true }), debit('op-2')] })).toEqual([])
  })

  it('are of one bank account though a reconnect left it on two cash accounts', async () => {
    const held = (iban: string) => ({
      cash_accounts: [
        { id: 'acct-1', company_id: COMPANY, iban: 'SE00 5000 0000 0549 1000 0003', currency: 'SEK' },
        { id: 'acct-2', company_id: COMPANY, iban, currency: 'SEK' },
      ],
    })
    const rows = [debit('op-1'), debit('op-2', { cash_account_id: 'acct-2' })]
    expect(await told({ orders, rows }, held('SE0050000000054910000003'))).toEqual([['op-2', 'Anna Lindqvist']])
    expect(await told({ orders, rows }, held('SE4550000000058398257466'))).toEqual([])
    // Both were paid from the newer one, and the bank rows are on the older.
    const newer = orders.map((order) => ({ ...order, cash_account_id: 'acct-2' }))
    expect(await told({ orders: newer, rows: [debit('op-1'), debit('op-2')] }, held('SE0050000000054910000003'))).toEqual([['op-2', 'Anna Lindqvist']])
  })

  it('name the payment by its end-to-end id where the bank carries it', async () => {
    const id = (digit: string) => `ACC${digit.repeat(32)}`
    const again = { ...anna, end_to_end_id: id('b') }
    const first = cancelled(anna, { end_to_end_id: id('a') })
    const row = (rowId: string, digit: string) => debit(rowId, { end_to_end_id: id(digit) })
    expect(await told({ orders: [first, again], rows: [row('row-1', 'b'), row('row-2', 'a')] })).toEqual([['row-2', 'Anna Lindqvist']])
    expect(await told({ orders: [first, again], rows: [row('row-1', 'a'), row('row-2', 'b')] })).toEqual([['row-1', 'Anna Lindqvist']])
    // Another payment of ours, of the same amount on the same day.
    expect(await told({ orders: [first, again], rows: [row('row-1', 'b'), row('row-2', 'c')] })).toEqual([])
    // One without the id where the bank writes it was not made here.
    for (const text of ['ANNA LINDQVIST', 'BETALNING']) {
      const rows = [{ ...row('row-1', 'b'), ...says(text) }, debit('row-2', says(text))]
      expect(await told({ orders: [first, again], rows })).toEqual([])
      expect(await told({ orders: [first, again], rows: rows.map((one) => ({ ...one, end_to_end_id: null })) })).toHaveLength(1)
    }
  })
})

describe('made-up books where it is known what left the account twice', () => {
  /** Mulberry32: the same books for a seed on every run. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }

  /** What a payment of each kind is of: a salary, an invoice, an utlägg or a transfer of its own. */
  const KINDS: Record<string, (id: string, month: string) => Partial<Order>> = {
    salary: (id, month) => ({ purpose: 'salary', salary_run_id: `run-${month}`, employee_id: id.split('-')[1] }),
    invoice: (id) => ({ purpose: 'supplier_invoice', supplier_invoice_id: id }),
    utlagg: (id) => ({ purpose: 'expense_payout', claims: ['taxi', 'hotel'].map((claim) => ({ expense_claim_id: `${id}-${claim}` })) }),
    transfer: () => ({ purpose: 'manual' }),
  }

  /**
   * Two months' payments of every kind to one to three payees who mostly get
   * the same amount, some of them cancelled here first, once or twice. What was
   * cancelled can have been of another amount, and can leave late, on any day
   * until that of the last one made after it. An utlägg can be made again as
   * two, and an equal transfer can follow within a week.
   */
  function books(seed: number) {
    const next = random(seed)
    const pick = <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!
    const bankNames = pick([true, false])
    const payees = ['Anna', 'Bo', 'Cecilia'].slice(0, pick([1, 2, 3])).map((name) => ({ name, kind: pick(['salary', 'salary', 'invoice', 'utlagg', 'transfer']) }))
    const [orders, rows]: [Order[], Transaction[]] = [[], []]
    const booked: Record<string, readonly string[]> = {}
    const asked = pick([true, false])
    /** How many times too many each payment left, by payee and month, and the rows it can be told of by. */
    const twice = new Map<string, { extra: number; rows: readonly string[] }>()
    let [extra, dealtWith, underWay] = [0, 0, 0]
    for (const [month, day] of [['november', '2026-11-24'], ['december', DAY]] as const) {
      for (const { name, kind } of payees) {
        const amount = pick([NET, NET, 31000])
        const id = `${month}-${name}`
        const own = salary(name, {
          id,
          salary_run_id: null,
          employee_id: null,
          ...KINDS[kind]!(id, month),
          amount,
          requested_execution_date: addDaysIso(day, pick([0, 0, 1, 5])),
          created_at: `${addDaysIso(day, -1)}T08:00:00Z`,
        })
        const tries = Array.from({ length: pick([0, 1, 1, 2]) }, (_, i) =>
          cancelled(own, {
            id: `${own.id}-${i}`,
            // A transfer is known by its amount.
            amount: kind === 'transfer' ? amount : pick([amount, amount, amount - 500]),
            requested_execution_date: addDaysIso(day, pick([-1, 0, 0])),
            created_at: `${addDaysIso(day, -3)}T0${i}:00:00Z`,
          }),
        )
        const half = (i: number): Order => ({
          ...own,
          id: `${id}-half-${i}`,
          amount: i === 0 ? 2000 : amount - 2000,
          claims: [own.claims![i]!],
          requested_execution_date: addDaysIso(own.requested_execution_date, i * pick([0, 4])),
          created_at: `${addDaysIso(day, -1)}T08:0${i}:00Z`,
        })
        const made = kind === 'utlagg' && pick([true, false]) ? [half(0), half(1)] : [own]
        const following: Order[] =
          kind === 'transfer' && pick([true, false])
            ? [{ ...own, id: `${id}-next`, requested_execution_date: addDaysIso(own.requested_execution_date, 5), created_at: `${addDaysIso(day, -1)}T09:00:00Z` }]
            : []
        // One that is a week or more away is another week's.
        const lastDay = (first: Order) =>
          [...made, ...following.filter((order) => daysBetweenIso(first.requested_execution_date, order.requested_execution_date) < 7)].at(-1)!.requested_execution_date
        const left = { tries: [] as string[], made: [] as string[], following: [] as string[] }
        for (const order of [...tries, ...made, ...following]) {
          const isTry = tries.includes(order)
          const leaves = next() < (isTry ? 0.5 : 0.8)
          if (!isTry && !leaves) underWay++
          if (!leaves) continue
          const rowId = `row-${pick([1, 2, 3, 4, 5, 6, 7, 8, 9])}-${rows.length}`
          const late = isTry ? daysBetweenIso(order.requested_execution_date, lastDay(order)) : 0
          const leftOn = addDaysIso(order.requested_execution_date, pick([0, 0, Math.floor(next() * (late + 1))]) + pick([0, 0, 1]))
          rows.push(debit(rowId, { amount: -Number(order.amount), ...on(leftOn), ...says(bankNames ? `BETALNING ${name} LINDQVIST` : 'BETALNING'), reference: null }))
          if (!isTry) order.matched_transaction_id = pick([rowId, null])
          left[isTry ? 'tries' : made.includes(order) ? 'made' : 'following'].push(rowId)
        }
        orders.push(...tries, ...made, ...following)
        // What was made again is one payment, so each one cancelled that left beside it is one too many.
        const tooMany = Math.max(0, left.tries.length - (left.made.length > 0 ? 0 : 1))
        const mine = [...left.tries, ...left.made, ...left.following]
        extra += tooMany
        if (tooMany > 0) twice.set(`${name} Lindqvist ${month}`, { extra: tooMany, rows: mine })
        if (!asked) continue
        // Some are booked as the payment, and at times one that is too many as money to get back.
        for (const rowId of mine) if (next() < 0.3) booked[rowId] = AS_PAYMENT
        if (tooMany > 0 && next() < 0.4) {
          booked[pick(made.length > 1 ? left.tries : [...left.tries, ...left.made])] = AS_CLAIM
          dealtWith++
        }
      }
    }
    return { books: { orders, rows, booked }, bankNames, twice, extra, dealtWith, complete: !asked && underWay === 0 }
  }

  it('never tells of more than what left twice and is not dealt with, nor of anybody else, and of all of it once every payment has come', async () => {
    const kinds = new Set<string>()
    let [rowsTold, named] = [0, 0]
    for (let seed = 1; seed <= 1000; seed++) {
      const { books: made, bankNames, twice, extra, dealtWith, complete } = books(seed)
      const found = await list(made)
      rowsTold += found.length
      expect(found.length, `books ${seed}`).toBeLessThanOrEqual(extra - dealtWith)
      if (complete) expect(found.length, `books ${seed}`).toBe(extra)
      const names = new Map<string, number>()
      for (const due of found) {
        kinds.add(due.purpose)
        if (due.payee_name === null) continue
        named++
        const name = `${due.payee_name} ${due.date < '2026-12-10' ? 'november' : 'december'}`
        names.set(name, (names.get(name) ?? 0) + 1)
        expect(names.get(name), `books ${seed}`).toBeLessThanOrEqual(twice.get(name)?.extra ?? 0)
        if (bankNames) expect(twice.get(name)?.rows, `books ${seed}`).toContain(due.transaction_id)
      }
    }
    expect(rowsTold).toBeGreaterThan(100)
    expect(named).toBeGreaterThan(100)
    expect([...kinds].sort()).toEqual(['expense_payout', 'manual', 'salary', 'supplier_invoice'])
  })
})
