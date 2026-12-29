/**
 * Which tax payments a bank row says are made already
 * (../skattekonto-looks-paid.ts). The tables answer from rows through the
 * filters a read sets, so a row the read should never have asked for shows here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { skattekontoPaymentsLookingPaid, type SkattekontoPayment } from '../skattekonto-looks-paid'

const COMPANY = 'company-1'
const ACCOUNT = 'acct-1'
const OCR = '1655446688087'
const OTHER_OCR = '1655446688095'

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

/** A tax payment of 12 345 kr for 12 November, made here the day before and still unsigned. */
const tax = (overrides: Partial<SkattekontoPayment> = {}): SkattekontoPayment => ({
  id: 'tax', purpose: 'skattekonto', reference_type: 'ocr', reference: OCR, amount: 12345,
  requested_execution_date: '2026-11-12', created_at: '2026-11-11T09:00:00Z', ...overrides,
})

/** Paid in the online bank: a row that carries the OCR as the bank's reference. */
const debit = (id: string, date: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, date, value_date: date, amount: -12345, currency: 'SEK', cash_account_id: ACCOUNT, journal_entry_id: null, potential_journal_entry_id: null,
  description: 'Bg-bet. via internet', original_description: null, reference: OCR, counterparty_iban: null, transaction_voucher_links: [],
  is_ignored: false, invoice_id: null, supplier_invoice_id: null, ...overrides,
})

const order = (id: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, status: 'executed', amount: 12345, currency: 'SEK', cash_account_id: ACCOUNT, requested_execution_date: '2026-11-12',
  matched_transaction_id: null, supplier_invoice_id: null, salary_run_id: null, employee_id: null, run: null, ...overrides,
})

function world({ rows = [], orders = [] }: { rows?: Row[]; orders?: Row[] }) {
  const db = createTableMockSupabase({ transactions: table(rows), payment_orders: table(orders) })
  return {
    db,
    looksPaid: async (...asked: SkattekontoPayment[]) => Object.fromEntries(await skattekontoPaymentsLookingPaid(db.supabase as unknown as SupabaseClient, COMPANY, asked)),
  }
}

