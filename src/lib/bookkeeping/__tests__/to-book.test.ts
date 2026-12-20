import { describe, expect, it, vi } from 'vitest'
import {
  toBookAmountLabel,
  toBookIsMoneyIn,
  bankRowMatchHref,
  bookingWalk,
  bookingWalkOfBack,
  bookingWalkRows,
  buildToBookRows,
  pickToBookSuggestion,
  suggestedJournalEntryId,
  toBookRowDoor,
  inToBookFilter,
  opensInBookingScreen,
  readAllToBookBankRows,
  toBookScreenSubject,
  toBookReturnPath,
  toBookDoor,
  toBookCounts,
  toBookPaymentSource,
  toBookShowsPaymentColumn,
  toBookFilterFromSlug,
  toBookListHref,
  toBookShownRows,
  toBookViewOfBack,
  TO_BOOK_FILTERS,
  type ToBookBankCursor,
  type ToBookBankPage,
  type ToBookBankRow,
  type ToBookDocument,
  type ToBookRow,
  type ToBookView,
} from '../to-book'
import { bookingScreenHref, parseBookingScreenBack } from '../booking-screen'

const bank = (over: Partial<ToBookBankRow> = {}): ToBookBankRow => ({
  id: 'tx-1',
  date: '2026-11-18',
  description: 'CLAS OHLSON 123',
  amount: -1249,
  currency: 'SEK',
  cash_account_id: 'ca-1',
  document_id: null,
  ...over,
})

const doc = (over: Partial<ToBookDocument> = {}): ToBookDocument => ({
  id: 'doc-1',
  name: 'Clas Ohlson',
  date: '2026-11-18',
  amount: 1249,
  currency: 'SEK',
  bankMatchTransactionId: null,
  kind: null,
  ...over,
})

describe('buildToBookRows', () => {
  it('shows a document that looks paid by an open bank row on that row, not as its own row', () => {
    const rows = buildToBookRows([bank()], [doc({ bankMatchTransactionId: 'tx-1' })])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'bank', transactionId: 'tx-1', inboxItemId: 'doc-1', underlag: 'found' })
  })

  it('keeps the document a row holds; a document matched to it elsewhere stays its own row', () => {
    const rows = buildToBookRows([bank({ document_id: 'pinned' })], [doc({ bankMatchTransactionId: 'tx-1' })])
    expect(rows.map((r) => [r.kind, r.underlag])).toEqual([
      ['bank', 'attached'],
      ['document', 'document'],
    ])
  })

  it('gives a bank row one found document: the second one stays its own row', () => {
    const rows = buildToBookRows([bank()], [doc({ bankMatchTransactionId: 'tx-1' }), doc({ id: 'doc-2', bankMatchTransactionId: 'tx-1' })])
    expect(rows.filter((r) => r.kind === 'bank')[0].inboxItemId).toBe('doc-1')
    expect(rows.filter((r) => r.kind === 'document').map((r) => r.inboxItemId)).toEqual(['doc-2'])
  })

  it('lists a document whose bank row is not open as its own row, and a bank row with nothing as missing', () => {
    const rows = buildToBookRows([bank({ id: 'tx-2' })], [doc({ bankMatchTransactionId: 'tx-booked' })])
    expect(rows.map((r) => [r.kind, r.underlag])).toEqual([
      ['bank', 'missing'],
      ['document', 'document'],
    ])
  })

  it('orders newest first, rows without a date last', () => {
    const rows = buildToBookRows(
      [bank({ id: 'old', date: '2026-10-01' }), bank({ id: 'new', date: '2026-11-20' })],
      [doc({ id: 'undated', date: null }), doc({ id: 'mid', date: '2026-11-01' })],
    )
    expect(rows.map((r) => r.transactionId ?? r.inboxItemId)).toEqual(['new', 'mid', 'old', 'undated'])
  })
})

describe('filters and counts', () => {
  const rows = buildToBookRows(
    [bank({ id: 'a' }), bank({ id: 'b', document_id: 'd' }), bank({ id: 'c' })],
    [doc({ id: 'x', bankMatchTransactionId: 'c' }), doc({ id: 'y' })],
  )

  it('counts every filter from the same rows', () => {
    expect(toBookCounts(rows)).toEqual({ all: 4, missing: 1, found: 1, suggested: 0, no_bank: 1, skattekonto: 0 })
  })

  it('places each row under the filters it belongs to', () => {
    const found = rows.find((r) => r.transactionId === 'c')!
    expect(inToBookFilter(found, 'found')).toBe(true)
    expect(inToBookFilter(found, 'missing')).toBe(false)
    expect(inToBookFilter(found, 'all')).toBe(true)
  })
})

