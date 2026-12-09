import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { fetchEntriesWithAccountLines, fetchEntryLines, type AccountLinesEntry, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { isPurchaseAccount } from '@/lib/bookkeeping/bas-data/purchase-accounts'
import { isBasRevenueAccount } from '@/lib/bookkeeping/result-account-ranges'
import { listAllMissingUnderlagIds } from '@/lib/bookkeeping/missing-underlag'
import { voucherDisplayAmount } from '@/lib/bookkeeping/voucher-display-amount'
import { roundOre } from '@/lib/money'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

/**
 * Alla inköp (/purchases): every purchase the books hold for a fiscal year, in
 * one list, whichever way it was booked: a registered leverantörsfaktura, a
 * card or bank purchase booked from its bank row, an utlägg, or a verifikat
 * booked by hand or imported from an earlier system. The ledger is the
 * source, so the list is the same set of verifikat whatever path wrote them,
 * and a purchase is listed once: a leverantörsfaktura's payment moves money
 * from 1930 to 2440 and touches no purchase account.
 *
 * What counts as a purchase (purchaseOf):
 * - a posted verifikat written by one of the purchase paths (PURCHASE_SOURCES):
 *   a reversed original, a storno, accruals, year-end, salaries, sales and
 *   tax account events are other paths;
 * - whose lines on purchase accounts (isPurchaseAccount, bas-data/purchase-accounts.ts) do not net to zero:
 *   moving a cost from one account to another, or into an asset, is not a
 *   purchase. A net credit is a kreditfaktura or a refund, listed as negative;
 * - where the purchase outweighs any sale on the same verifikat: a payout
 *   with the platform's fee taken from it is a sale, while a purchase
 *   carrying an öresavrundning on 3740 stays a purchase.
 *
 * Belopp is the verifikat's own Belopp (voucherDisplayAmount), the number the
 * Verifikationer list shows for it, signed by the purchase's direction.
 */

/** The verifikat paths that book purchases. */
export const PURCHASE_SOURCES = [
  'supplier_invoice_registered',
  'supplier_invoice_cash_payment',
  'supplier_invoice_privately_paid',
  'supplier_credit_note',
  'bank_transaction',
  'inbox_item',
  'spend_item',
  'expense_claim',
  'manual',
  'correction',
  'import',
] as const

export type PurchaseKind = 'supplier_invoice' | 'bank' | 'expense' | 'other'

const KIND_BY_SOURCE: Record<(typeof PURCHASE_SOURCES)[number], PurchaseKind> = {
  supplier_invoice_registered: 'supplier_invoice',
  supplier_invoice_cash_payment: 'supplier_invoice',
  supplier_invoice_privately_paid: 'supplier_invoice',
  supplier_credit_note: 'supplier_invoice',
  bank_transaction: 'bank',
  inbox_item: 'bank',
  spend_item: 'bank',
  expense_claim: 'expense',
  manual: 'other',
  correction: 'other',
  import: 'other',
}

export const PURCHASE_KINDS: readonly PurchaseKind[] = ['supplier_invoice', 'bank', 'expense', 'other']

export { isPurchaseAccount }

export interface PurchaseEntryLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
}

export interface PurchaseEntry {
  id: string
  voucher_series: string | null
  voucher_number: number
  entry_date: string
  description: string
  status: string
  source_type: string | null
  lines: readonly PurchaseEntryLine[]
}

export interface PurchaseRow {
  id: string
  voucherSeries: string | null
  voucherNumber: number
  date: string
  description: string
  kind: PurchaseKind
  /** The purchase account carrying the most of it. */
  account: string
  accountName: string | null
  /** How many other purchase accounts it is split over. */
  otherAccounts: number
  /** The verifikat's Belopp, negative for a kreditfaktura or a refund. */
  amount: number
  /** The verifikat needs an underlag and has none (the Verifikationer list's saknar underlag set). */
  missingUnderlag: boolean
}

function num(v: number | string | null | undefined): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function isPurchaseSource(source: string | null): source is (typeof PURCHASE_SOURCES)[number] {
  return !!source && (PURCHASE_SOURCES as readonly string[]).includes(source)
}

/**
 * The purchase a verifikat records, or null when it is not one (the rule is
 * in the file comment). Pure: the caller passes the company's money accounts
 * (voucherDisplayAmount) and account names.
 */
