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
  journal_entries: { id: string; entry_date: string; voucher_number: number | null; reverses_id: string | null }
}

/** One verifikat's net per account, debit positive: its fond accounts and BAS 8810-8819. */
interface FondVerifikat {
  entry: FondLine['journal_entries']
  net: Map<string, number>
}

/** The result accounts of the fonder (BAS 8810-8819), as fondCostsOnResult reads them. */
const FOND_RESULT_ACCOUNTS = Array.from({ length: 10 }, (_, digit) => `881${digit}`)

/**
 * The year's moves between fond accounts of what was held at its start, in
 * the order they were booked: a verifikat that takes from one fond account
 * and puts on one that names another year than this one. A fond that was
 * moved and then återförd from its new account leaves nothing on that account
 * and has its income on 8819, so the balances alone read it as an återföring
 * from the old one.
 *
 * What a verifikat has on 881x is an återföring or an avsättning, not a move,
 * also when it books both. Neither is putting back what an earlier verifikat
 * återförde from that account: then the återföring was on the wrong fond, and
 * no fond changed account. Growth on this year's fond, or on one that names
 * no year, is an avsättning, as in movedBetweenFonder.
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
    entryColumns: 'id, entry_date, voucher_number, reverses_id',
    lineColumns: 'account_number, debit_amount, credit_amount',
    filterEntries: (query) =>
      query.eq('company_id', companyId).eq('fiscal_period_id', fiscalPeriodId).in('status', ['posted', 'reversed']),
    filterLines: (query) =>
      query.in('account_number', [...fonder.map((row) => row.account_number), ...FOND_RESULT_ACCOUNTS]),
  })

  /** Per account, what is left of the fond held at the year's start, and what was återfört from it. */
  const held = new Map(fondMovementsFromTrialBalance(rows).map((fund) => [fund.accountNumber, Math.max(0, fund.opening)]))
  const returned = new Map<string, number>()
  const add = (amounts: Map<string, number>, account: string, amount: number) =>
    amounts.set(account, roundOre((amounts.get(account) ?? 0) + amount))

  const moves: FondMove[] = []
  for (const { net } of inBookingOrder(lines)) {
    const onFonder = [...net].filter(([account]) => isFondAccount(account)).sort()
    const onResult = [...net].filter(([account]) => !isFondAccount(account)).map(([, balance]) => balance)
    const taken = onFonder.filter(([, balance]) => balance >= 0.005)
    const put = onFonder.filter(([account, balance]) => balance <= -0.005 && canReceive(account))
    const income = sumOre(onResult.map((balance) => Math.max(0, -balance)))
    const cost = sumOre(onResult.map((balance) => Math.max(0, balance)))
    let left = Math.min(
      sumOre([...taken.map(([, balance]) => balance), -income]),
      sumOre([...put.map(([, balance]) => -balance), -cost]),
    )

    for (const [to, balance] of put) {
      let room = -balance
      // The account that gave exactly this much first: the others were återförda.
      for (const source of [...taken].sort((a, b) => Number(b[1] === -balance) - Number(a[1] === -balance))) {
        const [from] = source
        const amount = roundOre(Math.min(room, left, source[1]))
        if (amount < 0.005) continue
        source[1] = roundOre(source[1] - amount)
        room = roundOre(room - amount)
        left = roundOre(left - amount)

        const putBack = Math.min(amount, returned.get(to) ?? 0)
        add(returned, to, -putBack)
        add(returned, from, putBack)
        add(held, to, putBack)
        add(held, from, -Math.min(putBack, held.get(from) ?? 0))

        const moved = roundOre(Math.min(amount - putBack, held.get(from) ?? 0))
        if (moved < 0.005) continue
        add(held, from, -moved)
        add(held, to, moved)
        moves.push({ from, to, amount: moved })
      }
    }
    // What was taken and not moved was återfört.
    for (const [account, amount] of taken) {
      const fromHeld = Math.min(amount, held.get(account) ?? 0)
      add(held, account, -fromHeld)
      add(returned, account, fromHeld)
    }
  }
  return moves
}

/** The lines as verifikat, oldest first, without a verifikat and its storno in the same year. */
function inBookingOrder(lines: readonly FondLine[]): FondVerifikat[] {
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
  return [...byEntry.values()].sort(
    (a, b) =>
      a.entry.entry_date.localeCompare(b.entry.entry_date) || (a.entry.voucher_number ?? 0) - (b.entry.voucher_number ?? 0),
  )
}