describe('the Betalning column', () => {
  const skv = { id: 'skv-1', date: '2026-11-12', text: 'Inbetalning', amount: 100 }

  it('is left out when every row on screen comes from the same bank account', () => {
    const rows = buildToBookRows([bank({ id: 'a' }), bank({ id: 'b' }), bank({ id: 'c' })], [])
    expect(toBookShowsPaymentColumn(rows)).toBe(false)
  })

  it('shows as soon as a second account, the skattekonto or a document without a bank row is on screen', () => {
    expect(toBookShowsPaymentColumn(buildToBookRows([bank({ id: 'a' }), bank({ id: 'b', cash_account_id: 'ca-2' })], []))).toBe(true)
    expect(toBookShowsPaymentColumn(buildToBookRows([bank({ id: 'a' })], [], [skv]))).toBe(true)
    expect(toBookShowsPaymentColumn(buildToBookRows([bank({ id: 'a' })], [doc({ id: 'y' })]))).toBe(true)
  })

  it('is left out on a filter that holds one kind only, and on an empty list', () => {
    const rows = buildToBookRows([bank({ id: 'a' })], [doc({ id: 'x' }), doc({ id: 'y' })], [skv])
    expect(toBookShowsPaymentColumn(rows.filter((r) => inToBookFilter(r, 'no_bank')))).toBe(false)
    expect(toBookShowsPaymentColumn(rows.filter((r) => inToBookFilter(r, 'skattekonto')))).toBe(false)
    expect(toBookShowsPaymentColumn([])).toBe(false)
  })

  it('names each source once: a bank row by its account, the rest by their kind', () => {
    const [row] = buildToBookRows([bank({ id: 'a', cash_account_id: 'ca-9' })], [])
    expect(toBookPaymentSource(row)).toBe('bank:ca-9')
    expect(toBookPaymentSource({ kind: 'document', cashAccountId: null })).toBe('document')
    expect(toBookPaymentSource({ kind: 'skattekonto', cashAccountId: null })).toBe('skattekonto')
  })
})

describe('the walk on the booking screen', () => {
  const rows = buildToBookRows(
    [bank({ id: 'a', date: '2026-11-20' }), bank({ id: 'b', date: '2026-11-19', document_id: 'd' }), bank({ id: 'c', date: '2026-11-18' })],
    [doc({ id: 'x', bankMatchTransactionId: 'c' }), doc({ id: 'y', date: '2026-11-21' })],
  )

  it('steps through the bank rows the screen opens, in the list order, skipping found pairs and documents', () => {
    expect(rows.filter(opensInBookingScreen).map((r) => r.transactionId)).toEqual(['a', 'b'])
    expect(bookingWalk(rows, { filter: 'all' })).toEqual(['a', 'b'])
  })

  it('keeps the list filter', () => {
    expect(bookingWalk(rows, { filter: 'missing' })).toEqual(['a'])
    expect(bookingWalk(rows, { filter: 'no_bank' })).toEqual([])
  })
})

describe('a receipt found for a bank row', () => {
  const rows = buildToBookRows(
    [bank({ id: 'a', date: '2026-11-20' }), bank({ id: 'c', date: '2026-11-18' })],
    [doc({ id: 'kvitto', bankMatchTransactionId: 'a', kind: 'receipt' }), doc({ id: 'faktura', bankMatchTransactionId: 'c', kind: 'supplier_invoice' })],
  )
  const receiptRow = rows.find((r) => r.transactionId === 'a')!
  const invoiceRow = rows.find((r) => r.transactionId === 'c')!

  it('opens the bank row on the booking screen with the receipt held as its underlag', () => {
    expect(opensInBookingScreen(receiptRow)).toBe(true)
    expect(toBookScreenSubject(receiptRow)).toEqual({ kind: 'transaction', transactionId: 'a', account: null, foundItemId: 'kvitto' })
    expect(bookingWalk(rows, { filter: 'found' })).toEqual(['a'])
  })

  it('leaves an invoice found for a row to Inkommande', () => {
    expect(invoiceRow.foundKind).toBe('supplier_invoice')
    expect(opensInBookingScreen(invoiceRow)).toBe(false)
  })

  it('opens a row without a found document with nothing held', () => {
    const [plain] = buildToBookRows([bank({ id: 'b' })], [])
    expect(toBookScreenSubject(plain)).toEqual({ kind: 'transaction', transactionId: 'b', account: null })
  })
})

