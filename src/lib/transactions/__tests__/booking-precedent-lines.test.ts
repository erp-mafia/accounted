/**
 * "As last time" on several lines (../booking-precedent.ts precedentLines):
 * the lines of the verifikat that booked the newest earlier row of the same
 * counterparty and amount, for a booking no one account states, with the
 * bank leg on the row's own ledger; and the reads that find them.
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import {
  loadPrecedentLines,
  precedentLines,
  type PrecedentBooking,
  type PrecedentEvidence,
  type PrecedentLine,
} from '../booking-precedent'

const COMPANY = 'company-1'
const log = createLogger('test/precedent-lines')

const line = (account: string, debit: number, credit: number): PrecedentLine => ({ account, debit, credit })

let seq = 0
function booking(lines: PrecedentLine[], over: Partial<PrecedentBooking> = {}): PrecedentBooking {
  seq += 1
  return {
    transaction_id: `earlier-${seq}`,
    date: '2026-06-01',
    amount: -14614,
    journal_entry_id: `entry-${seq}`,
    settlement_ledger: null,
    lines,
    ...over,
  }
}

/** Pension with särskild löneskatt, paid from the bank: no one account states it. */
const pension = (bank = '1930') => [line('7412', 14614, 0), line('7533', 3546, 0), line('2514', 0, 3546), line(bank, 0, 14614)]

const row = makeTransaction({ id: 'tx-open', amount: -14614, currency: 'SEK', merchant_name: null, description: 'Livbolaget', original_description: 'Livbolaget' })

/** Every booking made by a person, no invoice's, held by its row alone; `over` changes that. */
function evidence(bookings: PrecedentBooking[], over: Partial<PrecedentEvidence> = {}): PrecedentEvidence {
  return {
    sources: new Map(bookings.map((b) => [b.journal_entry_id, 'manual'])),
    invoiceVerifikat: new Set(),
    shared: new Set(),
    ...over,
  }
}

