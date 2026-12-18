import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { daysBetweenIso } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { findOpeningBalanceFloor } from '@/lib/bookkeeping/ledger-balance'
import { isSkatteverketPayment } from '@/lib/bookkeeping/skatteverket-payment'
import { readUnbookedSkattekontoRows } from './skattekonto-reconciliation'

/**
 * "Saldo inklusive ej bokförda transaktioner": an account's booked balance plus what has
 * already happened on it without a verifikat yet. Konton shows it beside the bank's balance
 * and the booked one, so a sync that brought rows nobody has booked yet still adds up: a
 * payment to Skatteverket that left the bank today lowers the bank account and raises the
 * skattekonto here before anyone books it, and before Skatteverket shows it.
 *
 * What counts as not yet booked is the app's one definition of open work:
 *   - a bank row in public.open_bank_rows (lib/transactions/unbooked.ts) moves its own
 *     account;
 *   - an open skattekonto row (lib/skatteverket/skattekonto-open-rows.ts) moves the
 *     skattekonto account;
 *   - an open bank row that pays Skatteverket (isSkatteverketPayment) moves the skattekonto
 *     account too, by the opposite amount: that is where the money went (SFL 62 kap.). Once
 *     Skatteverket has credited it, the deposit is an open skattekonto row of its own, so an
 *     open deposit of the same amount on or after the payment takes its place: the money is
 *     counted on the skattekonto once;
 *   - a charge still listed as upcoming whose due day has come (drawnUpcomingCharges): Skatteverket
 *     draws it on that day, so it has happened even when the skattekonto was last synced before.
 * A row dated before the account's latest ingående balans is history the IB already holds
 * (findOpeningBalanceFloor) and counts nothing, as for the skattekonto's open rows.
 */

/**
 * The upcoming skattekonto rows Skatteverket has drawn by `today`: due (forfallodatum, else the
 * transaction day) on or before it. Each is dated by its due day.
 */
export function drawnUpcomingCharges(
  rows: Array<OpenSkattekontoRowForBalance & { forfallodatum: string | null }>,
  today: string,
): OpenSkattekontoRowForBalance[] {
  return rows.flatMap((r) => {
    const due = r.forfallodatum ?? r.transaktionsdatum
    return due <= today ? [{ id: r.id, transaktionsdatum: due, belopp_skatteverket: r.belopp_skatteverket }] : []
  })
}

/** How long after the bank's payment day Skatteverket's crediting of it may be dated. */
const DEPOSIT_PAIR_DAYS_AFTER = 14
/** A bank can date its row after the day Skatteverket credits the money (weekends, booking day). */
const DEPOSIT_PAIR_DAYS_BEFORE = 5

export interface OpenBankRowForBalance {
  id: string
  cash_account_id: string | null
  ledger_account: string | null
  date: string
  amount: number | string
  amount_sek: number | string | null
  currency: string | null
  merchant_name: string | null
  original_description: string | null
  description: string | null
  counterparty_account: string | null
}

export interface OpenSkattekontoRowForBalance {
  id: string
  transaktionsdatum: string
  belopp_skatteverket: number | string
}

/** An account the third balance is wanted for: a cash account, or the skattekonto. */
export interface UnbookedBalanceTarget {
  /** The cash account's id; null for the skattekonto. */
  cashAccountId: string | null
  ledgerAccount: string
  currency: string
}

/** The row's amount in the target currency, or its SEK equivalent. */
function ledgerAmount(row: OpenBankRowForBalance, targetCurrency: string): number | null {
  const rowCurrency = row.currency ?? 'SEK'
  const n =
    rowCurrency === targetCurrency
      ? Number(row.amount)
      : isLedgerCurrency(targetCurrency)
        ? row.amount_sek == null
          ? NaN
          : Number(row.amount_sek)
        : NaN
  return Number.isFinite(n) ? n : null
}

/** Whether a row on `date` lies before the IB dated `floor` (no IB: nothing does). */
const beforeFloor = (date: string, floor: string | null | undefined) => !!floor && date < floor

/**
 * The movement not yet booked, per cash account id and for the skattekonto. Pure: the reads
 * are in readUnbookedMovements. `floors` holds each ledger account's IB date (null: none).
 */