describe('a bank row the product already has a match for', () => {
  const rows = buildToBookRows(
    [
      bank({ id: 'inv', amount: 5000 }),
      bank({ id: 'sup' }),
      bank({ id: 'rot', amount: 9000 }),
      bank({ id: 'out' }),
      bank({ id: 'pay' }),
      bank({ id: 'ver' }),
      bank({ id: 'led' }),
      bank({ id: 'plain' }),
    ],
    [doc({ id: 'receipt', bankMatchTransactionId: 'led', kind: 'receipt' })],
    [],
    {
      invoices: new Map([['inv', { number: '1042' }]]),
      supplierInvoices: new Map([['sup', { number: null }]]),
      rotRut: new Set(['rot']),
      expensePayouts: new Map([['out', { name: 'Kim Ek' }]]),
      salary: new Map([['pay', { journalEntryId: 'je-salary', period: '2026-10' }]]),
      vouchers: new Map([['ver', { journalEntryId: 'je-77', voucher: 'A77' }]]),
      ledger: new Set(['led']),
    },
  )
  const row = (id: string) => rows.find((r) => r.transactionId === id)!

  it('carries the suggestion on the row, and a row without one carries none', () => {
    expect(row('inv').suggestion).toEqual({ kind: 'invoice', number: '1042' })
    expect(row('sup').suggestion).toEqual({ kind: 'supplier_invoice', number: null })
    expect(row('rot').suggestion).toEqual({ kind: 'rot_rut' })
    expect(row('out').suggestion).toEqual({ kind: 'expense_payout', name: 'Kim Ek' })
    expect(row('pay').suggestion).toEqual({ kind: 'salary', journalEntryId: 'je-salary', period: '2026-10' })
    expect(row('ver').suggestion).toEqual({ kind: 'voucher', journalEntryId: 'je-77', voucher: 'A77' })
    expect(row('led').suggestion).toEqual({ kind: 'ledger' })
    expect(row('plain').suggestion).toBeNull()
  })

  it('never opens on the booking screen, where the row would be booked a second time', () => {
    for (const id of ['inv', 'sup', 'rot', 'out', 'pay', 'ver', 'led']) expect(opensInBookingScreen(row(id))).toBe(false)
    expect(opensInBookingScreen(row('plain'))).toBe(true)
    expect(bookingWalk(rows, { filter: 'all' })).toEqual(['plain'])
  })

  it('opens an invoice, a ROT/RUT payout and an utlägg repayment in Bankrader, with the match open', () => {
    for (const id of ['inv', 'sup', 'rot', 'out']) expect(toBookRowDoor(row(id))).toBe('bank_rows')
    expect(bankRowMatchHref('inv')).toBe('/transactions?view=inbox&highlight=inv&open=match')
  })

  it('opens a verifikat suggestion in the matcher, with the verifikat it names picked', () => {
    for (const id of ['pay', 'ver', 'led']) expect(toBookRowDoor(row(id))).toBe('match_voucher')
    expect(suggestedJournalEntryId(row('pay'))).toBe('je-salary')
    expect(suggestedJournalEntryId(row('ver'))).toBe('je-77')
    // The ledger's own answer names no single verifikat: the matcher ranks them.
    expect(suggestedJournalEntryId(row('led'))).toBeNull()
  })

  it('wins over a receipt found for the row: the row is matched, not booked with the receipt', () => {
    expect(row('led').underlag).toBe('found')
    expect(toBookRowDoor(row('led'))).toBe('match_voucher')
  })

  it('leaves the other doors as they were', () => {
    expect(toBookRowDoor(row('plain'))).toBe('screen')
    const others = buildToBookRows(
      [bank({ id: 'paired' })],
      [doc({ id: 'invoice', bankMatchTransactionId: 'paired', kind: 'supplier_invoice' }), doc({ id: 'loose' })],
      [{ id: 'skv-1', date: '2026-11-12', text: 'Moms', amount: -100 }],
    )
    expect(toBookRowDoor(others.find((r) => r.transactionId === 'paired')!)).toBe('inbox')
    expect(toBookRowDoor(others.find((r) => r.key === 'doc:loose')!)).toBe('inbox')
    expect(toBookRowDoor(others.find((r) => r.kind === 'skattekonto')!)).toBe('skattekonto')
  })

  it('has a filter of its own, with its count', () => {
    expect(toBookCounts(rows).suggested).toBe(7)
    expect(rows.filter((r) => inToBookFilter(r, 'suggested')).map((r) => r.transactionId).sort()).toEqual(
      ['inv', 'led', 'out', 'pay', 'rot', 'sup', 'ver'],
    )
    expect(toBookListHref('suggested')).toBe('/att-bokfora?visa=att-matcha')
  })

  it('opens the salary run on a row that pays one nobody has booked, never the booking screen', () => {
    const run = { href: '/salary/runs/run-1', period: '2026-10' }
    const [toBook] = buildToBookRows([bank({ id: 'lon' })], [], [], { salaryToBook: new Map([['lon', run]]) })
    expect(toBook.suggestion).toEqual({ kind: 'salary_to_book', ...run })
    expect(toBookRowDoor(toBook)).toBe('salary_run')
    expect(opensInBookingScreen(toBook)).toBe(false)
    expect(suggestedJournalEntryId(toBook)).toBeNull()
  })

  it('names one suggestion per row, in the order Bankrader uses for its button', () => {
    const everything = {
      invoices: new Map([['x', { number: '7' }]]),
      supplierInvoices: new Map([['x', { number: '8' }]]),
      rotRut: new Set(['x']),
      expensePayouts: new Map([['x', { name: null }]]),
      salary: new Map([['x', { journalEntryId: 'je-1', period: '2026-09' }]]),
      salaryToBook: new Map([['x', { href: '/salary/runs/run-1', period: '2026-09' }]]),
      vouchers: new Map([['x', { journalEntryId: 'je-2', voucher: 'A2' }]]),
      ledger: new Set(['x']),
    }
    expect(pickToBookSuggestion('x', everything)?.kind).toBe('invoice')
    expect(pickToBookSuggestion('x', { ...everything, invoices: new Map() })?.kind).toBe('supplier_invoice')
    expect(pickToBookSuggestion('x', { ...everything, invoices: new Map(), supplierInvoices: new Map() })?.kind).toBe('rot_rut')
    const { salary, salaryToBook, vouchers, ledger } = everything
    expect(pickToBookSuggestion('x', { salary, salaryToBook, vouchers, ledger })?.kind).toBe('salary')
    // A verifikat that explains the row may be the salary booked by hand: it goes before the run to book.
    expect(pickToBookSuggestion('x', { salaryToBook, vouchers, ledger })?.kind).toBe('voucher')
    expect(pickToBookSuggestion('x', { salaryToBook, ledger })?.kind).toBe('ledger')
    expect(pickToBookSuggestion('x', { salaryToBook })?.kind).toBe('salary_to_book')
    expect(pickToBookSuggestion('other', everything)).toBeNull()
    expect(pickToBookSuggestion('x', {})).toBeNull()
  })
})

