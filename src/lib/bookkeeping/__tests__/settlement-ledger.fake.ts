/**
 * A company's vouchers for the coverage tests (ledger-coverage,
 * feed-row-coverage): answers fetchEntryLines by evaluating the filters the
 * code sends (eq, gte, in), as PostgREST would, so a test states vouchers and
 * reads the coverage instead of restating the query. A filter it does not know
 * fails the test rather than being skipped.
 */
import type { fetchEntryLines, FetchEntryLinesOptions } from '@/lib/bookkeeping/entry-lines'

export interface FakeVoucher {
  id: string
  entry_date: string
  voucher_number: number
  /** Default 'A'. */
  voucher_series?: string
  /** Default 'company-1'. */
  company_id?: string
  /** Default 'posted'. */
  status?: string
  /** Default 'manual'. */
  source_type?: string
  /** A mailed SIE file's verifikat (source_type 'import'), as imported_entries says. */
  mailed_file?: boolean
  /**
   * The bank or feed rows the voucher was made to book, each with the account
   * it settles on and its amount. Default []: written by hand. Bulk book and
   * categorize fill it.
   */
  bank_booking_context?: Array<{ transaction_id: string; settlement_account: string; amount?: number }>
  /** The accounts it has lines on. Default ['1686']. */
  accounts?: string[]
  /** Its line's net on each of those accounts, debit positive. Default 100. */
  net?: number
}

type Row = Record<string, unknown>

function matches(filter: ((q: unknown) => unknown) | undefined, row: Row): boolean {
  if (!filter) return true
  let ok = true
  const builder: unknown = new Proxy(
    {},
    {
      get: (_target, op) => (column: string, value: unknown) => {
        const actual = row[column]
        const text = typeof actual === 'object' && actual !== null ? JSON.stringify(actual) : String(actual)
        if (op === 'eq') ok &&= text === String(value)
        else if (op === 'gte') ok &&= text >= String(value)
        else if (op === 'in') ok &&= (value as unknown[]).map(String).includes(text)
        else throw new Error(`settlement-ledger.fake: no ${String(op)} filter`)
        return builder
      },
    },
  )
  filter(builder)
  return ok
}

/** fetchEntryLines over `vouchers`: their lines that pass the entry and line filters. */
export function fakeLedger(vouchers: FakeVoucher[]): typeof fetchEntryLines {
  return (async (options: FetchEntryLinesOptions) => {
    const lines: Row[] = []
    for (const voucher of vouchers) {
      const entry = {
        company_id: 'company-1',
        status: 'posted',
        source_type: 'manual',
        bank_booking_context: [],
        voucher_series: 'A',
        ...voucher,
      }
      if (!matches(options.filterEntries, entry)) continue
      for (const account_number of voucher.accounts ?? ['1686']) {
        const net = voucher.net ?? 100
        const line: Row = {
          account_number,
          debit_amount: net > 0 ? net : 0,
          credit_amount: net < 0 ? -net : 0,
        }
        if (!matches(options.filterLines, line)) continue
        const key = options.attachEntriesAs === undefined ? 'journal_entries' : options.attachEntriesAs
        if (key !== null) {
          line[key] = {
            id: entry.id,
            entry_date: entry.entry_date,
            voucher_series: entry.voucher_series,
            voucher_number: entry.voucher_number,
            bank_booking_context: entry.bank_booking_context,
          }
        }
        lines.push(line)
      }
    }
    return lines
  }) as typeof fetchEntryLines
}
