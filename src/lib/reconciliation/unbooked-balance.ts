import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { addDaysIso, daysBetweenIso } from '@/lib/dates/iso'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { findOpeningBalanceFloor } from '@/lib/bookkeeping/ledger-balance'
import { isSkatteverketPayment } from '@/lib/bookkeeping/skatteverket-payment'
import { ownSkattekontoOcrFor } from '@/lib/bookkeeping/own-skattekonto-ocr'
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
/**
 * The most rows one read of the third balance takes. A company past it gets no third balance
 * (the read throws and Konton shows two), never one that silently left rows out, and a viewer
 * cannot make the route scan without end.
 */
export const UNBOOKED_READ_MAX_ROWS = 20_000

export interface OpenBankRowForBalance {
  id: string
  cash_account_id: string | null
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
  /** The primary cash account: its reconciliation holds the unassigned bank rows (cash_account_id null). */
  isPrimary?: boolean
}

/** Whether an open bank row pays Skatteverket: money that went to the skattekonto (SFL 62 kap.). */
export function isSkatteverketBankPayment(row: OpenBankRowForBalance, ownOcr: string | null = null): boolean {
  return isSkatteverketPayment(paymentRow(row), ownOcr)
}

function paymentRow(row: OpenBankRowForBalance) {
  return {
    amount: Number(row.amount),
    merchant_name: row.merchant_name,
    original_description: row.original_description,
    description: row.description ?? '',
    counterparty_account: row.counterparty_account,
  }
}

/**
 * The interval a booked skattekonto deposit must lie in to pair with one of these open payments:
 * from the earliest payment less the days a bank may date after the crediting, to the latest
 * payment plus the days Skatteverket may take (never past `today`). Null without such a payment.
 */