describe('the filter in the address', () => {
  it('round-trips every filter, Alla without a query', () => {
    for (const f of TO_BOOK_FILTERS) expect(toBookViewOfBack(toBookListHref(f))).toEqual({ filter: f })
    expect(toBookListHref('all')).toBe('/att-bokfora')
    expect(toBookListHref('missing')).toBe('/att-bokfora?visa=saknar-underlag')
  })

  it('reads an unknown filter as Alla, and another page as no list at all', () => {
    expect(toBookFilterFromSlug('nonsense')).toBe('all')
    expect(toBookViewOfBack('/att-bokfora?visa=nonsense')).toEqual({ filter: 'all' })
    expect(toBookViewOfBack('/transactions?visa=saknar-underlag')).toBeNull()
    expect(toBookViewOfBack('/att-bokforax')).toBeNull()
    expect(toBookViewOfBack(null)).toBeNull()
  })
})

describe('the walk a return address gives the booking screen', () => {
  it('walks Att bokföra under the filter its address names, as before', () => {
    for (const f of TO_BOOK_FILTERS) expect(bookingWalkOfBack(toBookListHref(f))).toEqual({ view: { filter: f }, from: 'to_book' })
    expect(bookingWalkOfBack('/att-bokfora?visa=nonsense')).toEqual({ view: { filter: 'all' }, from: 'to_book' })
  })

  it("walks Att bokföra's rows under Alla from Bankrader, whatever its view, filter or search", () => {
    const bankRows = { view: { filter: 'all' }, from: 'bank_rows' }
    expect(bookingWalkOfBack('/transactions')).toEqual(bankRows)
    expect(bookingWalkOfBack('/transactions?tab=unbooked&sok=hyra')).toEqual(bankRows)
    expect(bookingWalkOfBack('/transactions?view=history&filter=ignored')).toEqual(bankRows)
    expect(bookingWalkOfBack('/transactions?view=inbox&highlight=tx-1&open=match')).toEqual(bankRows)
    expect(bookingWalkOfBack('/transactions#rad')).toEqual(bankRows)
    // Att bokföra's own filter means nothing on Bankrader: still Alla.
    expect(bookingWalkOfBack('/transactions?visa=saknar-underlag')).toEqual(bankRows)
  })

  it('from Bankrader steps through the rows Att bokföra opens on the screen, newest first, and no other', () => {
    const rows = buildToBookRows(
      [
        bank({ id: 'open', date: '2026-11-17' }),
        bank({ id: 'kvitto', date: '2026-11-20' }),
        bank({ id: 'faktura', date: '2026-11-19' }),
        bank({ id: 'inv', date: '2026-11-18' }),
      ],
      [
        doc({ id: 'r', bankMatchTransactionId: 'kvitto', kind: 'receipt' }),
        doc({ id: 'f', bankMatchTransactionId: 'faktura', kind: 'supplier_invoice' }),
        doc({ id: 'loose', date: '2026-11-21' }),
      ],
      [],
      { invoices: new Map([['inv', { number: '1042' }]]) },
    )
    const walk = bookingWalkOfBack('/transactions?sok=hyra')
    expect(walk && bookingWalk(rows, walk.view)).toEqual(['kvitto', 'open'])
  })

  it('from Bankrader builds the walk only from rows read while every read behind them had answered', () => {
    const banks = [bank({ id: 'a', date: '2026-11-20' }), bank({ id: 'b', date: '2026-11-19' }), bank({ id: 'inv', date: '2026-11-18', amount: 5000 }), bank({ id: 'c', date: '2026-11-17' })]
    const matched = { invoices: new Map([['inv', { number: '1042' }]]) }
    const walkOf = (rows: readonly ToBookRow[]) => bookingWalk(rows, { filter: 'all' })

    // Nothing settled yet (the screen opened from Bankrader, the reads are out): no walk.
    const unread = buildToBookRows(banks, [], [], {})
    expect(walkOf(bookingWalkRows('bank_rows', { rows: unread, settled: false }, null))).toEqual([])

    // Row A's screen: every read has answered, the invoice row is left out.
    const settledA = buildToBookRows(banks, [], [], matched)
    let kept = bookingWalkRows('bank_rows', { rows: settledA, settled: true }, null)
    expect(walkOf(kept)).toEqual(['a', 'b', 'c'])

    // Bokför on A; B mounts on A's settled read and keeps it.
    kept = bookingWalkRows('bank_rows', { rows: settledA, settled: true }, null)
    expect(walkOf(kept)).toEqual(['a', 'b', 'c'])

    // The refresh lands without A; the suggestions for the new rows are still
    // out, so the read shows no match on the invoice row. The walk stays on
    // the settled rows and never offers it.
    const refreshed = buildToBookRows(banks.slice(1), [], [], {})
    expect(walkOf(refreshed)).toContain('inv')
    const duringRefresh = bookingWalkRows('bank_rows', { rows: refreshed, settled: false }, kept)
    expect(duringRefresh).toBe(kept)
    expect(walkOf(duringRefresh)).not.toContain('inv')

    // The suggestions answer: the walk moves to the new settled rows.
    const settledB = buildToBookRows(banks.slice(1), [], [], matched)
    expect(walkOf(bookingWalkRows('bank_rows', { rows: settledB, settled: true }, kept))).toEqual(['b', 'c'])
  })

  it('from Att bokföra walks the rows as read, as before', () => {
    const rows = buildToBookRows([bank({ id: 'a' })], [])
    expect(bookingWalkRows('to_book', { rows, settled: false }, null)).toBe(rows)
    expect(bookingWalkRows('to_book', { rows, settled: true }, [])).toBe(rows)
  })

  it('gives no walk from Hem, Verifikat or without a return address', () => {
    expect(bookingWalkOfBack(null)).toBeNull()
    expect(bookingWalkOfBack('')).toBeNull()
    expect(bookingWalkOfBack('/')).toBeNull()
    expect(bookingWalkOfBack('/?vy=borja&steg=to-book')).toBeNull()
    expect(bookingWalkOfBack('/#decide')).toBeNull()
    expect(bookingWalkOfBack('/bookkeeping')).toBeNull()
    expect(bookingWalkOfBack('/bookkeeping?serie=A')).toBeNull()
  })

  it('gives no walk for a malformed or foreign address, or a page under Bankrader', () => {
    expect(bookingWalkOfBack('transactions')).toBeNull()
    expect(bookingWalkOfBack('/transactionsx')).toBeNull()
    expect(bookingWalkOfBack('/transactions/tx-1')).toBeNull()
    expect(bookingWalkOfBack('https://evil.example/transactions')).toBeNull()
    expect(bookingWalkOfBack('//evil.example/transactions')).toBeNull()
    expect(bookingWalkOfBack('/\\evil.example/transactions')).toBeNull()
    expect(bookingWalkOfBack('/invoices')).toBeNull()
    expect(bookingWalkOfBack('/att-bokforax')).toBeNull()
  })
})

