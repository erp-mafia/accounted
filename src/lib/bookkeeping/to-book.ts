/**
 * Att bokföra: one list of what waits to be booked, built from two reads the
 * product already makes. The open bank rows (open_bank_rows, through GET
 * /api/transactions?unmatched=true) and the documents Inkommande asks a
 * person about (its own read and its Behöver dig queue).
 *
 * A document that looks paid by one of the open bank rows (its bank_match)
 * is shown on that row as "found" instead of as a row of its own, so one
 * purchase is one row. A bank row that already holds a document keeps it,
 * and a document matched to it elsewhere stays a row of its own: nothing is
 * hidden. Pure, so the page and the tests read the same rows.
 *
 * A bank row the product already has a match for (an invoice it pays, a
 * salary run's payout, a verifikat that already books it) carries that
 * suggestion, and opens where the match is confirmed instead of on the
 * booking screen: booking it there would book the same event twice.
 */

import { formatRowAmount } from '@/lib/utils'
import type { InboxDocumentKind } from '@/lib/documents/inbox-kind'
import { LIST_SEARCH_KEY, listSortKeys, listViewHref, listViewQuery, readListSearch, readListSort } from '@/lib/navigation/list-view-query'
import {
  compareTxRows,
  TX_SORT_COLUMNS,
  TX_SORT_DEFAULT_COLUMN,
  TX_SORT_DEFAULT_DIRECTION,
  type TxSort,
} from '@/lib/lists/list-sort'
import { bankRowMatchesSearch, rowSearchQuery } from '@/lib/lists/row-search'
import { safeReturnPath, type BookingScreenSubject } from './booking-screen'

/** An open bank row, as GET /api/transactions?unmatched=true answers it. */
export interface ToBookBankRow {
  id: string
  date: string
  description: string
  amount: number
  currency: string | null
  cash_account_id: string | null
  /** The document pinned to the row, if any. */
  document_id: string | null
  merchant_name?: string | null
  is_business?: boolean | null
  journal_entry_id?: string | null
  is_ignored?: boolean | null
  /** The invoice the row is already matched to, if any. */
  invoice_id?: string | null
  supplier_invoice_id?: string | null
  /** What the matcher pointed the row at, as the open rows read answers it. */
  potential_invoice_id?: string | null
  potential_supplier_invoice_id?: string | null
  potential_rot_rut_payout_request_id?: string | null
  potential_journal_entry_id?: string | null
  /** The matcher's confidence in its verifikat proposal (0..1); numeric, so it may arrive as text. */
  potential_match_confidence?: number | string | null
  /** The feed the row came in through (transactions.import_source): 'stripe' for a Stripe balance event. */
  import_source?: string | null
}

/** Where the next page of open bank rows starts, as the route answers it. */
export interface ToBookBankCursor {
  after_date: string
  after_id: string
}

/** One page of GET /api/transactions?unmatched=true. */
export interface ToBookBankPage {
  data?: ToBookBankRow[]
  has_more?: boolean
  next?: ToBookBankCursor | null
}

/**
 * Every open bank row. The route answers at most 500 rows a request and says
 * has_more when more follow, so the rows are read page after page, each from
 * where the one before ended, until none are left: the list and its counts
 * then hold every open row, not the newest 500. A page that fails fails the
 * read, and so does an answer that has more but no next that moves on (it
 * would read the same page again): a partial list is never shown as the whole.
 */
export async function readAllToBookBankRows(
  readPage: (after: ToBookBankCursor | null) => Promise<ToBookBankPage>,
): Promise<ToBookBankRow[]> {
  const rows: ToBookBankRow[] = []
  let after: ToBookBankCursor | null = null
  for (;;) {
    const page = await readPage(after)
    if (!page.has_more) return [...rows, ...(page.data ?? [])]
    const next = page.next
    if (!next || (next.after_date === after?.after_date && next.after_id === after.after_id)) {
      throw new Error('The open bank rows answer has more rows but no next page to read')
    }
    rows.push(...(page.data ?? []))
    after = next
  }
}