export function unbookedMovements(input: {
  bankRows: OpenBankRowForBalance[]
  skattekontoRows: OpenSkattekontoRowForBalance[]
  /** Recent booked skattekonto rows to avoid double-counting unbooked bank payments. */
  bookedSkattekontoRows: OpenSkattekontoRowForBalance[]
  ledgerOf: Map<string, string>
  currencies: Map<string, string>
  skattekontoAccount: string | null
  floors: Map<string, string | null>
}): { byCashAccount: Map<string, number>; skattekonto: number } {
  const byCashAccount = new Map<string, number>()
  const skattekontoFloor = input.skattekontoAccount ? input.floors.get(input.skattekontoAccount) : null
  const payments: Array<{ date: string; amount: number }> = []
  for (const row of input.bankRows) {
    const cashAccountId = row.cash_account_id
    // When unassigned, the move counts on the ledger account it is on.
    const ledger = cashAccountId ? input.ledgerOf.get(cashAccountId) : row.ledger_account
    const currency = (cashAccountId ? input.currencies.get(cashAccountId) : null) ?? 'SEK'
    if (ledger && !beforeFloor(row.date, input.floors.get(ledger))) {
      const amount = ledgerAmount(row, currency)
      if (amount != null) {
        const key = cashAccountId ?? `ledger:${ledger}`
        byCashAccount.set(key, roundOre((byCashAccount.get(key) ?? 0) + amount))
      }
    }

    if (!input.skattekontoAccount || !cashAccountId || beforeFloor(row.date, skattekontoFloor)) continue
    const payment = {
      amount: Number(row.amount),
      merchant_name: row.merchant_name,
      original_description: row.original_description,
      description: row.description ?? '',
      counterparty_account: row.counterparty_account,
    }
    if (!isSkatteverketPayment(payment)) continue
    // Payments to Skatteverket are always compared in SEK on the skattekonto.
    const amount = ledgerAmount(row, 'SEK')
    if (amount != null) payments.push({ date: row.date, amount: -amount })
  }

  let skattekonto = 0
  const deposits: Array<{ date: string; amount: number; used: boolean; isBooked: boolean }> = []
  for (const row of input.skattekontoRows) {
    if (beforeFloor(row.transaktionsdatum, skattekontoFloor)) continue
    const amount = Number(row.belopp_skatteverket)
    if (!Number.isFinite(amount)) continue
    skattekonto = roundOre(skattekonto + amount)
    if (amount > 0) deposits.push({ date: row.transaktionsdatum, amount, used: false, isBooked: false })
  }
  for (const row of input.bookedSkattekontoRows) {
    const amount = Number(row.belopp_skatteverket)
    if (amount > 0) deposits.push({ date: row.transaktionsdatum, amount, used: false, isBooked: true })
  }

  // Match payments against deposits chronologically to avoid double-counting.
  const sortedDeposits = deposits.sort((a, b) => a.date.localeCompare(b.date))
  for (const p of payments.sort((a, b) => a.date.localeCompare(b.date))) {
    const credited = sortedDeposits.find((d) => {
      if (d.used || Math.abs(d.amount - p.amount) >= 0.005) return false
      const days = daysBetweenIso(p.date, d.date)
      return days >= -DEPOSIT_PAIR_DAYS_BEFORE && days <= DEPOSIT_PAIR_DAYS_AFTER
    })
    if (credited) {
      credited.used = true
    } else {
      skattekonto = roundOre(skattekonto + p.amount)
    }
  }
  return { byCashAccount, skattekonto }
}

/**
 * Read what unbookedMovements needs for these accounts through `today`. Throws on a failed
 * read: a third balance that left out rows it could not read would be wrong without a sign.
 */
export async function readUnbookedMovements(
  supabase: SupabaseClient,
  companyId: string,
  targets: UnbookedBalanceTarget[],
  today: string,
): Promise<{ byCashAccount: Map<string, number>; skattekonto: number }> {
  const ledgerOf = new Map<string, string>()
  const currencies = new Map<string, string>()
  for (const t of targets) {
    if (t.cashAccountId) {
      ledgerOf.set(t.cashAccountId, t.ledgerAccount)
      currencies.set(t.cashAccountId, t.currency)
    }
  }
  const skattekontoAccount = targets.find((t) => t.cashAccountId == null)?.ledgerAccount ?? null

  const bankRows = await fetchAllRows<OpenBankRowForBalance>(
    ({ from, to }) =>
      supabase
        .from('open_bank_rows')
        .select(
          'id, cash_account_id, ledger_account, date, amount, amount_sek, currency, merchant_name, original_description, description, counterparty_account',
        )
        .eq('company_id', companyId)
        .lte('date', today)
        .order('id', { ascending: true })
        .range(from, to),
    { dedupeBy: (r) => r.id },
  )
  const skattekontoRows: OpenSkattekontoRowForBalance[] = []
  const bookedSkattekontoRows: OpenSkattekontoRowForBalance[] = []
  if (skattekontoAccount) {
    const read = await readUnbookedSkattekontoRows(supabase, companyId, today)
    skattekontoRows.push(...read.open, ...drawnUpcomingCharges(read.upcoming, today))

    // Read recent booked deposits to avoid double-counting bank payments
    // already credited by Skatteverket. 30 days is enough to cover any
    // realistic matching window.
    const { data: booked } = await supabase
      .from('skattekonto_rows')
      .select('id, transaktionsdatum, belopp_skatteverket')
      .eq('company_id', companyId)
      .is('open_row_id', null)
      .gt('belopp_skatteverket', 0)
      .gte('transaktionsdatum', today.slice(0, 4) + '-01-01') // Start of year is safe
      .lte('transaktionsdatum', today)
      .order('transaktionsdatum', { ascending: false })
      .limit(100)
    if (booked) bookedSkattekontoRows.push(...(booked as OpenSkattekontoRowForBalance[]))
  }

  // The IB floor only for the ledger accounts that have something open.
  const touched = new Set<string>()
  for (const row of bankRows) {
    const ledger = row.cash_account_id ? ledgerOf.get(row.cash_account_id) : row.ledger_account
    if (ledger) touched.add(ledger)
  }
  if (skattekontoAccount && (skattekontoRows.length > 0 || bankRows.some((r) => Number(r.amount) < 0))) {
    touched.add(skattekontoAccount)
  }
  const floors = new Map<string, string | null>()
  await Promise.all(
    [...touched].map(async (account) => {
      floors.set(account, (await findOpeningBalanceFloor(supabase, companyId, account, today))?.date ?? null)
    }),
  )
  return unbookedMovements({
    bankRows,
    skattekontoRows,
    bookedSkattekontoRows,
    ledgerOf,
    currencies,
    skattekontoAccount,
    floors,
  })
}