describe('the amount a row shows', () => {
  it('writes money in on a bank row with a plus, money out with its minus', () => {
    expect(toBookAmountLabel({ kind: 'bank', amount: 2985, currency: 'SEK' })).toBe('+2\u00a0985')
    expect(toBookAmountLabel({ kind: 'bank', amount: -414.77, currency: 'SEK' })).toBe('\u2212414,77')
    expect(toBookIsMoneyIn({ kind: 'bank', amount: 2985 })).toBe(true)
    expect(toBookIsMoneyIn({ kind: 'bank', amount: -1 })).toBe(false)
  })

  it('gives a document no sign, and no amount no text', () => {
    expect(toBookAmountLabel({ kind: 'document', amount: 100, currency: 'SEK' })).toBe('100')
    expect(toBookIsMoneyIn({ kind: 'document', amount: 100 })).toBe(false)
    expect(toBookAmountLabel({ kind: 'document', amount: null, currency: null })).toBe('')
  })

  it('keeps the currency of a foreign amount', () => {
    expect(toBookAmountLabel({ kind: 'bank', amount: 12.5, currency: 'EUR' })).toMatch(/^\+12,50\s€$/)
  })
})

describe('readAllToBookBankRows', () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

  /**
   * GET /api/transactions?unmatched=true as the route answers it: newest
   * first, then id; at most 500 rows; has_more and next when more follow,
   * and after_date/after_id continuing after the row they name.
   */
  const route = (open: ToBookBankRow[]) => {
    const ordered = [...open].sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : 1) : a.date < b.date ? 1 : -1))
    return vi.fn(async (after: ToBookBankCursor | null): Promise<ToBookBankPage> => {
      const rest = after
        ? ordered.filter((r) => r.date < after.after_date || (r.date === after.after_date && r.id > after.after_id))
        : ordered
      const data = rest.slice(0, 500)
      const hasMore = rest.length > 500
      const last = data[data.length - 1]
      return { data, has_more: hasMore, next: hasMore ? { after_date: last.date, after_id: last.id } : null }
    })
  }

  /** 509 open rows, the oldest 60 on one day, as the company that uses the list today holds them (crm#2163). */
  const realCase = (): ToBookBankRow[] =>
    Array.from({ length: 509 }, (_, i) =>
      bank({ id: uuid(i), date: i < 60 ? '2026-10-29' : `2026-11-${String(1 + (i % 23)).padStart(2, '0')}` }),
    )

  it('reads every open row past the 500 one answer holds, so the list and its counts hold all 509 (crm#2163)', async () => {
    const open = realCase()
    const readPage = route(open)

    const rows = await readAllToBookBankRows(readPage)

    expect(rows).toHaveLength(509)
    expect(new Set(rows.map((r) => r.id)).size).toBe(509)
    expect(toBookCounts(buildToBookRows(rows, []))).toMatchObject({ all: 509, missing: 509 })
    // The second page starts after the first page's last row, inside the oldest day.
    expect(readPage).toHaveBeenCalledTimes(2)
    expect(readPage.mock.calls[0][0]).toBeNull()
    expect(readPage.mock.calls[1][0]).toEqual({ after_date: '2026-10-29', after_id: rows[499].id })
  })

  it('keeps the route order across pages when every row has the same date', async () => {
    const open = Array.from({ length: 1203 }, (_, i) => bank({ id: uuid(1202 - i), date: '2026-11-02' }))
    const readPage = route(open)

    const rows = await readAllToBookBankRows(readPage)

    expect(readPage).toHaveBeenCalledTimes(3)
    expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 1203 }, (_, i) => uuid(i)))
  })

  it('asks once when one answer holds every row', async () => {
    const readPage = route([bank({ id: uuid(1) }), bank({ id: uuid(2) })])

    expect(await readAllToBookBankRows(readPage)).toHaveLength(2)
    expect(readPage).toHaveBeenCalledTimes(1)
  })

  it('fails, never loops or repeats rows, on an answer with more but no next, or a next that does not move', async () => {
    const noNext = vi.fn(async (): Promise<ToBookBankPage> => ({ data: [bank()], has_more: true, next: null }))
    await expect(readAllToBookBankRows(noNext)).rejects.toThrow('no next page')
    expect(noNext).toHaveBeenCalledTimes(1)

    // A route that ignores the cursor answers the first page again.
    const stuck = vi.fn(async (): Promise<ToBookBankPage> => ({
      data: [bank()],
      has_more: true,
      next: { after_date: '2026-11-18', after_id: 'tx-1' },
    }))
    await expect(readAllToBookBankRows(stuck)).rejects.toThrow('no next page')
    expect(stuck).toHaveBeenCalledTimes(2)
  })

  it('fails the whole read when a later page fails, so a partial list is never shown as the whole', async () => {
    const pages = route(realCase())
    const readPage = vi.fn(async (after: ToBookBankCursor | null) => {
      if (after) throw new Error('HTTP 500')
      return pages(after)
    })

    await expect(readAllToBookBankRows(readPage)).rejects.toThrow('HTTP 500')
  })
})

