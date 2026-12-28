import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createReskontraClient, type ReskontraTables } from '@/tests/reskontra-rpc-port'
import { buildCreditNoteLines, buildInvoiceRegistrationLines, type InvoiceRegistrationLinesSource } from '@/lib/bookkeeping/invoice-lines'
import { roundOre } from '@/lib/money'
import type { CreateJournalEntryLineInput, InvoiceItem } from '@/types'

/**
 * The kundreskontra against 1510 when the issue verifikat books the
 * öresavrundning. The ledger side is built from the real line builders (the
 * issue and the credit) plus the payments the doors book, and 1510 is summed
 * from those lines, independently of the reskontra; the register side reads
 * the same books through the get_ar_ledger_invoices and
 * invoice_issue_receivable_sek ports. The two must agree on the öre, with
 * invoices issued before the change (1510 at the exact total) open beside new
 * ones. Real Postgres runs the same judge in
 * tests/pg/invoice-issue-receivable-sek.pg.test.ts.
 */

let tables: ReskontraTables
const { supabase } = createReskontraClient(() => tables)

vi.mock('../trial-balance', () => ({ closingBalanceOf: vi.fn() }))

import { closingBalanceOf } from '../trial-balance'
import { generateARReconciliation } from '../ar-reconciliation'
import { generateARLedger } from '../ar-ledger'

function item(net: number, vat: number, overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: `item-${net}`,
    invoice_id: 'x',
    sort_order: 0,
    description: 'Konsult',
    quantity: 1,
    unit: 'st',
    unit_price: net,
    line_total: net,
    vat_rate: 25,
    vat_amount: vat,
    ...overrides,
  } as InvoiceItem
}

function source(id: string, net: number, vat: number, overrides: Partial<InvoiceRegistrationLinesSource> = {}): InvoiceRegistrationLinesSource {
  return {
    id,
    invoice_number: id,
    currency: 'SEK',
    exchange_rate: null,
    vat_treatment: 'standard_25',
    subtotal: net,
    vat_amount: vat,
    total: roundOre(net + vat),
    items: [item(net, vat)],
    ...overrides,
  }
}

interface Books {
  invoices: Record<string, unknown>[]
  journal_entries: Record<string, unknown>[]
  journal_entry_lines: Record<string, unknown>[]
  invoice_payments: Record<string, unknown>[]
}

const emptyBooks = (): Books => ({ invoices: [], journal_entries: [], journal_entry_lines: [], invoice_payments: [] })

function post(books: Books, entryId: string, lines: CreateJournalEntryLineInput[], entryDate = '2026-03-01') {
  books.journal_entries.push({ id: entryId, status: 'posted', entry_date: entryDate })
  lines.forEach((l, i) => books.journal_entry_lines.push({ id: `${entryId}-${i}`, journal_entry_id: entryId, ...l }))
}

/** 1510 and 1513 summed from the voucher lines, up to a date: the ledger side. */
function receivableBalance(books: Books, asOf = '9999-12-31'): number {
  const dated = new Set(books.journal_entries.filter((e) => String(e.entry_date) <= asOf).map((e) => e.id))
  return roundOre(
    books.journal_entry_lines
      .filter((l) => dated.has(l.journal_entry_id) && (l.account_number === '1510' || l.account_number === '1513'))
      .reduce((s, l) => s + Number(l.debit_amount) - Number(l.credit_amount), 0),
  )
}

async function reconcile(books: Books) {
  tables = books as unknown as ReskontraTables
  vi.mocked(closingBalanceOf).mockResolvedValue(receivableBalance(books))
  return generateARReconciliation(supabase, 'company-1', 'period-1')
}