const said = (date: string) => [{ code: 'same_ocr_bank_row', date }]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-28T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('skattekontoPaymentsLookingPaid: the tax payments a bank row says are made already', () => {
  it('says the day a row of exactly the amount with the same OCR left the bank, and nothing else of the row', async () => {
    expect(await world({ rows: [debit('tx', '2026-11-12')] }).looksPaid(tax())).toEqual({ tax: said('2026-11-12') })
  })

  it.each([
    ['in its text', { reference: null, description: `BG 5050-1055 ${OCR}` }],
    ['in the bank\'s own text, where the text was changed here', { reference: null, description: 'Skatt', original_description: `Betalning ${OCR}` }],
    ['with zeros before it, as some banks pad it', { reference: `000${OCR}` }],
    ['and is booked already', { journal_entry_id: 'verifikat' }],
    ['from another of the company\'s accounts', { cash_account_id: 'acct-2' }],
  ])('counts a row that carries the OCR %s', async (_, overrides) => {
    expect(await world({ rows: [debit('tx', '2026-11-12', overrides)] }).looksPaid(tax())).toEqual({ tax: said('2026-11-12') })
  })

  it.each([
    ['carries no OCR', { reference: null }],
    ['carries another OCR', { reference: OTHER_OCR }],
    ['carries the OCR only inside a longer number', { reference: `9${OCR}` }],
    ['is of an öre more', { amount: -12345.01 }],
    ['is money in', { amount: 12345 }],
    ['is in another currency', { currency: 'EUR' }],
    ['is ignored', { is_ignored: true }],
    ['is matched to an invoice', { supplier_invoice_id: 'inv-1' }],
    ['is another company\'s', { company_id: 'company-2' }],
  ])('says nothing of a row that %s', async (_, overrides) => {
    expect(await world({ rows: [debit('tx', '2026-11-12', overrides)] }).looksPaid(tax())).toEqual({})
  })

  it('leaves the month before\'s equal payment to that month, however early the next one is made here', async () => {
    expect(await world({ rows: [debit('last-month', '2026-10-12'), debit('fifteen-days-before', '2026-10-28')] }).looksPaid(tax())).toEqual({})
    expect(await world({ rows: [debit('last-month', '2026-10-12'), debit('fourteen-days-before', '2026-10-29')] }).looksPaid(tax())).toEqual({ tax: said('2026-10-29') })
    // Made here two days after October's left, for 12 November.
    expect(await world({ rows: [debit('last-month', '2026-10-12')] }).looksPaid(tax({ created_at: '2026-10-14T09:00:00Z' }))).toEqual({})
  })

  it('still says it when the payment\'s day has been moved on since, as approving and signing do when it has passed', async () => {
    const moved = tax({ requested_execution_date: '2026-12-29' })
    expect(await world({ rows: [debit('tx', '2026-11-12')] }).looksPaid(moved)).toEqual({ tax: said('2026-11-12') })
    // The day it was made here, in Swedish time.
    expect(await world({ rows: [debit('tx', '2026-11-12')] }).looksPaid({ ...moved, created_at: '2026-11-11T23:30:00Z' })).toEqual({ tax: said('2026-11-12') })
  })

  it('says a row of two months\' equal payments that both wait for the one whose day it is nearest', async () => {
    const [november, december] = [tax({ id: 'november' }), tax({ id: 'december', requested_execution_date: '2026-12-14', created_at: '2026-12-10T09:00:00Z' })]
    expect(await world({ rows: [debit('tx', '2026-12-12')] }).looksPaid(november, december)).toEqual({ december: said('2026-12-12') })
    expect(await world({ rows: [debit('first', '2026-11-12'), debit('second', '2026-12-14')] }).looksPaid(november, december)).toEqual({ november: said('2026-11-12'), december: said('2026-12-14') })
    // Alone and left unsigned past its day, it was probably made since.
    expect(await world({ rows: [debit('tx', '2026-12-12')] }).looksPaid(november)).toEqual({ november: said('2026-12-12') })
  })

  it('names the row nearest the payment\'s own day', async () => {
    const rows = [debit('later', '2026-12-14'), debit('near', '2026-11-13'), debit('before', '2026-11-05')]
    expect(await world({ rows }).looksPaid(tax())).toEqual({ tax: said('2026-11-13') })
  })

  it('leaves a row to the payment made here that it is the debit of', async () => {
    const rows = [debit('tx', '2026-11-12')]
    expect(await world({ rows, orders: [order('tax', { status: 'approved' }), order('paid')] }).looksPaid(tax())).toEqual({})
    expect(await world({ rows, orders: [order('paid', { matched_transaction_id: 'tx', requested_execution_date: '2026-10-01' })] }).looksPaid(tax())).toEqual({})
    // A second row is nobody's, and a payment never signed takes none.
    expect(await world({ rows: [...rows, debit('again', '2026-11-13')], orders: [order('paid')] }).looksPaid(tax())).toEqual({ tax: said('2026-11-13') })
    expect(await world({ rows, orders: [order('tax', { status: 'approved' }), order('cancelled', { status: 'cancelled' })] }).looksPaid(tax())).toEqual({ tax: said('2026-11-12') })
  })

  it('answers each of several by its own OCR and amount, in one read of the rows', async () => {
    const { db, looksPaid } = world({ rows: [debit('tx', '2026-11-12'), debit('other', '2026-11-12', { amount: -500 })] })
    expect(await looksPaid(tax(), tax({ id: 'small', amount: 500 }), tax({ id: 'elsewhere', reference: OTHER_OCR }))).toEqual({ tax: said('2026-11-12'), small: said('2026-11-12') })
    expect(db.findCalls('transactions', 'select')).toHaveLength(1)
  })

  it('reads nothing for a payment of something else, or a tax payment without an OCR, and no payments when no row fits', async () => {
    const other = world({ rows: [debit('tx', '2026-11-12')] })
    expect(await other.looksPaid(tax({ purpose: 'manual' }), tax({ reference_type: 'message' }))).toEqual({})
    expect(other.db.calls).toEqual([])

    const { db, looksPaid } = world({ rows: [debit('tx', '2026-11-12', { reference: OTHER_OCR })] })
    expect(await looksPaid(tax())).toEqual({})
    expect(db.tables()).toEqual(['transactions'])
  })

  it.each(['transactions', 'payment_orders'])('never throws: says nothing when %s cannot be read', async (unread) => {
    const { db, looksPaid } = world({ rows: [debit('tx', '2026-11-12')] })
    db.setTable(unread, { data: null, error: { message: 'boom' } })
    expect(await looksPaid(tax())).toEqual({})
  })
})