describe('toBookDoor', () => {
  it('leads every "book these" link to Att bokföra with the booking screen, else where it led', () => {
    expect(toBookDoor(true, '/transactions?view=inbox')).toBe('/att-bokfora')
    expect(toBookDoor(false, '/transactions?view=inbox')).toBe('/transactions?view=inbox')
  })
})

describe('skattekonto events', () => {
  const rows = buildToBookRows(
    [bank({ id: 'a', date: '2026-11-20' })],
    [],
    [
      { id: 'skv-1', date: '2026-11-12', text: 'Inbetalning bokförd 261112', amount: 25000 },
      { id: 'skv-2', date: '2026-11-21', text: 'Debiterad preliminärskatt', amount: -4521 },
    ],
  )
  const skv = rows.filter((r) => r.kind === 'skattekonto')

  it('are rows of the one list, newest first among the rest, with Skatteverket as underlag', () => {
    expect(rows.map((r) => r.key)).toEqual(['skv:skv-2', 'tx:a', 'skv:skv-1'])
    expect(skv[0]).toMatchObject({ skattekontoId: 'skv-2', transactionId: null, underlag: 'skatteverket', currency: 'SEK' })
  })

  it('have a filter of their own and never count as missing underlag', () => {
    expect(toBookCounts(rows)).toMatchObject({ all: 3, missing: 1, skattekonto: 2 })
    expect(toBookFilterFromSlug('skattekonto')).toBe('skattekonto')
    expect(toBookListHref('skattekonto')).toBe('/att-bokfora?visa=skattekonto')
  })

  it('open their own booking dialog, not the booking screen, and are not stepped through', () => {
    expect(skv.some(opensInBookingScreen)).toBe(false)
    expect(bookingWalk(rows, { filter: 'all' })).toEqual(['a'])
  })

  it('write money into the skattekonto with a plus', () => {
    expect(toBookAmountLabel(skv[1])).toBe('+25\u00a0000')
    expect(toBookIsMoneyIn(skv[0])).toBe(false)
  })
})

