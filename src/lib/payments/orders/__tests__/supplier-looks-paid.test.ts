/**
 * Which supplier invoices a bank row has paid already, as far as the rows say
 * (../supplier-looks-paid.ts). The tables answer from rows through the filters
 * a read sets, so a row the read should never have asked for shows here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { supplierInvoicesLookingPaid, type SupplierPayment } from '../supplier-looks-paid'

const COMPANY = 'company-1'
const ACCOUNT = 'acct-1'
const SAVINGS = 'acct-2'
// Two OCR numbers of one length, and a shorter one.
const OCR = '1234567897'
const OTHER_OCR = '1234567806'
const SHORT_OCR = '18'

type Row = Record<string, unknown>

/** Rows behind the filters a read sets, as PostgREST answers them. */
function table(rows: Row[]): TableMockResolver {
  return (chain) => ({
    data: rows.filter((row) =>
      chain.every(({ method, args: [key, value] }) => {
        const field = row[key as string]
        if (method === 'eq' || method === 'is') return field === value
        if (method === 'neq') return field !== value
        if (method === 'in') return (value as unknown[]).includes(field)
        if (method === 'gte') return String(field) >= String(value)
        if (method === 'lte') return String(field) <= String(value)
        return true
      }),
    ),
  })
}

/** An invoice of 575 kr from one supplier, dated 25 November and due on 25 December, unless it says otherwise. */
const invoice = (id: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, supplier_id: 'supplier-1', status: 'approved', is_credit_note: false, invoice_date: '2026-11-25', due_date: '2026-12-25',
  total: 575, currency: 'SEK', payment_reference: null, payments: [], ...overrides,
})

/** Its whole amount recorded as paid on a day: by hand, with a verifikat of its own, unless a bank row was matched to it. */
const paid = (payment_date: string, overrides: Row = {}): Row => ({
  status: 'paid', payments: [{ payment_date, amount: 575, transaction_id: null, journal_entry_id: null, ...overrides }],
})

/** The payment of an invoice that waits to be signed. */
const pay = (invoiceId: string, amount = 575, currency = 'SEK'): SupplierPayment => ({ supplier_invoice_id: invoiceId, amount, currency })

const debit = (id: string, date: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, date, value_date: date, amount: -575, currency: 'SEK', cash_account_id: ACCOUNT, journal_entry_id: null, potential_journal_entry_id: null,
  description: 'INTERNET BET 1', original_description: null, reference: null, counterparty_iban: null, transaction_voucher_links: [],
  is_ignored: false, is_business: null, is_booked: false, invoice_id: null, supplier_invoice_id: null, potential_supplier_invoice_id: null, ...overrides,
})
const booked = (id: string, date: string, verifikat: string) => debit(id, date, { is_booked: true, journal_entry_id: verifikat })

const order = (id: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, status: 'executed', amount: 575, currency: 'SEK', cash_account_id: ACCOUNT, requested_execution_date: '2026-12-23',
  matched_transaction_id: null, supplier_invoice_id: null, salary_run_id: null, employee_id: null, run: null, ...overrides,
})

const account = (id: string, ledger_account: string): Row => ({
  id, company_id: COMPANY, ledger_account, name: ledger_account, currency: 'SEK', enabled: true, iban: null, bank_connection_id: null,
})

interface Tables {
  invoices: Row[]
  rows?: Row[]
  orders?: Row[]
}

function world({ invoices, rows = [], orders = [] }: Tables) {
  const db = createTableMockSupabase({
    supplier_invoices: table(invoices),
    supplier_invoice_payments: table(invoices.flatMap(({ id, payments }) => (payments as Row[]).map((made) => ({ company_id: COMPANY, supplier_invoice_id: id, ...made })))),
    transactions: table(rows),
    transaction_voucher_links: table(rows.flatMap((row) => (row.transaction_voucher_links as Row[]).map((link) => ({ company_id: row.company_id, ...link })))),
    open_bank_rows: table(rows.filter((row) => !row.is_booked && !row.is_ignored && row.is_business !== false)),
    payment_orders: table(orders),
    cash_accounts: table([account(ACCOUNT, '1930'), account(SAVINGS, '1940')]),
  })
  return {
    db,
    looksPaid: async (...asked: SupplierPayment[]) =>
      Object.fromEntries(await supplierInvoicesLookingPaid(db.supabase as unknown as SupabaseClient, COMPANY, asked)),
  }
}