/** A document waiting in Inkommande. */
export interface ToBookDocument {
  id: string
  name: string
  /** The document's own date when read, else the day it arrived. */
  date: string | null
  amount: number | null
  currency: string | null
  /** The open bank row it looks paid by, if any (Inkommande's bank_match). */
  bankMatchTransactionId: string | null
  /** What the document is (resolveInboxKind), null while unknown. */
  kind: InboxDocumentKind | null
}

/**
 * An open skattekonto event (lib/skatteverket/skattekonto-open-rows.ts), as
 * the skattekonto read answers it: Skatteverket carried it out and no
 * verifikat holds it yet.
 */
export interface ToBookSkattekontoRow {
  id: string
  /** transaktionsdatum */
  date: string
  /** transaktionstext */
  text: string
  /** belopp_skatteverket: positive is money into the skattekonto. */
  amount: number
}

/**
 * What the row has for underlag: a document on the bank row, one found for
 * it in Inkommande, none yet, the row is itself a document, or Skatteverket's
 * own record of a skattekonto event.
 */
export type ToBookUnderlag = 'attached' | 'found' | 'missing' | 'document' | 'skatteverket'

/**
 * The match the product already has for a bank row, as Bankrader names it:
 * an open customer or supplier invoice the row pays, Skatteverket's ROT/RUT
 * payout, the repayment of a person's utlägg, a booked salary run's net pay,
 * the verifikat the matcher suggests, or verifikat already in the ledger
 * that add up to the row (imported bookkeeping). A salary run the bank has
 * paid and nobody has booked yet (salary_to_book) has no verifikat to match:
 * the row leads to the run, which is booked first.
 */
export type ToBookSuggestion =
  | { kind: 'invoice'; number: string | null }
  | { kind: 'supplier_invoice'; number: string | null }
  | { kind: 'rot_rut' }
  | { kind: 'expense_payout'; name: string | null }
  | { kind: 'salary'; journalEntryId: string; period: string }
  | { kind: 'salary_to_book'; href: string; period: string }
  | { kind: 'voucher'; journalEntryId: string; voucher: string }
  | { kind: 'ledger' }

/** What was found for the open bank rows, each keyed by bank row id. */
export interface ToBookSuggestionSources {
  invoices?: ReadonlyMap<string, { number: string | null }>
  supplierInvoices?: ReadonlyMap<string, { number: string | null }>
  rotRut?: ReadonlySet<string>
  expensePayouts?: ReadonlyMap<string, { name: string | null }>
  salary?: ReadonlyMap<string, { journalEntryId: string; period: string }>
  salaryToBook?: ReadonlyMap<string, { href: string; period: string }>
  vouchers?: ReadonlyMap<string, { journalEntryId: string; voucher: string }>
  /** Rows the ledger already explains (GET /api/transactions/migration-coverage). */
  ledger?: ReadonlySet<string>
}

/**
 * The one suggestion a bank row shows. The order is the one Bankrader's row
 * uses for its button: an invoice before a ROT/RUT payout before an utlägg
 * repayment before a booked salary run, then the verifikat suggestions. A
 * salary run to book comes last: a verifikat that already explains the row
 * may be that salary, booked by hand, and booking the run as well would
 * count it twice.
 */
export function pickToBookSuggestion(transactionId: string, found: ToBookSuggestionSources): ToBookSuggestion | null {
  const invoice = found.invoices?.get(transactionId)
  if (invoice) return { kind: 'invoice', number: invoice.number }
  const supplierInvoice = found.supplierInvoices?.get(transactionId)
  if (supplierInvoice) return { kind: 'supplier_invoice', number: supplierInvoice.number }
  if (found.rotRut?.has(transactionId)) return { kind: 'rot_rut' }
  const payout = found.expensePayouts?.get(transactionId)
  if (payout) return { kind: 'expense_payout', name: payout.name }
  const salary = found.salary?.get(transactionId)
  if (salary) return { kind: 'salary', journalEntryId: salary.journalEntryId, period: salary.period }
  const voucher = found.vouchers?.get(transactionId)
  if (voucher) return { kind: 'voucher', journalEntryId: voucher.journalEntryId, voucher: voucher.voucher }
  if (found.ledger?.has(transactionId)) return { kind: 'ledger' }
  const salaryToBook = found.salaryToBook?.get(transactionId)
  if (salaryToBook) return { kind: 'salary_to_book', href: salaryToBook.href, period: salaryToBook.period }
  return null
}