describe('toBookReturnPath', () => {
  it('keeps a return address to the list, with its filter', () => {
    expect(toBookReturnPath('/att-bokfora')).toBe('/att-bokfora')
    expect(toBookReturnPath('/att-bokfora?visa=utan-bankrad')).toBe('/att-bokfora?visa=utan-bankrad')
    const href = toBookListHref('no_bank', { search: 'hyra & el', sort: { column: 'amount', direction: 'asc' } })
    expect(toBookReturnPath(href)).toBe(href)
  })

  it('refuses any other address', () => {
    expect(toBookReturnPath('/transactions')).toBeNull()
    expect(toBookReturnPath('https://evil.example/att-bokfora')).toBeNull()
    expect(toBookReturnPath('//evil.example')).toBeNull()
    expect(toBookReturnPath(null)).toBeNull()
  })
})

describe('the list under a search and a sort', () => {
  const rows = buildToBookRows(
    [
      bank({ id: 'fond-okt', date: '2026-10-15', description: 'FONDKÖP', amount: -2000 }),
      bank({ id: 'fond-nov', date: '2026-11-15', description: 'FONDKÖP', amount: -1250.5 }),
      bank({ id: 'in', date: '2026-11-10', description: 'INSÄTTNING', amount: 5000 }),
    ],
    [doc({ id: 'kvitto', name: 'Fondavgift.pdf', date: '2026-11-12', amount: 300 }), doc({ id: 'olast', name: 'scan.pdf', date: null, amount: null })],
    [{ id: 'skv', date: '2026-11-12', text: 'Debiterad preliminärskatt', amount: -4000 }],
  )
  const keys = (view: ToBookView) => toBookShownRows(rows, view).map((r) => r.key)

  it('without either shows the filter newest first, as the list was built', () => {
    expect(keys({ filter: 'all' })).toEqual(rows.map((r) => r.key))
  })

  it('finds a bank row, a document and a skattekonto event by text, date and amount', () => {
    expect(keys({ filter: 'all', search: ' fond ' })).toEqual(['tx:fond-nov', 'doc:kvitto', 'tx:fond-okt'])
    expect(keys({ filter: 'all', search: '2026-10' })).toEqual(['tx:fond-okt'])
    expect(keys({ filter: 'all', search: '1250' })).toEqual(['tx:fond-nov'])
    expect(keys({ filter: 'all', search: 'preliminär' })).toEqual(['skv:skv'])
  })

  it('never finds a document by the date and the amount it lacks', () => {
    expect(keys({ filter: 'all', search: 'null' })).toEqual([])
    expect(keys({ filter: 'all', search: 'scan' })).toEqual(['doc:olast'])
  })

  it('searches inside the filter', () => {
    expect(keys({ filter: 'no_bank', search: 'fond' })).toEqual(['doc:kvitto'])
    expect(keys({ filter: 'missing', search: 'fond' })).toEqual(['tx:fond-nov', 'tx:fond-okt'])
  })

  it('sorts on the amount with its sign, both ways, a document without an amount last either way', () => {
    const up = ['skv:skv', 'tx:fond-okt', 'tx:fond-nov', 'doc:kvitto', 'tx:in']
    expect(keys({ filter: 'all', sort: { column: 'amount', direction: 'asc' } })).toEqual([...up, 'doc:olast'])
    expect(keys({ filter: 'all', sort: { column: 'amount', direction: 'desc' } })).toEqual([...up.reverse(), 'doc:olast'])
  })

  it('sorts oldest first, a document without a date still last', () => {
    expect(keys({ filter: 'all', sort: { column: 'date', direction: 'asc' } })).toEqual([
      'tx:fond-okt', 'tx:in', 'doc:kvitto', 'skv:skv', 'tx:fond-nov', 'doc:olast',
    ])
  })

  it('leaves the rows it was given in their order', () => {
    const before = rows.map((r) => r.key)
    toBookShownRows(rows, { filter: 'all', sort: { column: 'amount', direction: 'asc' } })
    expect(rows.map((r) => r.key)).toEqual(before)
  })
})