/** An invoice issued now (1510 at Att betala) or before the change (exact total). */
function issue(books: Books, inv: InvoiceRegistrationLinesSource, issuedWithRounding: boolean, row: Record<string, unknown> = {}) {
  const lines = buildInvoiceRegistrationLines(inv, 'aktiebolag', null, issuedWithRounding ? { oreRounding: { company: null } } : {})
  post(books, `je-${inv.id}`, lines, (row.invoice_date as string | undefined) ?? '2026-03-01')
  books.invoices.push({
    id: inv.id,
    invoice_number: inv.invoice_number,
    customer_id: 'cust-1',
    invoice_date: '2026-03-01',
    due_date: '2026-03-31',
    status: 'sent',
    total: inv.total,
    paid_amount: 0,
    currency: 'SEK',
    ore_rounding: true,
    deduction_total: inv.deduction_total ?? 0,
    journal_entry_id: `je-${inv.id}`,
    ...row,
  })
  return lines
}

/** A payment verifikat: the bank against 1510, and 3740 for the öre the issue did not book. */
function pay(books: Books, entryId: string, bank: number, cleared: number, date = '2026-03-20') {
  const ore = roundOre(cleared - bank)
  post(books, entryId, [
    { account_number: '1930', debit_amount: bank, credit_amount: 0 },
    { account_number: '1510', debit_amount: 0, credit_amount: cleared },
    ...(ore !== 0 ? [{ account_number: '3740', debit_amount: ore > 0 ? ore : 0, credit_amount: ore < 0 ? -ore : 0 }] : []),
  ], date)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('kundreskontra and 1510 with the öresavrundning booked at issue', () => {
  it('an open 999,75 issued as 1 000 owes 1 000, as 1510 carries', async () => {
    const books = emptyBooks()
    issue(books, source('F-1', 799.8, 199.95), true)

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(1000)
    expect(result.ar_ledger_total).toBe(1000)
    expect(result.is_reconciled).toBe(true)

    const ledger = await generateARLedger(supabase, 'company-1')
    const row = ledger.entries[0].invoices[0]
    // The row reads as the invoice asks: Att betala 1 000, nothing paid.
    expect(row).toMatchObject({ total: 1000, paid_amount: 0, outstanding: 1000 })
  })

  it('old invoices booked at the exact total stay as they are beside new ones, up and down', async () => {
    const books = emptyBooks()
    issue(books, source('F-old', 799.8, 199.95), false)
    issue(books, source('F-up', 799.8, 199.95), true)
    issue(books, source('F-down', 800.32, 200.08), true)

    const result = await reconcile(books)
    // 999,75 exact + 1 000 (999,75 rounded up) + 1 000 (1 000,40 rounded down)
    expect(result.account_1510_balance).toBe(2999.75)
    expect(result.ar_ledger_total).toBe(2999.75)
    expect(result.is_reconciled).toBe(true)
  })

  it('a part payment leaves what 1510 carries open; the settling payment leaves nothing', async () => {
    const books = emptyBooks()
    issue(books, source('F-1', 799.8, 199.95), true, { status: 'partially_paid', paid_amount: 500 })
    pay(books, 'je-pay-1', 500, 500)

    const open = await reconcile(books)
    expect(open.account_1510_balance).toBe(500)
    expect(open.ar_ledger_total).toBe(500)

    // The rest: the bank 500 clears what 1510 carries, no 3740.
    pay(books, 'je-pay-2', 500, 500)
    books.invoices[0] = { ...books.invoices[0], status: 'paid', paid_amount: 999.75 }
    const settled = await reconcile(books)
    expect(settled.account_1510_balance).toBe(0)
    expect(settled.ar_ledger_total).toBe(0)
    expect(settled.is_reconciled).toBe(true)
  })

  it('a full credit of a rounded invoice, mirrored, settles on 1510 and in the reskontra', async () => {
    const books = emptyBooks()
    issue(books, source('F-1', 799.8, 199.95), true, { status: 'credited' })
    const credit = source('KF-1', -799.8, -199.95)
    post(books, 'je-KF-1', buildCreditNoteLines(credit, 'aktiebolag', 'A-1', { oreRounding: { mirror: 0.25 } }), '2026-03-05')
    books.invoices.push({
      id: 'KF-1', invoice_number: 'KF-1', customer_id: 'cust-1', invoice_date: '2026-03-05', due_date: '2026-03-05',
      status: 'sent', total: -999.75, paid_amount: 0, currency: 'SEK', deduction_total: 0,
      credited_invoice_id: 'F-1', journal_entry_id: 'je-KF-1',
    })

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(0)
    expect(result.ar_ledger_total).toBe(0)
    expect(result.is_reconciled).toBe(true)
  })

  it('across a bokslut: an invoice open on the balansdag and paid after owes 1 000 on that day', async () => {
    const books = emptyBooks()
    issue(books, source('F-1', 799.8, 199.95), true, {
      invoice_date: '2025-12-20',
      status: 'paid',
      paid_amount: 999.75,
      paid_at: '2026-01-10T09:00:00Z',
    })
    pay(books, 'je-pay', 1000, 1000, '2026-01-10')
    books.invoice_payments.push({ id: 'pay-1', invoice_id: 'F-1', amount: 999.75, payment_date: '2026-01-10', journal_entry_id: 'je-pay' })
    tables = books as unknown as ReskontraTables

    const ledger = await generateARLedger(supabase, 'company-1', '2025-12-31')
    // The issue verifikat (dated in 2025) put 1 000 on 1510 and the öre in 2025's result.
    expect(ledger.total_outstanding).toBe(1000)
    expect(receivableBalance(books, '2025-12-31')).toBe(1000)
    expect(receivableBalance(books)).toBe(0)
  })

  it('ROT/RUT keeps the exact total at issue, and the reskontra reads it as before', async () => {
    const books = emptyBooks()
    const rut = source('F-rut', 670, 167.5, {
      deduction_total: 418,
      items: [item(670, 167.5, { deduction_type: 'rut', deduction_amount: 418 })],
    })
    issue(books, rut, true)

    const result = await reconcile(books)
    // 419,50 on 1510 (837,50 less 418) and 418 on 1513
    expect(result.account_1510_balance).toBe(837.5)
    expect(result.ar_ledger_total).toBe(837.5)
    expect(result.is_reconciled).toBe(true)
  })

  it('ROT/RUT with öre booked at issue by hand, paid, then the deduction refused: the reskontra reads as before', async () => {
    // An imported issue: 1510 1 401, 1513 600, Cr 3740 0,50 (rounded 2 000,50
    // up). The customer pays 1 401; Skatteverket refuses, 600 moves onto 1510.
    const books = emptyBooks()
    post(books, 'je-F-rot', [
      { account_number: '1510', debit_amount: 1401, credit_amount: 0 },
      { account_number: '1513', debit_amount: 600, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 1600.4 },
      { account_number: '2611', debit_amount: 0, credit_amount: 400.1 },
      { account_number: '3740', debit_amount: 0, credit_amount: 0.5 },
    ] as CreateJournalEntryLineInput[])
    books.invoices.push({
      id: 'F-rot', invoice_number: 'F-rot', customer_id: 'cust-1', invoice_date: '2026-03-01', due_date: '2026-03-31',
      status: 'partially_paid', total: 2000.5, paid_amount: 1400.5, currency: 'SEK', deduction_total: 600,
      deduction_reclaimed_total: 600, journal_entry_id: 'je-F-rot',
    })
    // The doors cleared 1 401 (what 1510 carried); the refusal moved 1513 onto 1510.
    post(books, 'je-pay-rot', [
      { account_number: '1930', debit_amount: 1401, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1401 },
    ] as CreateJournalEntryLineInput[])
    post(books, 'je-reclaim', [
      { account_number: '1510', debit_amount: 600, credit_amount: 0 },
      { account_number: '1513', debit_amount: 0, credit_amount: 600 },
    ] as CreateJournalEntryLineInput[])

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(600)
    // Not 600,50: no issue öre is counted on a ROT/RUT invoice.
    expect(result.ar_ledger_total).toBe(600)
  })
})

describe('a rounded invoice credited in parts', () => {
  /** A credit of part of F-1, or with `mirror` the last of it, which takes the öre back. */
  function credit(books: Books, id: string, net: number, vat: number, mirror = 0, date = '2026-03-05') {
    post(books, `je-${id}`, buildCreditNoteLines(source(id, -net, -vat), 'aktiebolag', 'A-1', mirror ? { oreRounding: { mirror } } : {}), date)
    books.invoices.push({
      id, invoice_number: id, customer_id: 'cust-1', invoice_date: date, due_date: date,
      status: 'sent', total: -roundOre(net + vat), paid_amount: 0, currency: 'SEK', deduction_total: 0,
      credited_invoice_id: 'F-1', journal_entry_id: `je-${id}`,
    })
  }
  const set = (books: Books, id: string, row: Record<string, unknown>) =>
    Object.assign(books.invoices.find((inv) => inv.id === id)!, row)
  /** The credit note's credit paid back: what 1510 carries for it, and its own total settled. */
  function refund(books: Books, id: string, amount: number) {
    post(books, `je-refund-${id}`, [
      { account_number: '1510', debit_amount: amount, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: amount },
    ], '2026-03-25')
    set(books, id, { paid_amount: books.invoices.find((inv) => inv.id === id)!.total })
  }
  /** 999,75 issued as 1 000: 799,80 + 199,95 and 0,25 on 3740. */
  function rounded(row: Record<string, unknown> = {}): Books {
    const books = emptyBooks()
    issue(books, source('F-1', 799.8, 199.95), true, row)
    return books
  }
  // 299,93 of it, then the other 699,82.
  const first = (books: Books) => credit(books, 'KR-F-1-1', 239.94, 59.99)
  const last = (books: Books) => credit(books, 'KR-F-1-2', 559.86, 139.96, 0.25)
  /** Both sides of the tie-out, each from its own source, at `expected`. */
  async function both(books: Books, expected: number) {
    const result = await reconcile(books)
    expect({ ledger: result.account_1510_balance, reskontra: result.ar_ledger_total }).toEqual({ ledger: expected, reskontra: expected })
  }

  it('unpaid: the rest is what 1510 carries, then nothing', async () => {
    const books = rounded()
    first(books)
    await both(books, 700.07)
    const { entries } = await generateARLedger(supabase, 'company-1')
    expect(entries[0].invoices).toEqual([expect.objectContaining({ invoice_id: 'F-1', outstanding: 700.07 })])

    last(books)
    set(books, 'F-1', { status: 'credited' })
    await both(books, 0)
  })

  it('the rest paid, in one payment or two: nothing is left', async () => {
    const books = rounded()
    first(books)
    pay(books, 'je-pay-1', 200, 200)
    set(books, 'F-1', { status: 'partially_paid', paid_amount: 200 })
    await both(books, 500.07)

    // The bank gets 500; 1510 gives up the 500,07 it carries.
    pay(books, 'je-pay-2', 500, 500.07)
    set(books, 'F-1', { status: 'paid', paid_amount: 699.82 })
    await both(books, 0)
  })

  it('the rest paid and then credited: 700,07 is the customer\'s to get back, then nothing', async () => {
    const books = rounded({ status: 'paid', paid_amount: 699.82 })
    first(books)
    pay(books, 'je-pay', 700.07, 700.07)
    await both(books, 0)

    last(books)
    set(books, 'F-1', { status: 'credited' })
    await both(books, -700.07)
    refund(books, 'KR-F-1-2', 700.07)
    await both(books, 0)
  })

  it('paid at 1 000 and credited in two: 299,93 and 700,07 back, the 1 000 that came in', async () => {
    const books = rounded({ status: 'paid', paid_amount: 999.75 })
    pay(books, 'je-pay', 1000, 1000)
    first(books)
    await both(books, -299.93)
    refund(books, 'KR-F-1-1', 299.93)
    await both(books, 0)

    last(books)
    set(books, 'F-1', { status: 'credited' })
    await both(books, -700.07)
    refund(books, 'KR-F-1-2', 700.07)
    await both(books, 0)
  })

  it('the payment reversed after the credit: the rest is open again, or all of it once the credit was paid back', async () => {
    const reversed = (books: Books) => {
      post(books, 'je-storno', [
        { account_number: '1510', debit_amount: 1000, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ], '2026-03-28')
      set(books, 'F-1', { status: 'sent', paid_amount: 0 })
    }
    const open = rounded({ status: 'paid', paid_amount: 999.75 })
    pay(open, 'je-pay', 1000, 1000)
    first(open)
    reversed(open)
    await both(open, 700.07)

    const paidBack = rounded({ status: 'paid', paid_amount: 999.75 })
    pay(paidBack, 'je-pay', 1000, 1000)
    first(paidBack)
    refund(paidBack, 'KR-F-1-1', 299.93)
    reversed(paidBack)
    await both(paidBack, 1000)
  })

  it('rounded down, the last credit of whole kronor: 699,60 and then nothing', async () => {
    // 1 000,40 issued as 1 000; 300,40 credited, then 700,00 with 0,40 less off 1510.
    const books = emptyBooks()
    issue(books, source('F-1', 800.32, 200.08), true)
    credit(books, 'KR-F-1-1', 240.32, 60.08)
    await both(books, 699.6)
    credit(books, 'KR-F-1-2', 560, 140, -0.4)
    set(books, 'F-1', { status: 'credited' })
    await both(books, 0)
  })

  it('an invoice issued at its exact total, credited in part: the exact rest', async () => {
    const books = emptyBooks()
    issue(books, source('F-1', 799.8, 199.95), false)
    first(books)
    await both(books, 699.82)
  })

  it('as of a day between the credit and the payment: what 1510 carried that day', async () => {
    const books = rounded({ status: 'paid', paid_amount: 699.82, paid_at: '2026-03-20T09:00:00Z' })
    first(books)
    pay(books, 'je-pay', 700.07, 700.07, '2026-03-20')
    books.invoice_payments.push({ id: 'pay-1', invoice_id: 'F-1', amount: 699.82, payment_date: '2026-03-20', journal_entry_id: 'je-pay' })
    tables = books as unknown as ReskontraTables

    expect((await generateARLedger(supabase, 'company-1', '2026-03-10')).total_outstanding).toBe(700.07)
    expect(receivableBalance(books, '2026-03-10')).toBe(700.07)
    expect((await generateARLedger(supabase, 'company-1', '2026-03-31')).total_outstanding).toBe(0)
    expect(receivableBalance(books, '2026-03-31')).toBe(0)
  })
})

describe('a mirrored kreditfaktura used against another invoice (link_invoice_to_voucher)', () => {
  /** A paid 999,75 issued as 1 000, then credited: the customer is owed 1 000 on 1510. */
  function creditOfPaid(books: Books) {
    issue(books, source('F-A', 799.8, 199.95), true, { status: 'credited', paid_amount: 999.75 })
    pay(books, 'je-pay-A', 1000, 1000)
    books.invoice_payments.push({ id: 'p-0', invoice_id: 'F-A', amount: 999.75, payment_date: '2026-03-20', journal_entry_id: 'je-pay-A', currency: 'SEK' })
    post(books, 'je-KF-A', buildCreditNoteLines(source('KF-A', -799.8, -199.95), 'aktiebolag', 'A-1', { oreRounding: { mirror: 0.25 } }), '2026-03-25')
    books.invoices.push({
      id: 'KF-A', invoice_number: 'KF-A', customer_id: 'cust-1', invoice_date: '2026-03-25', due_date: '2026-03-25',
      status: 'sent', total: -999.75, paid_amount: 0, currency: 'SEK', deduction_total: 0,
      credited_invoice_id: 'F-A', journal_entry_id: 'je-KF-A',
    })
  }

  it('the credit owes the customer 1 000, as 1510 says', async () => {
    const books = emptyBooks()
    creditOfPaid(books)
    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(-1000)
    expect(result.ar_ledger_total).toBe(-1000)
  })

  it('used in full against a rounded 999,75: the row says 999,75, the credit is used up, nothing is left', async () => {
    const books = emptyBooks()
    creditOfPaid(books)
    // The link settles B in full on what its 151x carries: the row is B's remainder.
    issue(books, source('F-B', 799.8, 199.95), true, { status: 'paid', paid_amount: 999.75 })
    books.invoice_payments.push({ id: 'p-1', invoice_id: 'F-B', amount: 999.75, payment_date: '2026-03-25', journal_entry_id: 'je-KF-A', currency: 'SEK' })

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(0)
    expect(result.ar_ledger_total).toBe(0)
    expect(result.is_reconciled).toBe(true)
  })

  it('used in full against a whole-krona 1 000: nothing is left', async () => {
    const books = emptyBooks()
    creditOfPaid(books)
    issue(books, source('F-C', 800, 200), true, { status: 'paid', paid_amount: 1000 })
    books.invoice_payments.push({ id: 'p-1', invoice_id: 'F-C', amount: 1000, payment_date: '2026-03-25', journal_entry_id: 'je-KF-A', currency: 'SEK' })

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(0)
    expect(result.ar_ledger_total).toBe(0)
  })

  it('used against a larger rounded invoice: the invoice keeps what 1510 carries for it', async () => {
    const books = emptyBooks()
    creditOfPaid(books)
    issue(books, source('F-D', 999.8, 249.95), true, { status: 'partially_paid', paid_amount: 1000 })
    books.invoice_payments.push({ id: 'p-1', invoice_id: 'F-D', amount: 1000, payment_date: '2026-03-25', journal_entry_id: 'je-KF-A', currency: 'SEK' })

    const result = await reconcile(books)
    // 1 249,75 issued as 1 250, less the credit of 1 000.
    expect(result.account_1510_balance).toBe(250)
    expect(result.ar_ledger_total).toBe(250)
  })

  it('a share of 999,75 against a larger rounded invoice uses 999,75 of the credit: 0,25 is left, as 1510 says', async () => {
    const books = emptyBooks()
    creditOfPaid(books)
    // 1 249,75 issued as 1 250. The link states a share of 999,75: a part
    // payment, so the row is 999,75 and the verifikat keeps 0,25 for later.
    issue(books, source('F-D', 999.8, 249.95), true, { status: 'partially_paid', paid_amount: 999.75 })
    books.invoice_payments.push({ id: 'p-1', invoice_id: 'F-D', amount: 999.75, payment_date: '2026-03-25', journal_entry_id: 'je-KF-A', currency: 'SEK' })

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(250)
    expect(result.ar_ledger_total).toBe(250)
  })

  it('two links: what the verifikat had left is read in the order the links were made, not by id', async () => {
    const books = emptyBooks()
    creditOfPaid(books)
    // First a share of 500 to X (whole kronor); then, with 500 left, B
    // (499,75 issued as 500) is settled in full on what its 1510 carries.
    // The row ids (the order the ledger read lists the links in) sort the
    // other way round from when the rows were made.
    issue(books, source('F-X', 400, 100), true, { status: 'paid', paid_amount: 500 })
    issue(books, source('F-B2', 399.8, 99.95), true, { status: 'paid', paid_amount: 499.75 })
    books.invoice_payments.push(
      { id: 'p-1', invoice_id: 'F-B2', amount: 499.75, payment_date: '2026-03-25', journal_entry_id: 'je-KF-A', currency: 'SEK', created_at: '2026-03-25T11:00:00Z' },
      { id: 'p-2', invoice_id: 'F-X', amount: 500, payment_date: '2026-03-25', journal_entry_id: 'je-KF-A', currency: 'SEK', created_at: '2026-03-25T10:00:00Z' },
    )

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(0)
    expect(result.ar_ledger_total).toBe(0)
  })

  it('a share of 999,75 against an exact old invoice leaves 0,25 of credit, as 1510 does', async () => {
    const books = emptyBooks()
    creditOfPaid(books)
    issue(books, source('F-E', 799.8, 199.95), false, { status: 'paid', paid_amount: 999.75 })
    books.invoice_payments.push({ id: 'p-1', invoice_id: 'F-E', amount: 999.75, payment_date: '2026-03-25', journal_entry_id: 'je-KF-A', currency: 'SEK' })

    const result = await reconcile(books)
    expect(result.account_1510_balance).toBe(-0.25)
    expect(result.ar_ledger_total).toBe(-0.25)
  })
})