describe('precedentLines', () => {
  it('replays the newest same-amount verifikat on several lines, with the count of the same lines', () => {
    const nov = booking(pension(), { date: '2026-11-02' })
    const oct = booking(pension(), { date: '2026-10-01' })
    const sep = booking([line('7412', 14614, 0), line('1930', 0, 14614)], { date: '2026-09-01' })
    const other = booking(pension(), { date: '2026-08-01', amount: -22476 })
    const all = [nov, oct, sep, other]

    expect(precedentLines(row, all, '1930', evidence(all))).toEqual({
      journal_entry_id: nov.journal_entry_id,
      transaction_id: nov.transaction_id,
      date: '2026-11-02',
      lines: pension(),
      bank_account: '1930',
      seen_count: 2,
    })
  })

  it('counts only the earlier bookings it could have replayed', () => {
    const nov = booking(pension())
    const run = booking(pension())
    const paidByInvoice = booking(pension())
    const all = [nov, run, paidByInvoice]
    const books = evidence(all, {
      sources: new Map([
        [nov.journal_entry_id, 'manual'],
        [run.journal_entry_id, 'salary_payment'],
        [paidByInvoice.journal_entry_id, 'import'],
      ]),
      invoiceVerifikat: new Set([paidByInvoice.journal_entry_id]),
    })
    expect(precedentLines(row, all, '1930', books)?.seen_count).toBe(1)
  })

  it('puts the bank leg on the row’s own ledger, a card’s too', () => {
    const earlier = booking(pension('1930'), { settlement_ledger: '1930' })
    expect(precedentLines(row, [earlier], '1940', evidence([earlier]))?.lines).toEqual(pension('1940'))
    const onCard = booking(pension('2890'), { settlement_ledger: '2890' })
    expect(precedentLines(row, [onCard], '2890', evidence([onCard]))?.lines).toEqual(pension('2890'))
  })

  it('reads money in the same way, and never a booking of the opposite direction', () => {
    const income = makeTransaction({ id: 'tx-in', amount: 1250, currency: 'SEK' })
    const lines = [line('1930', 1250, 0), line('3041', 0, 800), line('3042', 0, 200), line('2611', 0, 250)]
    const sale = booking(lines, { amount: 1250 })
    expect(precedentLines(income, [sale], '1930', evidence([sale]))?.lines).toEqual(lines)

    const refund = makeTransaction({ id: 'tx-refund', amount: -1250, currency: 'SEK' })
    expect(precedentLines(refund, [sale], '1930', evidence([sale]))).toBeNull()
  })

  it('replays a reverse charge with the basis pair it was booked with, and an öre line', () => {
    const outsideEu = [
      line('5420', 14614, 0),
      line('4531', 14614, 0),
      line('4598', 0, 14614),
      line('2645', 3653.5, 0),
      line('2614', 0, 3653.5),
      line('1930', 0, 14614),
    ]
    const rounded = [line('6110', 14613.6, 0), line('3740', 0.4, 0), line('1930', 0, 14614)]
    for (const lines of [outsideEu, rounded]) {
      const earlier = booking(lines, { settlement_ledger: '1930' })
      expect(precedentLines(row, [earlier], '1930', evidence([earlier]))?.lines).toEqual(lines)
    }
  })

  it('has none for another amount', () => {
    const earlier = booking(pension(), { amount: -14615 })
    expect(precedentLines(row, [earlier], '1930', evidence([earlier]))).toBeNull()
  })

  it('has none when the newest same-amount booking is on one account: the one-account precedent states it', () => {
    const oneAccount = booking([line('7412', 14614, 0), line('1930', 0, 14614)], { date: '2026-11-02' })
    const older = booking(pension(), { date: '2026-10-01' })
    expect(precedentLines(row, [oneAccount, older], '1930', evidence([oneAccount, older]))).toBeNull()
  })

  it('has none when the newest same-amount booking settles an invoice, or an invoice points at it', () => {
    const paid = booking([line('2440', 14614, 0), line('1930', 0, 14614)], { date: '2026-11-02' })
    const older = booking(pension(), { date: '2026-10-01' })
    expect(precedentLines(row, [paid, older], '1930', evidence([paid, older]))).toBeNull()

    // Kontantmetoden: the payment verifikat books the cost itself, and the invoice points at it.
    const cashMethod = booking(pension(), { date: '2026-11-02' })
    const books = evidence([cashMethod, older], { invoiceVerifikat: new Set([cashMethod.journal_entry_id]) })
    expect(precedentLines(row, [cashMethod, older], '1930', books)).toBeNull()
  })

  it('has none when a flow other than a person, an agent or an import made the newest one', () => {
    const run = booking(pension(), { date: '2026-11-02' })
    const older = booking(pension(), { date: '2026-10-01' })
    const books = evidence([run, older], {
      sources: new Map([
        [run.journal_entry_id, 'salary_payment'],
        [older.journal_entry_id, 'manual'],
      ]),
    })
    expect(precedentLines(row, [run, older], '1930', books)).toBeNull()
    for (const source of ['manual', 'import', 'bank_transaction']) {
      expect(precedentLines(row, [run], '1930', evidence([run], { sources: new Map([[run.journal_entry_id, source]]) }))).not.toBeNull()
    }
    for (const source of ['correction', 'supplier_invoice_cash_payment']) {
      expect(precedentLines(row, [run], '1930', evidence([run], { sources: new Map([[run.journal_entry_id, source]]) }))).toBeNull()
    }
    expect(precedentLines(row, [run], '1930', evidence([run], { sources: new Map() }))).toBeNull()
  })

  it('has none when the verifikat’s bank side is not that one row', () => {
    // A samlingsverifikat: the bank moves by more than the row.
    const batch = booking([line('7412', 29228, 0), line('7533', 7092, 0), line('2514', 0, 7092), line('1930', 0, 29228)])
    expect(precedentLines(row, [batch], '1930', evidence([batch]))).toBeNull()
    // Another bank row holds the verifikat too.
    const held = booking(pension())
    expect(precedentLines(row, [held], '1930', evidence([held], { shared: new Set([held.journal_entry_id]) }))).toBeNull()
    // One verifikat over the bank row and a card row of the same day.
    const withCard = booking([...pension(), line('6110', 500, 0), line('2890', 0, 500)])
    expect(precedentLines(row, [withCard], '1930', evidence([withCard]))).toBeNull()
    // Two own cash ledgers: a transfer.
    const transfer = booking([line('7412', 14614, 0), line('1940', 14614, 0), line('1930', 0, 14614), line('1940', 0, 14614)])
    expect(precedentLines(row, [transfer], '1930', evidence([transfer]))).toBeNull()
  })

  it('never reads the row itself, and a zero row has none', () => {
    const self = booking(pension(), { transaction_id: row.id })
    expect(precedentLines(row, [self], '1930', evidence([self]))).toBeNull()
    const zero = makeTransaction({ id: 'tx-zero', amount: 0, currency: 'SEK' })
    const nil = booking(pension(), { amount: 0 })
    expect(precedentLines(zero, [nil], '1930', evidence([nil]))).toBeNull()
  })

  it('leaves out lines without an amount, and has none for a line on both sides', () => {
    const earlier = booking([...pension(), line('7690', 0, 0)])
    expect(precedentLines(row, [earlier], '1930', evidence([earlier]))?.lines).toEqual(pension())
    const twoSided = booking([line('7412', 14614, 0), line('7533', 3546, 100), line('2514', 0, 3446), line('1930', 0, 14614)])
    expect(precedentLines(row, [twoSided], '1930', evidence([twoSided]))).toBeNull()
  })
})