export function purchaseOf(
  entry: PurchaseEntry,
  options: { moneyAccounts?: ReadonlySet<string>; accountNames?: ReadonlyMap<string, string>; missingUnderlag?: ReadonlySet<string> } = {},
): PurchaseRow | null {
  if (entry.status !== 'posted' || !isPurchaseSource(entry.source_type)) return null
  const byAccount = new Map<string, number>()
  let revenue = 0
  for (const line of entry.lines) {
    const net = num(line.debit_amount) - num(line.credit_amount)
    if (isPurchaseAccount(line.account_number)) {
      byAccount.set(line.account_number, (byAccount.get(line.account_number) ?? 0) + net)
    } else if (isBasRevenueAccount(line.account_number)) {
      revenue += net
    }
  }
  const purchase = roundOre([...byAccount.values()].reduce((a, b) => a + b, 0))
  if (purchase === 0) return null
  if (Math.abs(roundOre(revenue)) >= Math.abs(purchase)) return null

  // The account carrying the most of it, in the purchase's direction.
  const sign = purchase > 0 ? 1 : -1
  const ranked = [...byAccount.entries()]
    .filter(([, net]) => roundOre(net) * sign > 0)
    .sort((a, b) => b[1] * sign - a[1] * sign || a[0].localeCompare(b[0]))
  const [account] = ranked[0]!
  const display = voucherDisplayAmount({ source_type: entry.source_type, lines: entry.lines }, options.moneyAccounts)

  return {
    id: entry.id,
    voucherSeries: entry.voucher_series,
    voucherNumber: entry.voucher_number,
    date: entry.entry_date,
    description: entry.description,
    kind: KIND_BY_SOURCE[entry.source_type],
    account,
    accountName: options.accountNames?.get(account) ?? null,
    otherAccounts: ranked.length - 1,
    amount: roundOre(display.amount * sign),
    missingUnderlag: options.missingUnderlag?.has(entry.id) ?? false,
  }
}

/** Newest first, then the voucher order within a day. */
export function comparePurchases(a: PurchaseRow, b: PurchaseRow): number {
  return (
    b.date.localeCompare(a.date) ||
    (b.voucherSeries ?? '').localeCompare(a.voucherSeries ?? '') ||
    b.voucherNumber - a.voucherNumber
  )
}

/** What the list asks for: one way in, a search, and the page. */
export interface PurchaseQuery {
  kind?: PurchaseKind | null
  q?: string | null
  offset?: number
  limit?: number
}

export type PurchaseCounts = Record<'all' | PurchaseKind, number>

/** One page of the year's purchases, with what the whole filtered set adds up to. */
export interface PurchasePage {
  rows: PurchaseRow[]
  /** The rows the kind and the search leave, all of them, not only this page. */
  total: { count: number; amount: number }
  /** Per kind under the search: the segments' counts. */
  counts: PurchaseCounts
}

export const PURCHASE_PAGE_DEFAULT = 300
export const PURCHASE_PAGE_MAX = 1000

/** A search hit: the description or the account's name holds it, the account starts with it, or it is the verifikat. */
export function matchesPurchaseSearch(row: PurchaseRow, needle: string): boolean {
  const q = needle.trim().toLowerCase()
  if (!q) return true
  return (
    row.description.toLowerCase().includes(q) ||
    (row.accountName ?? '').toLowerCase().includes(q) ||
    row.account.startsWith(q) ||
    formatVoucher({ voucher_series: row.voucherSeries, voucher_number: row.voucherNumber }).toLowerCase() === q
  )
}

/** The page the query asks for out of the year's purchases (sorted), with the filtered set's count and sum. */
export function pagePurchases(all: readonly PurchaseRow[], query: PurchaseQuery = {}): PurchasePage {
  const searched = all.filter((r) => matchesPurchaseSearch(r, query.q ?? ''))
  const counts: PurchaseCounts = { all: searched.length, supplier_invoice: 0, bank: 0, expense: 0, other: 0 }
  for (const r of searched) counts[r.kind]++
  const shown = query.kind ? searched.filter((r) => r.kind === query.kind) : searched
  const offset = Math.max(0, query.offset ?? 0)
  const limit = Math.min(PURCHASE_PAGE_MAX, Math.max(1, query.limit ?? PURCHASE_PAGE_DEFAULT))
  return {
    rows: shown.slice(offset, offset + limit),
    total: { count: shown.length, amount: roundOre(shown.reduce((sum, r) => sum + r.amount, 0)) },
    counts,
  }
}

/**
 * The months [start, end] covers, each as its own [start, end]: the year is
 * read a month at a time, so no single read of a ledger with tens of
 * thousands of verifikat a year meets the statement timeout.
 */