export interface ToBookRow {
  key: string
  kind: 'bank' | 'document' | 'skattekonto'
  /** The bank row, for a bank row. */
  transactionId: string | null
  /** The skattekonto event, for a skattekonto row. */
  skattekontoId: string | null
  /** The inbox item: the document itself, or the one found for the bank row. */
  inboxItemId: string | null
  date: string | null
  name: string
  amount: number | null
  currency: string | null
  cashAccountId: string | null
  underlag: ToBookUnderlag
  /** What the document found for the bank row is, when one was found. */
  foundKind: InboxDocumentKind | null
  /** The match the product already has for a bank row, if any. */
  suggestion: ToBookSuggestion | null
}

export const TO_BOOK_FILTERS = ['all', 'missing', 'found', 'suggested', 'no_bank', 'skattekonto'] as const
export type ToBookFilter = (typeof TO_BOOK_FILTERS)[number]

/** Newest first, as Bankrader opens. */
const DEFAULT_SORT: TxSort = { column: TX_SORT_DEFAULT_COLUMN, direction: TX_SORT_DEFAULT_DIRECTION }

/**
 * What the list shows: the rows under a filter that the search finds, in the
 * order of the sort. Left out: no search, and newest first.
 */
export interface ToBookView {
  filter: ToBookFilter
  search?: string
  sort?: TxSort
}

/**
 * Bankrader's order (compareTxRows) for the list's rows. A document may have
 * no date or amount yet: without the one sorted on it comes last, whichever
 * way the sort goes, in the order it came.
 */
function compareToBookRows(a: ToBookRow, b: ToBookRow, sort: TxSort): number {
  const lacksA = a[sort.column] === null
  const lacksB = b[sort.column] === null
  if (lacksA || lacksB) return Number(lacksA) - Number(lacksB)
  return compareTxRows({ date: a.date ?? '', amount: a.amount ?? 0 }, { date: b.date ?? '', amount: b.amount ?? 0 }, sort)
}

export function buildToBookRows(
  bankRows: readonly ToBookBankRow[],
  documents: readonly ToBookDocument[],
  skattekonto: readonly ToBookSkattekontoRow[] = [],
  suggestions: ToBookSuggestionSources = {},
): ToBookRow[] {
  // A row without a document gets the first document that looks paid by it.
  const waiting = new Set(bankRows.filter((r) => !r.document_id).map((r) => r.id))
  const foundFor = new Map<string, ToBookDocument>()
  for (const doc of documents) {
    const tx = doc.bankMatchTransactionId
    if (tx && waiting.has(tx) && !foundFor.has(tx)) foundFor.set(tx, doc)
  }
  const shownOnRow = new Set([...foundFor.values()].map((d) => d.id))

  const bank: ToBookRow[] = bankRows.map((r) => {
    const found = foundFor.get(r.id) ?? null
    return {
      key: `tx:${r.id}`,
      kind: 'bank',
      transactionId: r.id,
      skattekontoId: null,
      inboxItemId: found?.id ?? null,
      date: r.date,
      name: r.description,
      amount: r.amount,
      currency: r.currency,
      cashAccountId: r.cash_account_id,
      underlag: r.document_id ? 'attached' : found ? 'found' : 'missing',
      foundKind: found?.kind ?? null,
      suggestion: pickToBookSuggestion(r.id, suggestions),
    }
  })
  const docs: ToBookRow[] = documents
    .filter((d) => !shownOnRow.has(d.id))
    .map((d) => ({
      key: `doc:${d.id}`,
      kind: 'document',
      transactionId: null,
      skattekontoId: null,
      inboxItemId: d.id,
      date: d.date,
      name: d.name,
      amount: d.amount,
      currency: d.currency,
      cashAccountId: null,
      underlag: 'document',
      foundKind: null,
      suggestion: null,
    }))
  const skv: ToBookRow[] = skattekonto.map((r) => ({
    key: `skv:${r.id}`,
    kind: 'skattekonto',
    transactionId: null,
    skattekontoId: r.id,
    inboxItemId: null,
    date: r.date,
    name: r.text,
    amount: r.amount,
    currency: 'SEK',
    cashAccountId: null,
    underlag: 'skatteverket',
    foundKind: null,
    suggestion: null,
  }))
  return [...bank, ...docs, ...skv].sort((a, b) => compareToBookRows(a, b, DEFAULT_SORT))
}