/** The rows named, by invoice. */
const named = async (tables: Tables, ...asked: SupplierPayment[]) =>
  Object.fromEntries(Object.entries(await world(tables).looksPaid(...asked)).map(([id, signs]) => [id, signs.map((sign) => sign.transaction_id).join()]))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-24T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('supplierInvoicesLookingPaid: the bank rows an invoice may be paid by already', () => {
  it('names a row of exactly its amount that nothing explains, by date and text, though the text names nobody', async () => {
    const { looksPaid } = world({ invoices: [invoice('a')], rows: [debit('tx', '2026-12-23')] })
    expect(await looksPaid(pay('a'))).toEqual({
      a: [{ code: 'unmatched_bank_row', transaction_id: 'tx', date: '2026-12-23', text: 'INTERNET BET 1' }],
    })
    // The bank's own words, where the text was changed here.
    const renamed = world({ invoices: [invoice('a')], rows: [debit('tx', '2026-12-23', { description: 'Hyra', original_description: ' INTERNET BET 1 ' })] })
    expect((await renamed.looksPaid(pay('a'))).a[0].text).toBe('INTERNET BET 1')
  })

  it('reads nothing for a payment of something else, and only the invoice and the rows of its amount when no row fits', async () => {
    const salary = world({ invoices: [invoice('a')], rows: [debit('tx', '2026-12-23')] })
    expect(await salary.looksPaid({ supplier_invoice_id: null, amount: 575 })).toEqual({})
    expect(salary.db.calls).toEqual([])

    const { db, looksPaid } = world({ invoices: [invoice('a')], rows: [debit('tx', '2026-12-23', { amount: -576 })] })
    expect(await looksPaid(pay('a'))).toEqual({})
    expect(db.tables()).toEqual(['supplier_invoices', 'transactions'])
  })

  it('not a row that is booked, private, ignored, matched to another invoice, or of another day, amount or company', async () => {
    const rows = [
      booked('booked', '2026-12-23', 'verifikat'),
      debit('private', '2026-12-23', { is_business: false }),
      debit('ignored', '2026-12-23', { is_ignored: true }),
      debit('other-invoice', '2026-12-23', { supplier_invoice_id: 'b' }),
      debit('refund', '2026-12-23', { invoice_id: 'customer-invoice' }),
      debit('before-the-invoice', '2026-11-24'),
      debit('an-ore-more', '2026-12-23', { amount: -575.01 }),
      debit('money-in', '2026-12-23', { amount: 575 }),
      debit('other-company', '2026-12-23', { company_id: 'company-2' }),
    ]
    expect(await named({ invoices: [invoice('a')], rows }, pay('a'))).toEqual({})
    // On the invoice's own day it may be the payment.
    expect(await named({ invoices: [invoice('a')], rows: [...rows, debit('same-day', '2026-11-25')] }, pay('a'))).toEqual({ a: 'same-day' })
  })

  it('a row only proposed for another invoice still counts: a proposal is no match', async () => {
    const rows = [debit('tx', '2026-12-23', { potential_supplier_invoice_id: 'b' })]
    expect(await named({ invoices: [invoice('a')], rows }, pay('a'))).toEqual({ a: 'tx' })
  })

  it('amounts meet inside one currency, and a row without a code is kronor', async () => {
    const rows = [debit('eur', '2026-12-23', { currency: 'EUR' })]
    expect(await named({ invoices: [invoice('a')], rows }, pay('a'))).toEqual({})
    expect(await named({ invoices: [invoice('a', { currency: 'EUR' })], rows }, pay('a', 575, 'EUR'))).toEqual({ a: 'eur' })
    expect(await named({ invoices: [invoice('a')], rows: [debit('no-code', '2026-12-23', { currency: null })] }, pay('a'))).toEqual({ a: 'no-code' })
    // Paid in euro from an account in kronor: the row carries another amount, and a foreign one that equals it says nothing.
    expect(await named({ invoices: [invoice('a', { currency: 'EUR' })], rows: [debit('sek', '2026-12-23')] }, pay('a', 575, 'EUR'))).toEqual({})
  })

  it('a row on any of the company\'s accounts, but not one side of a transfer between them', async () => {
    const tables = (...rows: Row[]) => ({ invoices: [invoice('a')], rows })
    const cameIn = (id: string, date: string, overrides: Row = {}) => debit(id, date, { amount: 575, cash_account_id: SAVINGS, ...overrides })
    const out = debit('out', '2026-12-20')
    expect(await named(tables(debit('savings', '2026-12-20', { cash_account_id: SAVINGS })), pay('a'))).toEqual({ a: 'savings' })
    for (const date of ['2026-12-19', '2026-12-20', '2026-12-21']) {
      expect(await named(tables(out, cameIn('in', date)), pay('a'))).toEqual({})
    }
    // No transfer: two days apart, back on the same account, booked as something else, or on no account of the company's.
    for (const [date, overrides] of [
      ['2026-12-22', {}], ['2026-12-21', { cash_account_id: ACCOUNT }], ['2026-12-20', { is_booked: true, journal_entry_id: 'sale' }], ['2026-12-20', { cash_account_id: null }],
    ] as const) {
      expect(await named(tables(out, cameIn('in', date, overrides)), pay('a'))).toEqual({ a: 'out' })
    }
    // Two rows out and one in: either may be the transfer, so the other may be the payment.
    expect(await named(tables(out, debit('out-too', '2026-12-21'), cameIn('in', '2026-12-20')), pay('a'))).toEqual({ a: 'out,out-too' })
  })

  it('not the debit of a payment made here, whatever it paid, matched to its row or not yet', async () => {
    const own = debit('own', '2026-12-23')
    expect(await named({ invoices: [invoice('a')], rows: [own], orders: [order('o', { matched_transaction_id: 'own' })] }, pay('a'))).toEqual({})
    expect(await named({ invoices: [invoice('a')], rows: [own], orders: [order('o', { status: 'accepted' })] }, pay('a'))).toEqual({})
    // One that never went out, or was in another currency, has no debit here, and a payment explains one row.
    for (const other of [{ status: 'cancelled' }, { currency: 'EUR' }]) {
      expect(await named({ invoices: [invoice('a')], rows: [own], orders: [order('o', other)] }, pay('a'))).toEqual({ a: 'own' })
    }
    expect(await named({ invoices: [invoice('a')], rows: [own, debit('again', '2026-12-18')], orders: [order('o')] }, pay('a'))).toEqual({ a: 'again' })
    // Its debit is booked already: it takes no other row for it.
    expect(await named({ invoices: [invoice('a')], rows: [booked('its-own', '2026-12-23', 'verifikat'), debit('open', '2026-12-24')], orders: [order('o')] }, pay('a'))).toEqual({ a: 'open' })
  })

  it('not a row paid to another OCR number; a number of the bank\'s own on it says nothing', async () => {
    const paidTo = (reference: string | null, payment_reference: string | null = OCR) =>
      named({ invoices: [invoice('a', { payment_reference })], rows: [debit('tx', '2026-12-23', { reference })] }, pay('a'))
    expect(await paidTo(OTHER_OCR)).toEqual({})
    for (const reference of [OCR, '12345 67897', null, 'INTERNET BET 1', SHORT_OCR, '1234567890']) expect(await paidTo(reference)).toEqual({ a: 'tx' })
    expect(await paidTo(OTHER_OCR, null)).toEqual({ a: 'tx' })
  })

  it('of several rows nothing explains, all of them by date; of more than three, the first and those nearest the due date', async () => {
    const rows = (...dates: string[]) => dates.map((date) => debit(date, date))
    expect(await named({ invoices: [invoice('a')], rows: rows('2026-12-22', '2026-11-28') }, pay('a'))).toEqual({ a: '2026-11-28,2026-12-22' })
    expect(await named({ invoices: [invoice('a')], rows: rows('2026-12-22', '2026-11-28', '2026-12-10', '2026-12-01', '2026-12-18') }, pay('a'))).toEqual({
      a: '2026-11-28,2026-12-18,2026-12-22',
    })
  })

  it('answers each payment of a batch by its own invoice', async () => {
    const tables = {
      invoices: [
        invoice('a'),
        invoice('b', { supplier_id: 'supplier-2', invoice_date: '2026-12-10', total: 90 }),
        // Earlier ones that would take a row, had they been of the same supplier.
        invoice('a-of-the-other', { supplier_id: 'supplier-2', invoice_date: '2026-11-20', due_date: '2026-12-20' }),
        invoice('b-of-the-other', { invoice_date: '2026-11-20', due_date: '2026-12-20', total: 90 }),
      ],
      rows: [debit('of-a', '2026-12-05'), debit('before-b', '2026-12-05', { amount: -90 }), debit('of-b', '2026-12-15', { amount: -90 })],
    }
    expect(await named(tables, pay('a'), pay('b', 90))).toEqual({ a: 'of-a', b: 'of-b' })
  })

  it('says nothing when a table cannot be read, and never throws: the payment is the person\'s to make', async () => {
    const boom = { data: null, error: { message: 'boom' } }
    const older = invoice('older', { invoice_date: '2026-09-10', due_date: '2026-10-10', ...paid('2026-10-10', { journal_entry_id: 'payment' }) })
    for (const unread of ['supplier_invoices', 'transactions', 'open_bank_rows', 'payment_orders', 'cash_accounts', 'supplier_invoice_payments', 'transaction_voucher_links']) {
      const { db, looksPaid } = world({ invoices: [invoice('a'), older], rows: [debit('tx', '2026-12-23'), booked('booked', '2026-12-01', 'verifikat')] })
      expect(Object.keys(await looksPaid(pay('a')))).toEqual(['a'])
      db.setTable(unread, boom)
      expect(await looksPaid(pay('a'))).toEqual({})
    }
  })

  it('reads the company\'s own rows alone, since the first invoice was written, and further back only for an older one\'s', async () => {
    const older = invoice('older', { invoice_date: '2026-09-10', due_date: '2026-10-10' })
    const { db, looksPaid } = world({
      invoices: [older, invoice('a'), invoice('b', { invoice_date: '2026-10-01', total: 90 })],
      rows: [debit('tx', '2026-12-23'), booked('booked', '2026-12-01', 'verifikat')],
    })
    expect(Object.keys(await looksPaid(pay('a'), pay('b', 90)))).toEqual(['a'])
    for (const [name, reads] of [
      ['supplier_invoices', 2], ['transactions', 3], ['open_bank_rows', 1], ['payment_orders', 1], ['cash_accounts', 1], ['supplier_invoice_payments', 1],
    ] as const) {
      expect(db.findCalls(name, 'eq').filter(([column, value]) => column === 'company_id' && value === COMPANY)).toHaveLength(reads)
    }
    expect(db.findCalls('transactions', 'gte')).toEqual([['date', '2026-10-01'], ['date', '2026-09-08'], ['date', '2026-09-08']])
    expect(db.findCalls('transactions', 'in')).toEqual([['amount', [-575, -90]], ['amount', [-575]], ['amount', [575]]])
  })
})