export function monthSpans(start: string, end: string): Array<{ start: string; end: string }> {
  const spans: Array<{ start: string; end: string }> = []
  let [y, m] = start.slice(0, 7).split('-').map(Number) as [number, number]
  let from = start
  while (from <= end) {
    const ny = m === 12 ? y + 1 : y
    const nm = m === 12 ? 1 : m + 1
    const next = `${ny}-${String(nm).padStart(2, '0')}-01`
    // The month's last day: the day before the next month's first.
    const last = new Date(Date.UTC(ny, nm - 1, 1) - 86_400_000).toISOString().slice(0, 10)
    spans.push({ start: from, end: last < end ? last : end })
    from = next
    y = ny
    m = nm
  }
  return spans
}

/** Months read at the same time. */
const MONTHS_AT_ONCE = 3

/** The posted verifikat in [start, end] with a line on `accounts`, each with all its lines. */
async function loadEntries(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; start: string; end: string },
  accounts: string[],
): Promise<PurchaseEntry[]> {
  const spans = monthSpans(period.start, period.end)
  const read: PurchaseEntry[] = []
  let missingFunction = false
  for (let i = 0; i < spans.length && !missingFunction; i += MONTHS_AT_ONCE) {
    const batch = await Promise.all(
      spans.slice(i, i + MONTHS_AT_ONCE).map((span) =>
        fetchEntriesWithAccountLines(supabase, companyId, { ...span, accounts, statuses: ['posted'], allLines: true }),
      ),
    )
    for (const rows of batch) {
      if (rows === null) missingFunction = true
      else read.push(...rows.map((r: AccountLinesEntry) => ({ ...r, lines: r.lines })))
    }
  }
  if (!missingFunction) return read

  // A database without get_entries_with_account_lines yet (a self-hosted
  // instance not migrated): the period's posted verifikat the paged way.
  const lines = await fetchEntryLines<PurchaseEntryLine & { journal_entry_id: string; journal_entries: Omit<PurchaseEntry, 'lines'> }>({
    supabase,
    entryColumns: 'id, voucher_series, voucher_number, entry_date, description, status, source_type',
    lineColumns: 'id, journal_entry_id, account_number, debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q.eq('company_id', companyId).eq('fiscal_period_id', period.id).eq('status', 'posted').in('source_type', [...PURCHASE_SOURCES]),
  })
  const byEntry = new Map<string, PurchaseEntry>()
  for (const line of lines) {
    const entry = byEntry.get(line.journal_entry_id) ?? { ...line.journal_entries, lines: [] as PurchaseEntryLine[] }
    ;(entry.lines as PurchaseEntryLine[]).push({
      account_number: line.account_number,
      debit_amount: line.debit_amount,
      credit_amount: line.credit_amount,
    })
    byEntry.set(line.journal_entry_id, entry)
  }
  return [...byEntry.values()]
}

/**
 * One page of the purchases in a fiscal period, newest first, with the
 * filtered set's count and sum and the per-kind counts. The whole year is
 * read and judged (the sum needs every row); only the page travels.
 *
 * @throws on a failed read (the route answers it as a failed load).
 */
export async function listPurchases(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; start: string; end: string },
  query: PurchaseQuery = {},
): Promise<PurchasePage> {
  const chart = await fetchAllRows<{ account_number: string; account_name: string }>(({ from, to }) =>
    supabase
      .from('chart_of_accounts')
      .select('account_number, account_name')
      .eq('company_id', companyId)
      .order('account_number', { ascending: true })
      .range(from, to),
  )
  const accountNames = new Map(chart.map((a) => [a.account_number, a.account_name]))
  const purchaseAccounts = chart.map((a) => a.account_number).filter(isPurchaseAccount)
  if (purchaseAccounts.length === 0) return pagePurchases([], query)

  const [entries, cashAccounts, missing] = await Promise.all([
    loadEntries(supabase, companyId, period, purchaseAccounts),
    fetchAllRows<{ ledger_account: string | null }>(({ from, to }) =>
      supabase.from('cash_accounts').select('ledger_account').eq('company_id', companyId).order('id', { ascending: true }).range(from, to),
    ),
    listAllMissingUnderlagIds(supabase, companyId, { periodId: period.id }),
  ])
  const moneyAccounts = new Set(cashAccounts.map((a) => a.ledger_account).filter((a): a is string => !!a))
  const missingUnderlag = new Set(missing)

  const rows: PurchaseRow[] = []
  for (const entry of entries) {
    const row = purchaseOf(entry, { moneyAccounts, accountNames, missingUnderlag })
    if (row) rows.push(row)
  }
  rows.sort(comparePurchases)
  return pagePurchases(rows, query)
}
