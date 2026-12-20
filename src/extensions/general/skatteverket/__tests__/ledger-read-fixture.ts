import { CANCELLATION_LOOKAROUND_DAYS } from '@/lib/skatteverket/skattekonto-cancelled-entries'
import { addDaysIso } from '@/lib/dates/iso'

/**
 * The skattekonto matcher's ledger read (loadEntryViews in
 * ../lib/skattekonto-match), answered from verifikat on
 * createQueuedMockSupabase. get_entries_with_account_lines answers the posted
 * ones with all their lines, once per read. The tables answer in the order
 * they are asked: no drafts, the rows already linked to the verifikat, the
 * live settlements. Without a verifikat nothing more than the drafts is read.
 */

type Answer = { data?: unknown; error?: unknown }
export type Enqueue = (result: Answer) => void
/** The client of createQueuedMockSupabase, as far as the ledger read's fixture needs it. */
export interface LedgerMock {
  rpc: { mockResolvedValueOnce: (answer: Answer) => unknown; mock: { calls: unknown[][] } }
}

export interface LedgerEntry {
  id: string
  voucher: number
  date: string
  /** All lines: [account, debit, credit]. */
  lines: Array<[string, number, number]>
  description?: string
  /** 'manual' unless it says otherwise. */
  source?: string
}

/** What get_entries_with_account_lines answers: the verifikat, posted. */
export function ledgerAnswer(entries: LedgerEntry[]): Answer {
  const data = entries.map((entry) => ({
    id: entry.id,
    voucher_series: 'A',
    voucher_number: entry.voucher,
    entry_date: entry.date,
    description: entry.description ?? `Verifikat ${entry.voucher}`,
    status: 'posted',
    source_type: entry.source ?? 'manual',
    source_id: null,
    reverses_id: null,
    correction_of_id: null,
    lines: entry.lines.map(([account_number, debit_amount, credit_amount], i) => ({
      id: `${entry.id}-${i}`,
      account_number,
      debit_amount,
      credit_amount,
    })),
  }))
  return { data, error: null }
}

export function enqueueLedger(
  supabase: LedgerMock,
  enqueue: Enqueue,
  entries: LedgerEntry[],
  { linked = { data: [] }, settlements = { data: [] } }: { linked?: Answer; settlements?: Answer } = {},
) {
  supabase.rpc.mockResolvedValueOnce(ledgerAnswer(entries))
  enqueue({ data: [] })
  if (entries.length === 0) return
  enqueue(linked)
  enqueue(settlements)
}

/** The entry dates each ledger read was for: what it asked of the database, less the storno lookaround. */
export function ledgerWindows(supabase: LedgerMock): Array<{ from: string; to: string }> {
  return supabase.rpc.mock.calls
    .filter(([name]) => name === 'get_entries_with_account_lines')
    .map(([, args]) => {
      const { p_start, p_end } = args as { p_start: string; p_end: string }
      return {
        from: addDaysIso(p_start, CANCELLATION_LOOKAROUND_DAYS),
        to: addDaysIso(p_end, -CANCELLATION_LOOKAROUND_DAYS),
      }
    })
}
