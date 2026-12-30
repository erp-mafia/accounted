import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { roundOre, sumOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import { fondAccountNames } from './periodiseringsfond-cohort'
import { fondMovementsFromTrialBalance, isFondAccount } from './periodiseringsfond-uppraekning'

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
  journal_entries: {
    id: string
    entry_date: string
    voucher_series: string | null
    voucher_number: number | null
    reverses_id: string | null
    source_type: string | null
  }
}

/** One verifikat's net per account, debit positive: its fond accounts and BAS 8810-8819. */
interface FondVerifikat {
  entry: FondLine['journal_entries']
  net: Map<string, number>
}

/** The result accounts of the fonder (BAS 8810-8819), as fondCostsOnResult reads them. */
const FOND_RESULT_ACCOUNTS = Array.from({ length: 10 }, (_, digit) => `881${digit}`)

/**
 * The year's moves between fond accounts of what was held at its start. A
 * fond that was moved and then återförd from its new account leaves nothing on
 * that account and has its income on 8819, so the balances alone read it as an
 * återföring from the old one.
 *
 * The list only makes a warning (computePeriodiseringsfondUppraekning), so it
 * holds the plain case and is empty otherwise:
 *
 *   - The verifikat takes an amount from one fond account and puts the same on
 *     one that names another year than this one, and has nothing on another
 *     fond account or on 881x. Growth on this year's fond, or on one that
 *     names no year, is an avsättning, as in movedBetweenFonder.
 *   - Nothing was taken off the new account before it: that is an återföring
 *     on the wrong fond put right.
 *   - No other verifikat put anything on the old account: then what was moved
 *     need not be what was held.
 *   - No account is both the old one and the new one: a move and its way back.
 *
 * The verifikat are read only when an account that names another year was
 * credited over the year.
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
    entryColumns: 'id, entry_date, voucher_series, voucher_number, reverses_id, source_type',
    lineColumns: 'account_number, debit_amount, credit_amount',
    filterEntries: (query) =>
      query.eq('company_id', companyId).eq('fiscal_period_id', fiscalPeriodId).in('status', ['posted', 'reversed']),
    filterLines: (query) =>
      query.in('account_number', [...fonder.map((row) => row.account_number), ...FOND_RESULT_ACCOUNTS]),
  })

  // The ingående balans is what was held, not something put there during the year.
  const verifikat = standingVerifikat(lines).filter(({ entry }) => entry.source_type !== 'opening_balance')
  const plain = verifikat.flatMap((one) => {
    const move = plainMove(one)
    return move && canReceive(move.to) ? [{ ...move, verifikat: one }] : []
  })
  const sources = new Set(plain.map(({ from }) => from))
  if (plain.some(({ to }) => sources.has(to))) return []
  if (verifikat.some(({ net }) => [...sources].some((account) => (net.get(account) ?? 0) <= -0.005))) return []

  /** What earlier verifikat took off an account. */
  const takenBefore = (account: string, one: FondVerifikat) =>
    sumOre(verifikat.filter((other) => isAfter(one, other)).map((other) => Math.max(0, other.net.get(account) ?? 0)))
  if (plain.some(({ to, verifikat: one }) => takenBefore(to, one) >= 0.005)) return []

  const opening = new Map(fondMovementsFromTrialBalance(rows).map((fund) => [fund.accountNumber, fund.opening]))
  return plain
    .map(({ from, to, amount, verifikat: one }) => ({
      from,
      to,
      amount: roundOre(Math.min(amount, (opening.get(from) ?? 0) - takenBefore(from, one))),
    }))
    .filter(({ amount }) => amount >= 0.005)
}

/** The verifikat as a move of one amount from one fond account to another, or null. */
function plainMove({ net }: FondVerifikat): FondMove | null {
  // Lines on 881x that cancel out are still an återföring and an avsättning.
  if (![...net.keys()].every(isFondAccount)) return null
  const booked = [...net].filter(([, balance]) => Math.abs(balance) >= 0.005).sort((a, b) => b[1] - a[1])
  if (booked.length !== 2) return null
  const [[from, taken], [to, put]] = booked
  return sumOre([taken, put]) === 0 ? { from, to, amount: taken } : null
}

/** Whether `later` is surely after `earlier`: on a later day, or the same day with a higher number in the same series. */
function isAfter(later: FondVerifikat, earlier: FondVerifikat): boolean {
  const [a, b] = [later.entry, earlier.entry]
  if (a.entry_date !== b.entry_date) return a.entry_date > b.entry_date
  return a.voucher_series === b.voucher_series && (a.voucher_number ?? 0) > (b.voucher_number ?? 0)
}

/** The lines as verifikat, without a verifikat and its storno in the same year. */
function standingVerifikat(lines: readonly FondLine[]): FondVerifikat[] {
  const byEntry = new Map<string, FondVerifikat>()
  for (const line of lines) {
    const entry = line.journal_entries
    const verifikat = byEntry.get(entry.id) ?? { entry, net: new Map<string, number>() }
    const debit = (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)
    verifikat.net.set(line.account_number, roundOre((verifikat.net.get(line.account_number) ?? 0) + debit))
    byEntry.set(entry.id, verifikat)
  }
  for (const { entry } of [...byEntry.values()]) {
    if (entry.reverses_id && byEntry.has(entry.reverses_id)) {
      byEntry.delete(entry.id)
      byEntry.delete(entry.reverses_id)
    }
  }
  return [...byEntry.values()]
}
