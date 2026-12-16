/**
 * Booking many skattekonto rows at once from a list: which of the ticked rows
 * may go, what the confirm sums up, and the call itself. One definition for
 * the two lists that offer it, Bankrader (app/(dashboard)/transactions) and
 * the skattekonto page (app/(dashboard)/skattekonto).
 *
 * The rule only decides what a list offers: POST .../transaktioner/
 * bokfor-batch judges every row again and answers per row.
 *
 * Client-safe.
 */
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import { payoutCreditAccounts } from './rot-rut-payout-accounts'
import { isSkattekontoRowBeforeHistory } from './skattekonto-open-rows'
import type {
  SkattekontoBatchResult,
  SkattekontoBatchRowResult,
  SkattekontoTransactionWithSuggestion,
} from '@/types/skatteverket'

const BATCH_URL = '/api/extensions/ext/skatteverket/skattekonto/transaktioner/bokfor-batch'

/** Rows per request: small enough that the progress moves (the route takes 200). */
const CHUNK = 25

/** Why a ticked row is left out of a bulk booking. */
export type SkattekontoBulkHoldReason =
  /** A verifikat holds it already. */
  | 'booked'
  /** Still to come at Skatteverket: nothing to book yet. */
  | 'upcoming'
  /** Dated before the ingående balans on the skattekonto account, which carries it. */
  | 'opening_balance'
  /** The server refused it a moment ago. */
  | 'refused'
  /** A verifikat looks like the same event. */
  | 'possible_duplicate'
  /** No rule matched, so there is no booking to confirm. */
  | 'no_proposal'

/**
 * A skattekonto row qualifies for bulk booking (null) when the outcome is
 * fully deterministic: a rule matched (booking_suggestion), it is not a likely
 * duplicate (match_suggestion), it is unbooked, and it is an event that has
 * happened and that the ingående balans does not carry already.
 */
export function skattekontoBulkHoldReason(
  row: SkattekontoTransactionWithSuggestion,
  openingDate: string | null,
): SkattekontoBulkHoldReason | null {
  if (row.journal_entry_id) return 'booked'
  if (row.status === 'upcoming') return 'upcoming'
  if (isSkattekontoRowBeforeHistory(row, openingDate)) return 'opening_balance'
  if (row.match_suggestion != null) return 'possible_duplicate'
  if (row.booking_suggestion == null) return 'no_proposal'
  return null
}

export interface SkattekontoBulkSplit {
  /** The rows a bulk booking takes, in the order given. */
  bookable: SkattekontoTransactionWithSuggestion[]
  /** The rows it leaves out, counted per reason, most rows first. */
  held: { reason: SkattekontoBulkHoldReason; count: number }[]
}

/**
 * The ticked rows split into what a bulk booking takes and what it leaves
 * out. `refusedIds` are rows the server has refused since the list was
 * opened: asking again would get the same answer.
 */
export function splitSkattekontoBulk(
  rows: readonly SkattekontoTransactionWithSuggestion[],
  openingDate: string | null,
  refusedIds?: ReadonlySet<string>,
): SkattekontoBulkSplit {
  const bookable: SkattekontoTransactionWithSuggestion[] = []
  const counts = new Map<SkattekontoBulkHoldReason, number>()
  for (const row of rows) {
    const reason = skattekontoBulkHoldReason(row, openingDate) ?? (refusedIds?.has(row.id) ? 'refused' : null)
    if (reason === null) bookable.push(row)
    else counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  return {
    bookable,
    held: [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  }
}

export interface SkattekontoBulkGroup {
  label: string
  /** The counter account, or several ("1513, 3001, 2611") for a rot/rut set-off. */
  account: string
  count: number
  sum: number
}

/**
 * The confirm's summary: rows grouped by their deterministic suggestion
 * ("3 × Intäktsränta skattekonto → 8314") with per-group sums. A rot/rut
 * set-off booked as its begäran's payout names every account it credits, as
 * the single-row dialog does. Count-based on purpose: voucher numbers are
 * assigned atomically at commit, so predicting them here would lie under
 * concurrency.
 */
export function summariseSkattekontoBulk(rows: readonly SkattekontoTransactionWithSuggestion[]): {
  groups: SkattekontoBulkGroup[]
  total: number
} {
  const byKey = new Map<string, SkattekontoBulkGroup>()
  for (const row of rows) {
    const suggestion = row.booking_suggestion
    if (!suggestion) continue
    const label = suggestion.label ?? suggestion.account_name ?? row.transaktionstext
    const account = suggestion.rot_rut_payout
      ? payoutCreditAccounts(suggestion.rot_rut_payout.leg).join(', ')
      : suggestion.account
    const key = `${account}|${label}`
    const group = byKey.get(key) ?? { label, account, count: 0, sum: 0 }
    group.count += 1
    group.sum = roundOre(group.sum + Number(row.belopp_skatteverket))
    byKey.set(key, group)
  }
  const groups = [...byKey.values()]
  return { groups, total: roundOre(groups.reduce((sum, g) => sum + g.sum, 0)) }
}

/**
 * Books the rows, server-side draft and commit per row, in chunks so
 * `onProgress` (rows answered so far) moves. Every id gets a result: a chunk
 * that failed as a whole answers UNKNOWN for each of its rows. Never throws.
 */
export async function bookSkattekontoRows(
  ids: readonly string[],
  onProgress: (done: number) => void,
): Promise<SkattekontoBatchRowResult[]> {
  const results: SkattekontoBatchRowResult[] = []
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK)
    try {
      const res = await fetch(BATCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: chunk }),
      })
      const json = await res.json()
      if (res.ok) {
        results.push(...(json.data as SkattekontoBatchResult).results)
      } else {
        const message = getErrorMessage(json, { statusCode: res.status })
        for (const id of chunk) {
          results.push({ id, ok: false, error_code: 'UNKNOWN', error_message: message })
        }
      }
    } catch {
      for (const id of chunk) {
        results.push({ id, ok: false, error_code: 'UNKNOWN' })
      }
    }
    onProgress(Math.min(i + CHUNK, ids.length))
  }
  return results
}
