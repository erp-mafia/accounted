import { describe, expect, it } from 'vitest'
import { WORKLIST_CATEGORIES, type WorklistCategory } from '@/lib/worklist/types'
import { countRowSpecs, needCountBasis, needCountNow, type CountRowInput } from '../need-rows'
import { NEED_GROUPS } from '../need-model'

const zero = () => Object.fromEntries(WORKLIST_CATEGORIES.map((c) => [c, 0])) as Record<WorklistCategory, number>
const input = (counts: Partial<Record<WorklistCategory, number>>, extra: Partial<CountRowInput> = {}): CountRowInput => ({
  counts: { ...zero(), ...counts },
  inboxHref: '/inkorg',
  invoiceSetRows: 0,
  personAttestRows: 0,
  ...extra,
})
const keys = (i: CountRowInput) => countRowSpecs(i).map((s) => s.key)
const spec = (i: CountRowInput, key: string) => countRowSpecs(i).find((s) => s.key === key)

describe('countRowSpecs: with the booking screen switched on', () => {
  const on = (counts: Partial<Record<WorklistCategory, number>>, extra: Partial<CountRowInput> = {}) => input(counts, { bookingScreen: true, ...extra })

  it('folds the bank rows and the inbox documents into one Att bokföra row', () => {
    const specs = countRowSpecs(on({ book_transaction: 498, inbox_document: 43 }))
    expect(specs.map((s) => s.key)).toEqual(['to-book'])
    expect(specs[0]).toMatchObject({ href: '/att-bokfora', labelKey: 'row_to_book', items: 'to_book', group: 'book', count: 541, things: 541 })
  })

  it('counts the inbox documents on every plan, read or not', () => {
    expect(spec(on({ book_transaction: 5, inbox_document: 9 }), 'to-book')).toMatchObject({ count: 14 })
  })

  it('counts with the list\'s own figures when it has them: every open bank row, a found receipt once', () => {
    const spec = countRowSpecs(on({ book_transaction: 498, book_skattekonto: 4, inbox_document: 43 }, { toBook: { bankRows: 510, foundPairs: 1 } }))
    expect(spec[0]).toMatchObject({ key: 'to-book', count: 510 + 4 + 42 })
    expect(countRowSpecs(on({ inbox_document: 9 }, { toBook: { bankRows: 3, foundPairs: 2 } }))[0]).toMatchObject({ count: 3 + 7 })
  })

  it('counts a feed\'s rows as one per cash account where the decision inbox gathers them so', () => {
    // 346 open bank rows, 295 of them one provider's events on one account: the list holds 52.
    const folded = countRowSpecs(on({ book_skattekonto: 1 }, { toBook: { bankRows: 346, foundPairs: 0, feedRowsFolded: 294 } }))[0]
    expect(folded).toMatchObject({ key: 'to-book', count: 52 + 1, things: 52 + 1 })
    // Without the figure every bank row counts, as before.
    expect(countRowSpecs(on({}, { toBook: { bankRows: 346, foundPairs: 0 } }))[0]).toMatchObject({ count: 346 })
  })

  it('counts the skattekonto events in the same row', () => {
    const specs = countRowSpecs(on({ book_transaction: 498, book_skattekonto: 4, inbox_document: 43 }))
    expect(specs.map((s) => s.key)).toEqual(['to-book'])
    expect(specs[0]).toMatchObject({ count: 545, things: 545 })
  })

  it('keeps the suggested matches where they were', () => {
    const hrefs = Object.fromEntries(countRowSpecs(on({ suggested_match: 3 })).map((s) => [s.key, s.href]))
    expect(hrefs).toEqual({ 'suggested-matches': '/transactions' })
  })
})

describe('countRowSpecs: bank rows a waiting proposal already covers', () => {
  it('keeps the number its list shows, and counts only the rest as things to do', () => {
    expect(countRowSpecs(input({ book_transaction: 17 }, { preparedBankRows: 11 }))[0]).toMatchObject({ count: 17, things: 6, prepared: 11 })
    expect(
      countRowSpecs(input({ book_transaction: 17, inbox_document: 4 }, { bookingScreen: true, toBook: { bankRows: 20, foundPairs: 1 }, preparedBankRows: 11 }))[0],
    ).toMatchObject({ key: 'to-book', count: 23, things: 12, prepared: 11 })
  })

  it('never takes off more than the bank rows the row counts', () => {
    expect(countRowSpecs(input({ book_transaction: 3 }, { preparedBankRows: 9 }))[0]).toMatchObject({ count: 3, things: 0 })
    expect(countRowSpecs(input({ book_skattekonto: 2, book_transaction: 3 }, { bookingScreen: true, preparedBankRows: 9 }))[0]).toMatchObject({ count: 5, things: 2 })
  })
})

