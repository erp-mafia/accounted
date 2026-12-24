import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { UNLIMITED_RUN } from '@/lib/api/run-budget'
import type { Logger } from '@/lib/logger'
import { createRowsMockSupabase, makeTransaction } from '@/tests/helpers'
import { suggestDayDebits } from '../day-debit'
import type { PaymentOrderRow } from '../types'
import { COMPANY, invoiceFor, order } from './fixtures'

const DAY = '2026-12-08'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => log } as unknown as Logger

const executed = (id: string, amount: number, overrides: Partial<PaymentOrderRow> = {}) =>
  order(id, { status: 'executed', amount, requested_execution_date: DAY, provider_payment_id: `pay-${id}`, executed_at: `${DAY}T06:00:00Z`, ...overrides })

/** The bank's one row for the day: no payee, no OCR, the sum of the three payments. */
const dayRow = (overrides: Record<string, unknown> = {}) => ({
  ...makeTransaction({ id: 'tx-day', company_id: COMPANY, date: DAY, amount: -6724, description: 'INTERNET BET 1', cash_account_id: 'acct-1' }),
  supplier_invoice_id: null,
  import_source: 'open_payments',
  ...overrides,
})

const PAYMENTS = [executed('a', 388), executed('b', 53, { reference_type: 'message', reference: 'Faktura 7' }), executed('c', 6283)]

/** The invoice each payment paid: in the books and still owed in full, but for `changed`. */
const invoicesOf = (orders: PaymentOrderRow[], changed: Record<string, Record<string, unknown>> = {}) =>
  orders
    .filter((o) => o.supplier_invoice_id)
    .map((o) => invoiceFor(o.id, { remaining_amount: o.amount, registration_journal_entry_id: `je-${o.id}`, supplier_invoice_number: `F-${o.id}`, ...changed[o.id] }))

type Tables = Record<string, Record<string, unknown>[]>