describe('the same amount every month: the supplier\'s other invoices take their rows first', () => {
  /** October's invoice, due on 25 November. */
  const october = (overrides: Row = {}) => invoice('october', { invoice_date: '2026-10-25', due_date: '2026-11-25', ...overrides })
  const november = invoice('november')
  /** October's payment that left on the 30th, after November's invoice was written. */
  const late = debit('late', '2026-11-30')

  it('paid outside a few days after each came, every invoice is named with its own row', async () => {
    const months = ['07', '08', '09', '10', '11']
    const invoices = months.map((month, i) => invoice(month, { invoice_date: `2026-${month}-25`, due_date: `2026-${String(i + 8).padStart(2, '0')}-24` }))
    const rows = months.map((month) => debit(`row-${month}`, `2026-${month}-27`))
    expect(await named({ invoices, rows }, ...months.map((month) => pay(month)))).toEqual(Object.fromEntries(months.map((month) => [month, `row-${month}`])))
    // Asked about alone, the last one is named as well.
    expect(await named({ invoices, rows }, pay('11'))).toEqual({ '11': 'row-11' })
  })

  it('an earlier open invoice takes the row, also when both are about to be paid', async () => {
    expect(await named({ invoices: [october(), november], rows: [late] }, pay('november'))).toEqual({})
    expect(await named({ invoices: [october(), november], rows: [late] }, pay('november'), pay('october'))).toEqual({ october: 'late' })
    // The last day of its credit period and five days: past them the row may be November's.
    expect(await named({ invoices: [october(), november], rows: [debit('tx', '2026-12-01')] }, pay('november'))).toEqual({ november: 'tx' })
  })

  it('one marked paid by hand takes the row nearest the day it was marked, whichever month it is of', async () => {
    expect(await named({ invoices: [october(paid('2026-11-30')), november], rows: [late] }, pay('november'))).toEqual({})
    // Of two in its credit period the one nearest that day, not the due date.
    expect(await named({ invoices: [october(paid('2026-11-30')), november], rows: [debit('nearer-the-due-date', '2026-11-26'), late] }, pay('november'))).toEqual({ november: 'nearer-the-due-date' })
    // Marked on the last days of its credit period, debited just after it.
    expect(await named({ invoices: [october(paid('2026-11-30')), november], rows: [debit('tx', '2026-12-01')] }, pay('november'))).toEqual({})
    // Its own row left before November was written, and the last month's paid row is not October's.
    const rows = [debit('its-own', '2026-11-20'), late]
    expect(await named({ invoices: [october(paid('2026-11-20')), november], rows }, pay('november'))).toEqual({ november: 'late' })
    // November marked paid while October still waits: the row is November's.
    expect(await named({ invoices: [october(), { ...november, ...paid('2026-12-23') }], rows: [debit('tx', '2026-12-22')] }, pay('october'))).toEqual({})
    // Without a recorded day, its due date.
    expect(await named({ invoices: [october({ status: 'paid' }), november], rows: [late] }, pay('november'))).toEqual({})
  })

  it('one marked paid after its credit period, on the day the dialog suggests, takes the row of its own period all the same', async () => {
    const markedToday = october(paid('2026-12-24', { journal_entry_id: 'payment' }))
    const thisOnes = debit('this-ones', '2026-12-23')
    // The bank matcher proposes the row nearest that day for its verifikat.
    const proposed = { ...thisOnes, potential_journal_entry_id: 'payment' }
    for (const itsOwn of [debit('its-own', '2026-11-24'), debit('its-own', '2026-10-28'), booked('its-own', '2026-11-24', 'cost')]) {
      for (const row of [thisOnes, proposed]) expect(await named({ invoices: [markedToday, november], rows: [itsOwn, row] }, pay('november'))).toEqual({ november: 'this-ones' })
    }
    // Paid a few days after each came, both have a row in the credit period of the first.
    expect(await named({ invoices: [markedToday, november], rows: [debit('its-own', '2026-10-28'), debit('this-ones', '2026-11-28')] }, pay('november'))).toEqual({ november: 'this-ones' })
    // No row in its period: it was paid late, and the row is its own.
    for (const row of [thisOnes, proposed]) expect(await named({ invoices: [markedToday, november], rows: [row] }, pay('november'))).toEqual({})
  })

  it('several marked paid on one day each take the row of their own month', async () => {
    const markedToday = (id: string, invoice_date: string, due_date: string) => invoice(id, { invoice_date, due_date, ...paid('2026-12-24', { journal_entry_id: `payment-${id}` }) })
    const invoices = [markedToday('august', '2026-08-25', '2026-09-24'), markedToday('september', '2026-09-25', '2026-10-25'), markedToday('october', '2026-10-25', '2026-11-24'), november]
    const rows = ['2026-09-24', '2026-10-23', '2026-11-26', '2026-12-22'].map((date) => debit(date, date))
    expect(await named({ invoices, rows }, pay('november'))).toEqual({ november: '2026-12-22' })
    expect(await named({ invoices, rows: rows.slice(0, 3) }, pay('november'))).toEqual({})
  })

  it('those marked paid choose before the open ones, and the open ones in the order they are due', async () => {
    const marked = invoice('marked', { invoice_date: '2026-11-20', due_date: '2026-12-20', ...paid('2026-11-26') })
    expect(await named({ invoices: [october(), marked, november], rows: [debit('marked-ones', '2026-11-26'), debit('this-ones', '2026-12-20')] }, pay('november'))).toEqual({ november: 'this-ones' })
    const september = invoice('september', { invoice_date: '2026-10-10', due_date: '2026-11-10' })
    expect(await named({ invoices: [october(), september, november], rows: [debit('septembers', '2026-10-26'), debit('octobers', '2026-11-29')] }, pay('november'))).toEqual({})
  })

  it('takes no row a person has set aside', async () => {
    const ignored = debit('ignored', '2026-10-28', { is_ignored: true })
    expect(await named({ invoices: [october(), november], rows: [ignored, late] }, pay('november'))).toEqual({})
  })

  it('takes none when its own row is known: matched to it, on the verifikat of its payment, or paid from here', async () => {
    const outside = debit('paid-outside', '2026-11-27')
    expect(await named({ invoices: [october(paid('2026-11-25', { transaction_id: 'its-own' })), november], rows: [outside] }, pay('november'))).toEqual({ november: 'paid-outside' })
    const byHand = october(paid('2026-11-25', { journal_entry_id: 'payment' }))
    for (const itsOwn of [booked('its-own', '2026-11-25', 'payment'), debit('its-own', '2026-11-26', { potential_journal_entry_id: 'payment' })]) {
      expect(await named({ invoices: [byHand, november], rows: [itsOwn, outside] }, pay('november'))).toEqual({ november: 'paid-outside' })
      expect(await named({ invoices: [byHand, november], rows: [itsOwn] }, pay('november'))).toEqual({})
    }
    // Paid in one file with others, the bank debited one sum: a row of another amount, on the verifikat of each.
    for (const onIt of [{ journal_entry_id: 'payment' }, { transaction_voucher_links: ['payment', 'of-another'].map((journal_entry_id) => ({ journal_entry_id, role: 'bank_line' })) }]) {
      const oneSum = debit('one-sum', '2026-11-25', { amount: -8575, is_booked: true, ...onIt })
      expect(await named({ invoices: [byHand, november], rows: [oneSum, outside] }, pay('november'))).toEqual({ november: 'paid-outside' })
    }
    const paidHere = (status: string) => [order('o', { status, supplier_invoice_id: 'october', requested_execution_date: '2026-11-25', matched_transaction_id: null })]
    expect(await named({ invoices: [october(), november], rows: [late], orders: paidHere('executed') }, pay('november'))).toEqual({ november: 'late' })
    expect(await named({ invoices: [october(), november], rows: [late], orders: paidHere('cancelled') }, pay('november'))).toEqual({})
  })

  it('takes a row booked on something else before one still open, and that one is not named', async () => {
    const bookedAsCost = booked('booked-as-a-cost', '2026-10-28', 'cost')
    expect(await named({ invoices: [october(), november], rows: [bookedAsCost, late] }, pay('november'))).toEqual({ november: 'late' })
    expect(await named({ invoices: [october(), november], rows: [bookedAsCost] }, pay('october'))).toEqual({})
  })

  it('takes none when it was credited, undone or paid in parts, nor another supplier\'s, one of another total or currency, or a credit note', async () => {
    const parts = [300, 275].map((amount) => ({ payment_date: '2026-11-30', amount, transaction_id: null, journal_entry_id: null }))
    for (const other of [
      { status: 'credited' }, { status: 'reversed' }, { status: 'partially_paid' }, { status: 'paid', payments: parts },
      { supplier_id: 'supplier-2' }, { total: 600 }, { currency: 'EUR' }, { is_credit_note: true },
    ]) {
      expect(await named({ invoices: [october(other), november], rows: [late] }, pay('november'))).toEqual({ november: 'late' })
    }
  })

  it('a part payment recorded by hand is not what is left to pay, though it was the same amount', async () => {
    const half = invoice('a', { total: 1000, status: 'partially_paid', payments: [{ payment_date: '2026-12-10', amount: 500, transaction_id: null, journal_entry_id: 'payment' }] })
    const row = debit('first-half', '2026-12-11', { amount: -500, potential_journal_entry_id: 'payment' })
    expect(await named({ invoices: [half], rows: [row] }, pay('a', 500))).toEqual({})
    expect(await named({ invoices: [half], rows: [row, debit('second-half', '2026-12-20', { amount: -500 })] }, pay('a', 500))).toEqual({ a: 'second-half' })
    // Paid in parts after it was due.
    expect(await named({ invoices: [{ ...half, invoice_date: '2026-10-25', due_date: '2026-11-25' }], rows: [row] }, pay('a', 500))).toEqual({})
  })

  it('a later invoice takes its row too, but only one that is not the only one there is', async () => {
    const december = invoice('december', { invoice_date: '2026-12-10', due_date: '2027-01-10' })
    const rows = [debit('first', '2026-11-28'), debit('second', '2026-12-12')]
    expect(await named({ invoices: [november, december], rows }, pay('november'), pay('december'))).toEqual({ november: 'first', december: 'second' })
    expect(await named({ invoices: [november, december], rows: [rows[1]] }, pay('november'), pay('december'))).toEqual({ november: 'second' })
  })

  it('not a row paid to the later invoice\'s own OCR number', async () => {
    const invoices = [october({ payment_reference: OTHER_OCR }), invoice('november', { payment_reference: OCR })]
    expect(await named({ invoices, rows: [debit('tx', '2026-11-28', { reference: OCR })] }, pay('november'), pay('october'))).toEqual({ november: 'tx' })
  })

  it('of two invoices alike one row speaks for one, whichever is asked about, and two rows for one each', async () => {
    const alike = [invoice('a'), invoice('b')]
    const rows = [debit('first', '2026-12-18'), debit('second', '2026-12-23')]
    for (const id of ['a', 'b']) expect(await named({ invoices: alike, rows: [rows[0]] }, pay(id))).toEqual({ [id]: 'first' })
    expect(await named({ invoices: alike, rows: [rows[0]] }, pay('b'), pay('a'))).toEqual({ a: 'first' })
    expect(await named({ invoices: alike, rows }, pay('b'), pay('a'))).toEqual({ a: 'first', b: 'second' })
  })

  it('of two suppliers either may be the one the row paid: both are named, but not when it is proposed for the payment of one', async () => {
    const invoices = [invoice('a'), invoice('b', { supplier_id: 'supplier-2' })]
    expect(await named({ invoices, rows: [debit('tx', '2026-12-23')] }, pay('a'), pay('b'))).toEqual({ a: 'tx', b: 'tx' })
    const markedToday = october({ supplier_id: 'supplier-2', ...paid('2026-12-24', { journal_entry_id: 'payment' }) })
    expect(await named({ invoices: [invoice('a'), markedToday], rows: [debit('tx', '2026-12-23', { potential_journal_entry_id: 'payment' })] }, pay('a'))).toEqual({})
  })
})