describe('the search and the sort in the address', () => {
  const byAmount = { column: 'amount', direction: 'asc' } as const

  it('round-trip with the filter, whatever the search holds', () => {
    for (const search of ['avanza', 'hyra & el', 'a?b=c#d', '+46 %', 'Åkeri']) {
      expect(toBookViewOfBack(toBookListHref('missing', { search, sort: byAmount }))).toEqual({ filter: 'missing', search, sort: byAmount })
    }
  })

  it('are left out at their defaults', () => {
    expect(toBookListHref('all', { search: '  ', sort: { column: 'date', direction: 'desc' } })).toBe('/att-bokfora')
    expect(toBookListHref('all', { sort: { column: 'date', direction: 'asc' } })).toBe('/att-bokfora?sort=date&dir=asc')
  })

  it('read an unknown column as the default order', () => {
    expect(toBookViewOfBack('/att-bokfora?sort=underlag&dir=asc')).toEqual({ filter: 'all' })
  })

  it("survive the booking screen's own address, and its walk is the list as it was left", () => {
    const rows = buildToBookRows(
      [
        bank({ id: 'small', date: '2026-11-20', description: 'Hyra', amount: -100 }),
        bank({ id: 'other', date: '2026-11-19', description: 'Lunch', amount: -200 }),
        bank({ id: 'big', date: '2026-11-18', description: 'Hyra', amount: -900 }),
      ],
      [],
    )
    const address = bookingScreenHref({ kind: 'transaction', transactionId: 'big', account: null }, toBookListHref('all', { search: 'hyra', sort: byAmount }))
    const back = parseBookingScreenBack({ tillbaka: new URLSearchParams(address.split('?')[1]).get('tillbaka') ?? undefined })
    const walk = bookingWalkOfBack(back)
    expect(walk?.from).toBe('to_book')
    expect(walk && bookingWalk(rows, walk.view)).toEqual(['big', 'small'])
  })
})