/** Whether a row belongs under a filter. */
export function inToBookFilter(row: ToBookRow, filter: ToBookFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'missing':
      return row.underlag === 'missing'
    case 'found':
      return row.underlag === 'found'
    case 'suggested':
      return row.suggestion !== null
    case 'no_bank':
      return row.kind === 'document'
    case 'skattekonto':
      return row.kind === 'skattekonto'
  }
}

/**
 * The rows a view shows, in its order. The search finds a row by what
 * Bankrader's finds one by (lib/lists/row-search.ts). The list and the
 * booking screen's walk both read their rows here, so Nästa rad is always the
 * next row of the list the person left.
 */
export function toBookShownRows(rows: readonly ToBookRow[], view: ToBookView): ToBookRow[] {
  const query = rowSearchQuery(view.search ?? '')
  const sort = view.sort ?? DEFAULT_SORT
  return rows
    .filter(
      (r) => inToBookFilter(r, view.filter) && bankRowMatchesSearch({ description: r.name, date: r.date, amount: r.amount }, query),
    )
    .sort((a, b) => compareToBookRows(a, b, sort))
}

/**
 * Where a row's money moved, as the list's Betalning column names it: one
 * bank account per cash account, the skattekonto, or no payment yet (a
 * document with no bank row).
 */
export function toBookPaymentSource(row: Pick<ToBookRow, 'kind' | 'cashAccountId'>): string {
  return row.kind === 'bank' ? `bank:${row.cashAccountId ?? ''}` : row.kind
}

/**
 * Whether the list shows its Betalning column: only when the rows on screen
 * come from more than one source. With one source the column would repeat
 * the same name on every row; it returns as soon as a second source shows.
 */
export function toBookShowsPaymentColumn(rows: readonly Pick<ToBookRow, 'kind' | 'cashAccountId'>[]): boolean {
  return new Set(rows.map(toBookPaymentSource)).size > 1
}

/** How many rows each filter holds. */
export function toBookCounts(rows: readonly ToBookRow[]): Record<ToBookFilter, number> {
  return Object.fromEntries(TO_BOOK_FILTERS.map((f) => [f, rows.filter((r) => inToBookFilter(r, f)).length])) as Record<
    ToBookFilter,
    number
  >
}

/**
 * A row's amount as the list and the booking screen write it: money in on a
 * bank row or the skattekonto carries a "+" (it shows green beside it), a
 * document's amount has no sign of its own, no amount is no text.
 */
export function toBookAmountLabel(row: Pick<ToBookRow, 'kind' | 'amount' | 'currency'>): string {
  if (row.amount == null) return ''
  return `${toBookIsMoneyIn(row) ? '+' : ''}${formatRowAmount(row.amount, row.currency)}`
}

/** Money in on a bank row or the skattekonto: the list shows its amount green. */
export function toBookIsMoneyIn(row: Pick<ToBookRow, 'kind' | 'amount'>): boolean {
  return row.kind !== 'document' && row.amount != null && row.amount > 0
}

/** The list's page. */
export const TO_BOOK_PATH = '/att-bokfora'

/**
 * Where a "book these" link leads (Hem's and Behöver dig's row, Börja, ⌘K,
 * onboarding): Att bokföra where the booking screen is switched on, else the
 * page the link led to before it.
 */