function day(orders: PaymentOrderRow[] = PAYMENTS, tables: Tables = {}) {
  const writes: { table: string; method: string; row: unknown }[] = []
  const db = createRowsMockSupabase(
    {
      payment_orders: orders.map((o) => ({ ...o })),
      open_bank_rows: [dayRow()],
      supplier_invoices: invoicesOf(orders),
      company_settings: [{ company_id: COMPANY, accounting_method: 'accrual' }],
      bank_transaction_parts: [],
      payment_match_log: [],
      journal_entries: [],
      supplier_invoice_payments: [],
      transactions: [dayRow()],
      cash_accounts: [{ id: 'acct-1', company_id: COMPANY, ledger_account: '1930', currency: 'SEK', enabled: true }],
      ...tables,
    },
    writes,
  )
  return { db, writes, run: (budget = UNLIMITED_RUN) => suggestDayDebits(db.supabase as unknown as SupabaseClient, log, budget) }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${DAY}T12:00:00Z`))
})
afterEach(() => vi.useRealTimers())

describe('suggestDayDebits', () => {
  it('three payments the bank debited as one row: the row gets them as its parts, each with the invoice it paid', async () => {
    const { run, writes } = day()

    await expect(run()).resolves.toEqual({ suggested: 1, deferred: 0, errors: 0 })

    const stored = writes.find((w) => w.table === 'bank_transaction_parts' && w.method === 'insert')?.row
    expect(stored).toMatchObject([
      { transaction_id: 'tx-day', seq: 1, amount: -388, counterparty_name: 'Derome Bygg AB', reference: '4400112233', message: null, suggested_supplier_invoice_id: 'inv-a' },
      { transaction_id: 'tx-day', seq: 2, amount: -53, reference: null, message: 'Faktura 7', suggested_supplier_invoice_id: 'inv-b' },
      { transaction_id: 'tx-day', seq: 3, amount: -6283, suggested_supplier_invoice_id: 'inv-c' },
    ])
    // Offered to the person as one batch; nothing is booked and no order is touched.
    expect(writes.find((w) => w.table === 'transactions')?.row).toMatchObject({ potential_match_method: 'bankgiro_split' })
    expect(new Set(writes.map((w) => w.table))).toEqual(new Set(['bank_transaction_parts', 'transactions', 'payment_match_log']))
  })

  it.each([
    ['its own debit', { matched_transaction_id: 'tx-own' }],
    ['its payment in the books', { supplier_invoice_payment_id: 'sip-1' }],
  ])('a payment of the day that has %s is not one of the parts', async (_what, settled) => {
    const { run, writes } = day([...PAYMENTS, executed('d', 100, settled)])

    await expect(run()).resolves.toMatchObject({ suggested: 1 })
    expect(writes.find((w) => w.table === 'bank_transaction_parts' && w.method === 'insert')?.row).toHaveLength(3)
  })

  it('payments of the days around it with other amounts do not hold it back', async () => {
    const { run } = day([...PAYMENTS, executed('d', 5066.25, { requested_execution_date: '2026-12-07' }), executed('e', 930, { requested_execution_date: '2026-12-10', status: 'accepted' })])

    await expect(run()).resolves.toMatchObject({ suggested: 1 })
  })

  it.each<[string, PaymentOrderRow[]]>([
    ['another payment of the day is signed and not reported paid yet', [...PAYMENTS, executed('d', 100, { status: 'accepted' })]],
    ['one of the payments of the day after has the same amount', [...PAYMENTS, ...[6724, 100].map((amount, i) => executed(`d${i}`, amount, { requested_execution_date: '2026-12-09', status: 'accepted' }))]],
    ['the payments of the day before add up to the same', [...PAYMENTS, ...['d', 'e'].map((id) => executed(id, 3362, { requested_execution_date: '2026-12-07' }))]],
  ])('the row may be other payments: %s', async (_when, orders) => {
    const { run, writes } = day(orders)

    await expect(run()).resolves.toEqual({ suggested: 0, deferred: 0, errors: 0 })
    expect(writes).toEqual([])
  })

  it('parts a run stored without marking the row are stored again, and the row marked', async () => {
    const { run, writes } = day(PAYMENTS, {
      bank_transaction_parts: PAYMENTS.map((o) => ({ id: `part-${o.id}`, company_id: COMPANY, transaction_id: 'tx-day', provider_part_id: o.end_to_end_id })),
    })

    await expect(run()).resolves.toMatchObject({ suggested: 1 })
    expect(writes.find((w) => w.table === 'transactions')?.row).toMatchObject({ potential_match_method: 'bankgiro_split' })
  })

  it.each<[string, PaymentOrderRow[]]>([
    ['a salary is one of them', [executed('a', 388), executed('b', 6000), executed('lon', 336, { purpose: 'salary', supplier_invoice_id: null })]],
    ['one is not in kronor', [executed('a', 388), executed('b', 6336, { currency: 'EUR' })]],
    ['it is a single payment', [executed('a', 6724)]],
    ['they left from two accounts', [executed('a', 388), executed('b', 6336, { cash_account_id: 'acct-2' })]],
  ])('payments that add up to the row are left to a person: %s', async (_when, orders) => {
    const { run, writes } = day(orders)

    await expect(run()).resolves.toEqual({ suggested: 0, deferred: 0, errors: 0 })
    expect(writes).toEqual([])
  })

  it.each<[string, Tables]>([
    ['two rows have the sum', { open_bank_rows: [dayRow(), dayRow({ id: 'tx-twin' })] }],
    ['the row is of another day', { open_bank_rows: [dayRow({ date: '2026-12-13' })] }],
    ['the row carries the id of another payment of ours', { open_bank_rows: [dayRow({ end_to_end_id: `ACC${'f'.repeat(32)}` })] }],
    ['the row was given its parts before', { open_bank_rows: [dayRow({ potential_match_method: 'bankgiro_split' })] }],
    ['a verifikat is suggested for the row', { open_bank_rows: [dayRow({ potential_journal_entry_id: 'je-9' })] }],
    ['the bank split the row itself', { bank_transaction_parts: [{ id: 'part-1', company_id: COMPANY, transaction_id: 'tx-day', provider_part_id: 'bank-1' }] }],
    ['a person turned one of the invoices down for the row', { payment_match_log: [{ id: 'log-1', company_id: COMPANY, transaction_id: 'tx-day', action: 'suggestion_cleared', supplier_invoice_id: 'inv-b' }] }],
    ['one invoice is paid another way', { supplier_invoices: invoicesOf(PAYMENTS, { b: { status: 'paid', remaining_amount: 0 } }) }],
    ['one invoice is not in the books yet under kontantmetoden', { company_settings: [{ company_id: COMPANY, accounting_method: 'cash' }], supplier_invoices: invoicesOf(PAYMENTS, { b: { registration_journal_entry_id: null } }) }],
  ])('the row is left to a person: %s', async (_when, tables) => {
    const { run, writes } = day(PAYMENTS, tables)

    await expect(run()).resolves.toEqual({ suggested: 0, deferred: 0, errors: 0 })
    expect(writes).toEqual([])
  })

  it.each(['payment_orders', 'open_bank_rows', 'bank_transaction_parts', 'payment_match_log', 'supplier_invoices', 'company_settings'])(
    'a failed read of %s is an error, and nothing is suggested',
    async (table) => {
      const { db, run, writes } = day()
      db.setTable(table, { data: null, error: { message: 'statement timeout' } })

      await expect(run()).resolves.toEqual({ suggested: 0, deferred: 0, errors: 1 })
      expect(writes).toEqual([])
    },
  )

  it('out of time: the payments wait for the next run', async () => {
    const { run, writes } = day()

    await expect(run({ ...UNLIMITED_RUN, allows: () => false })).resolves.toEqual({ suggested: 0, deferred: 3, errors: 0 })
    expect(writes).toEqual([])
  })
})