describe('countRowSpecs: bank rows the previous system already booked', () => {
  const previousSystem = { booksEnd: '2026-09-30', rows: 231 }

  it('are no rows to book: one row of their own, one thing, where the list offers to mark them', () => {
    const specs = countRowSpecs(input({ book_transaction: 245 }, { previousSystem }))
    expect(specs.map((s) => [s.key, s.group, s.href, s.count, s.things])).toEqual([
      ['book-transactions', 'book', '/transactions?view=inbox', 14, 14],
      ['previous-system', 'book', '/transactions?view=inbox', 231, 1],
    ])
  })

  it('are off the one row Att bokföra, whose documents and skattekonto events still count', () => {
    const specs = countRowSpecs(
      input({ book_transaction: 240, book_skattekonto: 4, inbox_document: 9 }, { bookingScreen: true, toBook: { bankRows: 245, foundPairs: 2 }, previousSystem }),
    )
    expect(specs.map((s) => [s.key, s.href, s.count, s.things])).toEqual([
      ['to-book', '/att-bokfora', 14 + 4 + 7, 14 + 4 + 7],
      ['previous-system', '/att-bokfora', 231, 1],
    ])
    // Beside a feed's rows, which the list gathers into one row per cash account.
    const withFeed = input({}, { bookingScreen: true, toBook: { bankRows: 15, foundPairs: 0, feedRowsFolded: 9 }, previousSystem: { ...previousSystem, rows: 4 } })
    expect(spec(withFeed, 'to-book')).toMatchObject({ count: 2, things: 2 })
  })

  it('leave nothing to book when they are all there is', () => {
    expect(keys(input({ book_transaction: 231 }, { previousSystem }))).toEqual(['previous-system'])
    expect(keys(input({}, { bookingScreen: true, toBook: { bankRows: 231, foundPairs: 0 }, previousSystem }))).toEqual(['previous-system'])
  })

  it('change nothing without imported books, or when those hold none of the rows', () => {
    for (const extra of [{}, { bookingScreen: true, toBook: { bankRows: 250, foundPairs: 1 } }]) {
      const counts = { book_transaction: 245, inbox_document: 9 }
      const today = countRowSpecs(input(counts, extra))
      expect(today.map((s) => s.key)).not.toContain('previous-system')
      expect(countRowSpecs(input(counts, { ...extra, previousSystem: null }))).toEqual(today)
      expect(countRowSpecs(input(counts, { ...extra, previousSystem: { booksEnd: '2026-09-30', rows: 0 } }))).toEqual(today)
    }
  })
})