describe('loadPrecedentLines', () => {
  interface Books {
    sources?: Record<string, string>
    cashAccounts?: Record<string, string>
    /** Verifikat a supplier invoice's payment points at. */
    supplierPayments?: string[]
    /** Rows holding a verifikat by pointer: [transaction id, verifikat id]. */
    pointers?: Array<[string, string]>
  }
  function ledger(books: Books = {}) {
    const inIds = (chain: Array<{ method: string; args: unknown[] }>) => (chain.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
    return createTableMockSupabase({
      journal_entries: (chain) => ({
        data: inIds(chain)
          .filter((id) => books.sources?.[id])
          .map((id) => ({ id, source_type: books.sources![id] })),
        error: null,
      }),
      cash_accounts: (chain) => {
        const id = chain.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1] as string
        return { data: books.cashAccounts?.[id] ? { ledger_account: books.cashAccounts[id], currency: 'SEK' } : null, error: null }
      },
      invoices: { data: [], error: null },
      invoice_payments: { data: [], error: null },
      supplier_invoices: { data: [], error: null },
      supplier_invoice_payments: (chain) => ({
        data: inIds(chain)
          .filter((id) => books.supplierPayments?.includes(id))
          .map((id) => ({ journal_entry_id: id })),
        error: null,
      }),
      transaction_voucher_links: { data: [], error: null },
      transactions: (chain) => ({
        data: (books.pointers ?? [])
          .filter(([, entry]) => inIds(chain).includes(entry))
          .map(([id, entry]) => ({ id, journal_entry_id: entry, amount: -14614, currency: 'SEK', cash_account_id: null })),
        error: null,
      }),
    })
  }
  const load = (mock: ReturnType<typeof ledger>, rows: Parameters<typeof loadPrecedentLines>[2], precedents: Map<string, PrecedentBooking[]>) =>
    loadPrecedentLines(mock.supabase as unknown as SupabaseClient, COMPANY, rows, precedents, log)

  it('reads what the books say of the same-amount verifikat and the row’s ledger, and replays the lines', async () => {
    const nov = booking(pension())
    const oct = booking(pension())
    const onCash = { ...row, cash_account_id: 'cash-1' }
    // Each verifikat is held by the row it booked, and by nothing else.
    const mock = ledger({
      sources: { [nov.journal_entry_id]: 'manual', [oct.journal_entry_id]: 'import' },
      cashAccounts: { 'cash-1': '1940' },
      pointers: [
        [nov.transaction_id, nov.journal_entry_id],
        [oct.transaction_id, oct.journal_entry_id],
      ],
    })

    const out = await load(mock, [onCash], new Map([[row.id, [nov, oct]]]))

    expect(out.get(row.id)).toMatchObject({ lines: pension('1940'), bank_account: '1940', seen_count: 2 })
    expect(mock.findCalls('journal_entries', 'in')).toEqual([['id', [nov.journal_entry_id, oct.journal_entry_id]]])
    expect(mock.findCalls('journal_entries', 'eq')).toEqual([['company_id', COMPANY]])
  })

  it('has none for a verifikat a supplier invoice’s payment points at, or one another row holds', async () => {
    const paid = booking(pension())
    const paidOut = await load(
      ledger({ sources: { [paid.journal_entry_id]: 'manual' }, supplierPayments: [paid.journal_entry_id] }),
      [row],
      new Map([[row.id, [paid]]]),
    )
    expect(paidOut.size).toBe(0)

    const batch = booking(pension())
    const batchOut = await load(
      ledger({
        sources: { [batch.journal_entry_id]: 'manual' },
        pointers: [
          [batch.transaction_id, batch.journal_entry_id],
          ['another-row', batch.journal_entry_id],
        ],
      }),
      [row],
      new Map([[row.id, [batch]]]),
    )
    expect(batchOut.size).toBe(0)
  })

  it('asks the books nothing for a row in another currency, a routine’s text, or one whose newest booking is on one account', async () => {
    const mock = ledger()
    const foreign = { ...row, id: 'tx-eur', currency: 'EUR' as const }
    const salary = { ...row, id: 'tx-lon', merchant_name: null, description: 'Lön', original_description: 'Lön' }
    const oneAccount = { ...row, id: 'tx-one' }
    const out = await load(
      mock,
      [foreign, salary, oneAccount],
      new Map([
        [foreign.id, [booking(pension())]],
        [salary.id, [booking(pension())]],
        [oneAccount.id, [booking([line('7412', 14614, 0), line('1930', 0, 14614)])]],
      ]),
    )
    expect(out.size).toBe(0)
    expect(mock.calls).toEqual([])
  })

  it('throws on a failed read of the verifikat', async () => {
    const mock = createTableMockSupabase({ journal_entries: { data: null, error: { message: 'timeout' } } })
    await expect(
      loadPrecedentLines(mock.supabase as unknown as SupabaseClient, COMPANY, [row], new Map([[row.id, [booking(pension())]]]), log),
    ).rejects.toThrow('precedent verifikat read failed: timeout')
  })
})