export function toBookDoor(bookingScreen: boolean, before: string): string {
  return bookingScreen ? TO_BOOK_PATH : before
}

/**
 * Whether a row opens on the booking screen: a bank row, with the receipt
 * found for it if one was (the screen holds it as the row's underlag). A
 * bank row with another kind of document found for it (an invoice, which may
 * belong in leverantörsreskontran) and a document without a bank row open in
 * Inkommande, where those are decided.
 */
export function opensInBookingScreen(row: ToBookRow): boolean {
  if (row.kind !== 'bank' || row.transactionId === null || row.suggestion !== null) return false
  return row.underlag !== 'found' || (row.foundKind === 'receipt' && row.inboxItemId !== null)
}

/**
 * Where a row opens. A bank row with a suggestion opens where that match is
 * confirmed: an invoice, a ROT/RUT payout and an utlägg repayment in
 * Bankrader's match dialogs, a verifikat (a salary run's, the matcher's, or
 * the ledger's own) in the existing-verifikat matcher, here on the list. A
 * salary run to book opens on the run's own page.
 */
export type ToBookDoor = 'screen' | 'inbox' | 'bank_rows' | 'match_voucher' | 'salary_run' | 'skattekonto'

export function toBookRowDoor(row: ToBookRow): ToBookDoor {
  if (row.kind === 'skattekonto') return 'skattekonto'
  if (row.kind === 'document') return 'inbox'
  switch (row.suggestion?.kind) {
    case 'invoice':
    case 'supplier_invoice':
    case 'rot_rut':
    case 'expense_payout':
      return 'bank_rows'
    case 'salary':
    case 'voucher':
    case 'ledger':
      return 'match_voucher'
    case 'salary_to_book':
      return 'salary_run'
  }
  return opensInBookingScreen(row) ? 'screen' : 'inbox'
}

/** Bankrader on a bank row, with the row's suggested match open (the page's ?highlight and ?open=match). */
export function bankRowMatchHref(transactionId: string): string {
  return `/transactions?${new URLSearchParams({ view: 'inbox', highlight: transactionId, open: 'match' })}`
}

/** The verifikat the existing-verifikat matcher opens with picked, for a row whose suggestion names one. */
export function suggestedJournalEntryId(row: ToBookRow): string | null {
  const suggestion = row.suggestion
  if (suggestion?.kind === 'salary' || suggestion?.kind === 'voucher') return suggestion.journalEntryId
  return null
}

/** What the booking screen books for a row that opens there: its bank row, with the receipt found for it. */
export function toBookScreenSubject(row: ToBookRow): BookingScreenSubject {
  return {
    kind: 'transaction',
    transactionId: row.transactionId as string,
    account: null,
    ...(row.underlag === 'found' && row.inboxItemId ? { foundItemId: row.inboxItemId } : {}),
  }
}

/**
 * The bank rows the booking screen steps through (J, K, and the next row
 * after Bokför): the rows the list shows, in its order, that open there.
 */
export function bookingWalk(rows: readonly ToBookRow[], view: ToBookView): string[] {
  return toBookShownRows(rows, view).filter(opensInBookingScreen).map((r) => r.transactionId as string)
}

/** The list's filter in its address (?visa=), so the way back and the walk keep it. Alla has none. */
export const TO_BOOK_FILTER_PARAM = 'visa'
const FILTER_SLUGS: Record<Exclude<ToBookFilter, 'all'>, string> = {
  missing: 'saknar-underlag',
  found: 'kvitto-hittat',
  suggested: 'att-matcha',
  no_bank: 'utan-bankrad',
  skattekonto: 'skattekonto',
}

/** The filter an address names; an unknown or missing one is Alla. */
export function toBookFilterFromSlug(slug: string | null | undefined): ToBookFilter {
  const hit = (Object.keys(FILTER_SLUGS) as Exclude<ToBookFilter, 'all'>[]).find((f) => FILTER_SLUGS[f] === slug)
  return hit ?? 'all'
}

