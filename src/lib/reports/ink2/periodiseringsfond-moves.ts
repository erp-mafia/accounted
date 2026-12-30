import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { roundOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import { fondAccountNames } from './periodiseringsfond-cohort'
import { isFondAccount } from './periodiseringsfond-uppraekning'

/** What one verifikat took off one fond account and put on another. */
export interface FondMove {
  from: string
  to: string
  amount: number
}

interface FondLine {
  account_number: string
  debit_amount: number | null
  credit_amount: number | null
  journal_entries: { id: string; entry_date: string; voucher_number: number | null; reverses_id: string | null }
}

/**
 * The year's moves between fond accounts, in the order they were booked: a
 * verifikat with one fond account in debit and one that names another year
 * than this one in credit. A fond that was moved and then återförd from its
 * new account leaves nothing on that account and has its income on 8819, so
 * the balances alone read it as an återföring from the old one.
 *
 * Growth on this year's fond, or on one that names no year, is an avsättning,
 * as in movedBetweenFonder. The verifikat are read only when an account that
 * names another year was credited over the year.
 */
export async function loadFondMoves(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  /** The year the räkenskapsår ends in. */
  fiscalYear: number,
  /** The year's trial balance. */
  rows: readonly TrialBalanceRow[],
): Promise<FondMove[]> {
  const canReceive = (account: string) => fondAccountNames(account, fiscalYear) === 'another year'
  const fonder = rows.filter((row) => isFondAccount(row.account_number))
  if (!fonder.some((row) => canReceive(row.account_number) && row.period_credit >= 0.005)) return []

  const lines = await fetchEntryLines<FondLine>({
    supabase,
    entryColumns: 'id, entry_date, voucher_number, reverses_id',
    lineColumns: 'account_number, debit_amount, credit_amount',
    filterEntries: (query) =>
      query.eq('company_id', companyId).eq('fiscal_period_id', fiscalPeriodId).in('status', ['posted', 'reversed']),
    filterLines: (query) => query.in('account_number', fonder.map((row) => row.account_number)),
  })

  const byEntry = new Map<string, { entry: FondLine['journal_entries']; net: Map<string, number> }>()
  for (const line of lines) {
    const entry = line.journal_entries
    const group = byEntry.get(entry.id) ?? { entry, net: new Map<string, number>() }
    const debit = (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)
    group.net.set(line.account_number, roundOre((group.net.get(line.account_number) ?? 0) + debit))
    byEntry.set(entry.id, group)
  }
  // A verifikat and its storno in the same year moved nothing.
  for (const { entry } of [...byEntry.values()]) {
    if (entry.reverses_id && byEntry.has(entry.reverses_id)) {
      byEntry.delete(entry.id)
      byEntry.delete(entry.reverses_id)
    }
  }

  const booked = [...byEntry.values()].sort(
    (a, b) =>
      a.entry.entry_date.localeCompare(b.entry.entry_date) || (a.entry.voucher_number ?? 0) - (b.entry.voucher_number ?? 0),
  )
  const moves: FondMove[] = []
  for (const { net } of booked) {
    const taken = [...net].filter(([, balance]) => balance >= 0.005).sort()
    for (const [to, balance] of [...net].filter(([account, amount]) => amount <= -0.005 && canReceive(account)).sort()) {
      let left = -balance
      for (const source of taken) {
        const amount = roundOre(Math.min(left, source[1]))
        if (amount < 0.005) continue
        moves.push({ from: source[0], to, amount })
        source[1] = roundOre(source[1] - amount)
        left = roundOre(left - amount)
      }
    }
  }
  return moves
}