export function bookedDepositInterval(bankRows: OpenBankRowForBalance[], today: string, ownOcr: string | null = null): { from: string; to: string } | null {
  let first: string | null = null
  let last: string | null = null
  for (const row of bankRows) {
    if (!(Number(row.amount) < 0) || !isSkatteverketBankPayment(row, ownOcr)) continue
    if (first == null || row.date < first) first = row.date
    if (last == null || row.date > last) last = row.date
  }
  if (first == null || last == null) return null
  const to = addDaysIso(last, DEPOSIT_PAIR_DAYS_AFTER)
  return { from: addDaysIso(first, -DEPOSIT_PAIR_DAYS_BEFORE), to: to < today ? to : today }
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
  /**
   * Skattekonto deposits a verifikat already holds. Evidence only: one that pairs with an open bank
   * payment means the books already hold that money, so the payment adds nothing. They never add
   * to the movement themselves.
   */
  bookedSkattekontoRows: OpenSkattekontoRowForBalance[]
  ledgerOf: Map<string, string>
  currencies: Map<string, string>
  skattekontoAccount: string | null
  floors: Map<string, string | null>
  /** The primary cash account, which holds the unassigned rows as its reconciliation does; null: none. */
  primaryCashAccountId?: string | null
  /** The company's own skattekonto OCR (ownSkattekontoOcrFor): a payment can name only that. */
  ownOcr?: string | null
}): { byCashAccount: Map<string, number>; skattekonto: number } {
  const byCashAccount = new Map<string, number>()
  const skattekontoFloor = input.skattekontoAccount ? input.floors.get(input.skattekontoAccount) : null
  const primary = input.primaryCashAccountId && input.ledgerOf.has(input.primaryCashAccountId) ? input.primaryCashAccountId : null
  const payments: Array<{ date: string; amount: number }> = []
  for (const row of input.bankRows) {
    // An unassigned row counts on the primary account, whose reconciliation lists it; without
    // one, on no account (a bank row names no ledger account of its own).
    const cashAccountId = row.cash_account_id ?? primary
    const ledger = cashAccountId ? input.ledgerOf.get(cashAccountId) : undefined
    const currency = (cashAccountId ? input.currencies.get(cashAccountId) : null) ?? 'SEK'
    if (ledger && !beforeFloor(row.date, input.floors.get(ledger))) {
      const amount = ledgerAmount(row, currency)
      if (amount != null) {
        byCashAccount.set(cashAccountId!, roundOre((byCashAccount.get(cashAccountId!) ?? 0) + amount))
      }
    }

    // A payment from a bank account (assigned or not) moves the skattekonto too.
    if (!input.skattekontoAccount || beforeFloor(row.date, skattekontoFloor)) continue
    if (!isSkatteverketBankPayment(row, input.ownOcr ?? null)) continue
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
  // Booked deposits only take a payment's place: their amount is in booked_balance already.
  for (const row of input.bookedSkattekontoRows) {
    const amount = Number(row.belopp_skatteverket)
    if (Number.isFinite(amount) && amount > 0) deposits.push({ date: row.transaktionsdatum, amount, used: false, isBooked: true })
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
  let primaryCashAccountId: string | null = null
  for (const t of targets) {
    if (t.cashAccountId) {
      ledgerOf.set(t.cashAccountId, t.ledgerAccount)
      currencies.set(t.cashAccountId, t.currency)
      if (t.isPrimary) primaryCashAccountId = t.cashAccountId
    }
  }
  const skattekontoAccount = targets.find((t) => t.cashAccountId == null)?.ledgerAccount ?? null

  const bankRows = await fetchAllRows<OpenBankRowForBalance>(
    ({ from, to }) =>
      supabase
        .from('open_bank_rows')
        .select(
          'id, cash_account_id, date, amount, amount_sek, currency, merchant_name, original_description, description, counterparty_account',
        )
        .eq('company_id', companyId)
        .lte('date', today)
        .order('id', { ascending: true })
        .range(from, to),
    { dedupeBy: (r) => r.id, maxRows: UNBOOKED_READ_MAX_ROWS + 1 },
  )
  if (bankRows.length > UNBOOKED_READ_MAX_ROWS) throw new Error(`more than ${UNBOOKED_READ_MAX_ROWS} open bank rows`)
  const skattekontoRows: OpenSkattekontoRowForBalance[] = []
  const bookedSkattekontoRows: OpenSkattekontoRowForBalance[] = []
  const floors = new Map<string, string | null>()
  let ownOcr: string | null = null
  if (skattekontoAccount) {
    ownOcr = await ownSkattekontoOcrFor(supabase, companyId, bankRows.map(paymentRow))
    // The skattekonto's IB bounds its reads from below: an older row is history the IB holds.
    const skattekontoFloor = (await findOpeningBalanceFloor(supabase, companyId, skattekontoAccount, today))?.date ?? null
    floors.set(skattekontoAccount, skattekontoFloor)
    const read = await readUnbookedSkattekontoRows(supabase, companyId, today, {
      openingDate: skattekontoFloor,
      maxRows: UNBOOKED_READ_MAX_ROWS,
    })
    skattekontoRows.push(...read.open, ...drawnUpcomingCharges(read.upcoming, today))

    // The deposits a verifikat holds that an open payment to Skatteverket can pair with: each
    // one means the books already hold that payment's money (the open-row read leaves them out).
    const interval = bookedDepositInterval(bankRows, today, ownOcr)
    if (interval) {
      const booked = await fetchAllRows<OpenSkattekontoRowForBalance & { journal_entry_id: string | null }>(
        ({ from, to }) =>
          supabase
            .from('skattekonto_transactions')
            .select('id, transaktionsdatum, belopp_skatteverket, journal_entry_id')
            .eq('company_id', companyId)
            .eq('status', 'booked')
            .not('journal_entry_id', 'is', null)
            .eq('is_ignored', false)
            .gt('belopp_skatteverket', 0)
            .gte('transaktionsdatum', interval.from)
            .lte('transaktionsdatum', interval.to)
            .order('id', { ascending: true })
            .range(from, to),
        { dedupeBy: (r) => r.id, maxRows: UNBOOKED_READ_MAX_ROWS + 1 },
      )
      if (booked.length > UNBOOKED_READ_MAX_ROWS) throw new Error(`more than ${UNBOOKED_READ_MAX_ROWS} booked skattekonto deposits`)
      // A linked verifikat is no proof on its own: a booking whose commit failed keeps its draft
      // link. Only a posted entry has the deposit's money in booked_balance.
      const entryIds = [...new Set(booked.map((r) => r.journal_entry_id).filter((id): id is string => id != null))]
      const posted = await readInSlices<{ id: string }>(entryIds, (slice) =>
        supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('status', 'posted').in('id', slice),
      )
      if (posted.error) throw new Error(`posted journal entries: ${posted.error.message}`)
      const postedIds = new Set(posted.data.map((e) => e.id))
      bookedSkattekontoRows.push(
        ...booked
          .filter((r) => r.journal_entry_id != null && postedIds.has(r.journal_entry_id))
          .map(({ id, transaktionsdatum, belopp_skatteverket }) => ({ id, transaktionsdatum, belopp_skatteverket })),
      )
    }
  }

  // The IB floor only for the ledger accounts that have something open.
  const touched = new Set<string>()
  for (const row of bankRows) {
    const cashAccountId = row.cash_account_id ?? primaryCashAccountId
    const ledger = cashAccountId ? ledgerOf.get(cashAccountId) : undefined
    if (ledger) touched.add(ledger)
  }
  await Promise.all(
    [...touched].filter((account) => !floors.has(account)).map(async (account) => {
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
    primaryCashAccountId,
    ownOcr,
  })
}