/**
 * The list's address under a filter, with its search and sort
 * (lib/navigation/list-view-query.ts): the booking screen and Inkommande
 * return to it, so the list opens as it was left.
 */
export function toBookListHref(filter: ToBookFilter, { search = '', sort }: Omit<ToBookView, 'filter'> = {}): string {
  const isDefaultSort = !sort || (sort.column === DEFAULT_SORT.column && sort.direction === DEFAULT_SORT.direction)
  return listViewHref(
    TO_BOOK_PATH,
    listViewQuery('', {
      [TO_BOOK_FILTER_PARAM]: filter === 'all' ? null : FILTER_SLUGS[filter],
      [LIST_SEARCH_KEY]: search,
      ...listSortKeys(isDefaultSort ? null : sort),
    }),
  )
}

/** The address parameter that names the list to return to (as on the booking screen). */
export const TO_BOOK_RETURN_PARAM = 'tillbaka'

/**
 * A return address to the list, with its view, or null for anything else:
 * Inkommande's focus view, opened from a document row, returns there.
 */
export function toBookReturnPath(raw: string | null | undefined): string | null {
  const path = safeReturnPath(raw)
  return path && toBookViewOfBack(path) !== null ? path : null
}

/**
 * The view a return address to the list carries, or null when the address
 * is not the list: the booking screen then has no rows to step through.
 */
export function toBookViewOfBack(back: string | null): ToBookView | null {
  if (!back) return null
  const at = back.indexOf('?')
  const path = at === -1 ? back : back.slice(0, at)
  if (path !== TO_BOOK_PATH) return null
  const params = new URLSearchParams(at === -1 ? '' : back.slice(at + 1))
  const search = readListSearch(params)
  const sort = readListSort(params, TX_SORT_COLUMNS)
  return {
    filter: toBookFilterFromSlug(params.get(TO_BOOK_FILTER_PARAM)),
    ...(search ? { search } : {}),
    ...(sort ? { sort } : {}),
  }
}

/** Bankrader's page, as the booking screen's return address names it. */
const BANK_ROWS_PATH = '/transactions'

/** Where the rows the booking screen steps through come from: Att bokföra's list, or Bankrader. */
export type BookingWalkFrom = 'to_book' | 'bank_rows'

/**
 * The rows the booking screen steps through (J, K, and the next row after
 * Bokför), read off its return address, or null when it has none. Opened
 * from Att bokföra: the rows its view shows. Opened from Bankrader,
 * whatever its view, filter or search: Att bokföra's rows (Alla), so the
 * same bank rows in the same order, while the way back stays Bankrader.
 * Opened from anywhere else (Hem, Verifikat, an address without a return
 * page, one that is not a page the screen returns to): nothing to step to.
 */
export function bookingWalkOfBack(back: string | null): { view: ToBookView; from: BookingWalkFrom } | null {
  const view = toBookViewOfBack(back)
  if (view !== null) return { view, from: 'to_book' }
  const path = safeReturnPath(back)
  return path !== null && path.split(/[?#]/)[0] === BANK_ROWS_PATH ? { view: { filter: 'all' }, from: 'bank_rows' } : null
}

const NO_ROWS: readonly ToBookRow[] = []

/**
 * The rows the booking screen's walk is built from (its position, the rows
 * before and after, where Bokför leads). From Att bokföra: the rows as read,
 * which the list read in full before it opened the screen. From Bankrader:
 * only rows read while every read that decides where a row opens had
 * answered (`settled`): the rows read now when they are, else the last rows
 * that were, else none. Rows read since (the bank rows read again after a
 * booking, their suggestions still out) never enter the walk, so it never
 * steps to a row Att bokföra opens where its match is confirmed.
 */
export function bookingWalkRows(
  from: BookingWalkFrom,
  read: { rows: readonly ToBookRow[]; settled: boolean },
  lastSettled: readonly ToBookRow[] | null,
): readonly ToBookRow[] {
  if (from === 'to_book') return read.rows
  return read.settled ? read.rows : (lastSettled ?? NO_ROWS)
}