describe('countRowSpecs: which count rows Att göra has', () => {
  it('has none when every count is zero', () => {
    expect(countRowSpecs(input({}))).toEqual([])
  })

  it('one count gives one row, counted as that many things, leading to its page', () => {
    expect(countRowSpecs(input({ book_transaction: 240 }))).toEqual([
      { key: 'book-transactions', items: 'bank_rows', earliest: 'oldest', group: 'book', href: '/transactions?view=inbox', labelKey: 'row_book_transactions', category: 'book_transaction', count: 240, things: 240 },
    ])
    expect(spec(input({ verifikat_missing_document: 1 }), 'missing-underlag')).toMatchObject({ group: 'upload', count: 1, things: 1, href: '/bookkeeping?missingUnderlag=true' })
    expect(spec(input({ verifikat_missing_document: 583 }), 'missing-underlag')).toMatchObject({ count: 583, things: 1 })
  })

  it('keeps every deep link the list has carried', () => {
    const all = input(Object.fromEntries(WORKLIST_CATEGORIES.map((c) => [c, 3])) as Record<WorklistCategory, number>)
    expect(Object.fromEntries(countRowSpecs(all).map((s) => [s.key, s.href]))).toEqual({
      'supplier-approval': '/supplier-invoices?tab=registered',
      'book-transactions': '/transactions?view=inbox',
      'book-skattekonto': '/transactions?source=skatteverket&view=inbox',
      'suggested-matches': '/transactions',
      'inbox-documents': '/inkorg',
      'collection-settlements': '/invoices/settlements',
      'collected-payments': '/invoices/settlements',
      'collection-decision': '/invoices?status=collections',
      'document-relevance': '/arkiv',
      'document-unclassified': '/arkiv/granska#typ',
      'document-field-review': '/arkiv/granska#falt',
      'arkiv-finding': '/arkiv/granska#fynd',
      'peppol-failed': '/invoices',
      'collection-attention': '/invoices?status=collections',
      'missing-underlag': '/bookkeeping?missingUnderlag=true',
      deadlines: '/deadlines',
      'agreement-missed': '/arkiv/avtal',
      'reconciliation-due': '/reconciliation',
    })
  })

  it('comes out in group order, every row in a known group', () => {
    const all = input(Object.fromEntries(WORKLIST_CATEGORIES.map((c) => [c, 2])) as Record<WorklistCategory, number>)
    const order = countRowSpecs(all).map((s) => NEED_GROUPS.indexOf(s.group))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('shows the inbox row on every plan', () => {
    expect(keys(input({ inbox_document: 4 }))).toEqual(['inbox-documents'])
  })

  it('the inbox row leads where the company has its inbox', () => {
    expect(spec(input({ inbox_document: 1 }, { inboxHref: '/e/general/invoice-inbox' }), 'inbox-documents')?.href).toBe('/e/general/invoice-inbox')
  })

  it('suggested matches: less the several-invoice rows, and never counted twice', () => {
    expect(spec(input({ suggested_match: 5, book_transaction: 9 }), 'suggested-matches')).toMatchObject({ count: 5, things: 0 })
    expect(spec(input({ suggested_match: 5 }, { invoiceSetRows: 2 }), 'suggested-matches')).toMatchObject({ count: 3, things: 0 })
    expect(spec(input({ suggested_match: 2 }, { invoiceSetRows: 2 }), 'suggested-matches')).toBeUndefined()
    expect(spec(input({ suggested_match: 1 }, { invoiceSetRows: 4 }), 'suggested-matches')).toBeUndefined()
  })

  it('the company attest row counts only what the person rows do not show', () => {
    expect(spec(input({ supplier_invoice_approval: 5 }), 'supplier-approval')).toMatchObject({ count: 5, things: 5 })
    expect(spec(input({ supplier_invoice_approval: 5 }, { personAttestRows: 2 }), 'supplier-approval')).toMatchObject({ count: 3, things: 3 })
    expect(spec(input({ supplier_invoice_approval: 2 }, { personAttestRows: 2 }), 'supplier-approval')).toBeUndefined()
  })

  it('the question list is one row that opens the list, one thing whatever the number of questions', () => {
    expect(keys(input({}))).toEqual([])
    expect(keys(input({}, { openQuestions: 0 }))).toEqual([])
    expect(countRowSpecs(input({}, { openQuestions: 3 }))).toEqual([
      { key: 'company-questions', group: 'decide', href: '/questions', labelKey: 'row_company_questions', count: 3, things: 1 },
    ])
    expect(spec(input({}, { openQuestions: 1 }), 'company-questions')).toMatchObject({ count: 1, things: 1 })
  })

  it('leaves the rows that are not plain counts to the section (pending operations, batches, payments)', () => {
    const all = input(Object.fromEntries(WORKLIST_CATEGORIES.map((c) => [c, 1])) as Record<WorklistCategory, number>)
    const categories = new Set(countRowSpecs(all).map((s) => s.category))
    for (const c of ['pending_operations', 'collection_batch_ready', 'reminder_batch_ready', 'attested_to_pay', 'payments_to_sign', 'payment_paid_twice', 'return_to_sign', 'overdue_invoice', 'suggestion'] as const) {
      expect(categories.has(c)).toBe(false)
    }
  })
})

describe("Hem's count read again without drawing Hem", () => {
  const read = (counts: Partial<Record<WorklistCategory, number>>, overdue = 0) => ({
    counts: { ...zero(), ...counts },
    overdueInvoices: overdue > 0 ? { count: overdue, remaining_sek: 1, oldest_due_date: '2026-12-01', oldest_days_overdue: 1, unconverted_count: 0 } : null,
  })
  const basisInput = { inboxHref: '/inkorg', invoiceSetRows: 0, personAttestRows: 0, bookingScreen: false }

  it('follows what was booked, handled and paid since, and keeps what only Hem reads', () => {
    // 30 bank rows, 9 documents, 2 invoices to pay, one batch of reminders, and 3 rows of Hem's own reads.
    const seen = read({ book_transaction: 30, inbox_document: 9, attested_to_pay: 2, reminder_batch_ready: 5 })
    const basis = needCountBasis(45, seen, basisInput)
    expect(basis.other).toBe(3)
    expect(needCountNow(basis, seen)).toBe(45)
    expect(needCountNow(basis, read({ book_transaction: 3, inbox_document: 1, attested_to_pay: 1 }))).toBe(8)
  })

  it('counts each overdue customer invoice, and a backlog without underlag as one thing, as Hem does', () => {
    const basis = needCountBasis(0, read({}), basisInput)
    expect(needCountNow(basis, read({ verifikat_missing_document: 400 }, 4))).toBe(5)
  })

  it("leaves the person's own attest rows out of the company's, as Hem does", () => {
    const seen = read({ supplier_invoice_approval: 5 })
    // Two rows of the person's own, and the three others as one row of three.
    const basis = needCountBasis(5, seen, { ...basisInput, personAttestRows: 2 })
    expect(basis.other).toBe(2)
    expect(needCountNow(basis, seen)).toBe(5)
  })

  it('counts the rows the previous system already booked as one thing, as Hem does', () => {
    const seen = { ...read({ book_transaction: 245 }), previousSystem: { booksEnd: '2026-09-30', rows: 231 } }
    const basis = needCountBasis(15, seen, basisInput)
    expect(basis.other).toBe(0)
    expect(needCountNow(basis, seen)).toBe(15)
    // Marked as booked there since: they have left the count of rows too.
    expect(needCountNow(basis, { ...read({ book_transaction: 14 }), previousSystem: { booksEnd: '2026-09-30', rows: 0 } })).toBe(14)
  })

  it('is never less than nothing', () => {
    const basis = needCountBasis(1, read({ book_transaction: 3 }), basisInput)
    expect(needCountNow(basis, read({}))).toBe(0)
  })
})
