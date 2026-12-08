/**
 * Periodisering from the period an invoice says it covers ("Avtalsperiod
 * 2026-03-01 - 2026-06-30"): the one rule every door that registers a
 * supplier invoice from a reading suggests it by.
 *
 *   - The supplier invoice editor opens its rows with it
 *     (components/supplier-invoices/use-inbox-prefill.ts); a person sees the
 *     panel and removes it before booking.
 *   - The Inkorg's one click asks for the editor instead of booking such an
 *     invoice in one month (lib/operations/inkorg-one-click.ts).
 *   - The agent doors put it on the lines a caller says nothing about:
 *     gnubok_create_supplier_invoice_from_inbox stages it (and with it the
 *     inbox's own proposals, which stage through that tool), and the v1
 *     inbox-items.convert-to-supplier-invoice applies it
 *     (lib/operations/inbox-convert.ts). A caller's null says none.
 *
 * The rule. The reading states a service period of two or more calendar
 * months (one month is booked in full: nothing is spread). The invoice is
 * not under omvänd skattskyldighet: its cost line is the momsunderlag and
 * stays on the cost account. The company uses faktureringsmetoden:
 * kontantmetoden books the purchase when it is paid. The invoice is, in
 * kronor, at or above the accrual limit of the fiscal year the invoice date
 * falls in (K2 2.4: 5 000 kr, 7 000 kr for a year under BFNAR 2025:2; K1
 * 5 000 kr; K3 none, lib/bokslut/accruals/materiality.ts). Below it an
 * invoice need not be accrued, and nothing is suggested. A foreign invoice
 * whose kronor are not known yet is suggested: a person judges it. Then
 * every positive row of the invoice gets the period, its öresavrundning
 * aside (ORE_ROUNDING_ACCOUNT): the rounding of the invoice's total is no
 * cost of the period, though it counts in the invoice's amount. The balance
 * account is suggestExpenseBalanceAccount's: 17xx (a förutbetald kostnad),
 * or 2990 (2960 for 84xx) when the period lies wholly before the invoice
 * month (an upplupen kostnad).
 *
 * The limit is measured on the invoice, never on a row: "Det är beloppet på
 * varje enskild faktura, avtal eller liknande handling som ska understiga"
 * it (BFN's kommentar to K2 2.4). The invoice's amount is the sum of its
 * rows as they book (invoiceAmountOfRows), the figure a registration stores
 * as the invoice's net and year-end measures
 * (lib/bokslut/accruals/auto-detect.ts), by the one comparison both read
 * (belowAccrualLimit). So an invoice whose rows are each below the limit
 * while their sum reaches it is suggested on every positive row, and one
 * below the limit as a whole on none, whatever a single row comes to.
 *
 * The limit is the caller's to read: it depends on the framework and the
 * fiscal year, which the ledger does not read (the supplier invoice editor
 * from its own state, the server doors through accrualLimitForDate). It is a
 * simplification a company may use, never an obligation, so what follows
 * from it is a suggestion only.
 */
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { ORE_ROUNDING_ACCOUNT, roundOre, sumOre } from '@/lib/money'
import { suggestExpenseBalanceAccount } from './account-suggestions'
import { computeInstallments, countCalendarMonths, type InstallmentPlan } from './compute'

export interface AccrualAmountInput {
  /** A net amount (a line's or an invoice's), expressed in `currency`. */
  amount: number
  /** ISO currency code of `amount`. Missing/empty is treated as SEK. */
  currency?: string | null
  /** SEK per one unit of `currency`. Required to convert anything non-SEK. */
  exchangeRate?: number | null
}

/**
 * The amount in SEK, or null when it cannot be determined.
 *
 * Deliberately NOT `resolveSekAmount()` from `@/lib/bookkeeping/currency-utils`:
 * that helper falls back to returning the foreign amount untouched, which is
 * the silent wrong-unit branch this helper exists to avoid.
 */
export function resolveAccrualAmountSek({ amount, currency, exchangeRate }: AccrualAmountInput): number | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null
  if (isKronorCurrency((currency ?? '').trim())) return roundOre(amount)
  if (typeof exchangeRate !== 'number' || !Number.isFinite(exchangeRate) || exchangeRate <= 0) return null
  return sekOfForeign(amount, exchangeRate)
}

/**
 * Whether an amount in kronor falls below the accrual limit, so that the
 * invoice it is the amount of need not be accrued (K2 2.4, K1): the one
 * comparison, read when an invoice is registered (accrualWorthOpening), at
 * year-end (lib/bokslut/accruals/auto-detect.ts) and by the editors' hint
 * (components/bookkeeping/accrual-k2-hint.ts). Never without a limit (K3),
 * and never for kronor that are not known: an amount in another currency is
 * not held against a limit in kronor.
 */
export function belowAccrualLimit(amountSek: number | null, limitSek: number | null): boolean {
  return limitSek !== null && amountSek !== null && amountSek < limitSek
}

/**
 * The amount of an invoice the limit is measured on, in the invoice's
 * currency: the sum of all its rows as they book (each its net, or its gross
 * where the seller's VAT is a cost for want of avdragsrätt), the rows that
 * take no periodisering included. What a registration stores as the
 * invoice's net (supplier_invoices.subtotal), which year-end measures.
 */
export function invoiceAmountOfRows(rowAmounts: readonly number[]): number {
  return sumOre(rowAmounts)
}

/**
 * Whether an invoice's periodisering is worth opening on its own (the
 * reading's service period): its amount at or above the limit, or of a
 * kronor value not yet known (a foreign invoice before its rate), which a
 * person then judges. Every invoice is, without a limit (K3).
 */
export function accrualWorthOpening(input: AccrualAmountInput & { thresholdSek: number | null }): boolean {
  return !belowAccrualLimit(resolveAccrualAmountSek(input), input.thresholdSek)
}

/** A service period a document states, two or more calendar months long. */
export interface StatedServicePeriod {
  start: string
  end: string
  months: number
}

/**
 * The service period the reading states (invoice.servicePeriodStart/End),
 * when it spans two or more calendar months; null otherwise. The values come
 * from an extraction, so anything but two calendar dates in order is none
 * (a 2026-02-30 included: it would land on the line as a date no column takes).
 */
export function statedServicePeriod(start: unknown, end: unknown): StatedServicePeriod | null {
  if (typeof start !== 'string' || typeof end !== 'string') return null
  if (!isSaneDateString(start) || !isSaneDateString(end) || end < start) return null
  let months: number
  try {
    months = countCalendarMonths(start, end)
  } catch {
    // An extracted date the calendar cannot read is no stated period: none is suggested.
    return null
  }
  return months >= 2 ? { start, end, months } : null
}

/** What, besides the row, the rule reads: the invoice the row is on. */
export interface StatedPeriodTerms {
  /** Omvänd skattskyldighet: the cost line is the momsunderlag and is never accrued. */
  reverseCharge: boolean
  /**
   * company_settings.accounting_method: periodisering only under
   * faktureringsmetoden ('accrual'). Null where the caller gates it itself
   * (the supplier invoice editor's canUseAccrual, which also covers an
   * invoice paid privately).
   */
  accountingMethod: 'accrual' | 'cash' | null
  /** The accrual limit for the invoice's fiscal year, in kronor; null without one (K3). */
  thresholdSek: number | null
  /**
   * The invoice's amount, in `currency`: all its rows together
   * (invoiceAmountOfRows). The limit is measured on it, never on the row.
   */
  invoiceAmount: number
  invoiceDate: string | null | undefined
  /** The invoice's currency: the row's amount and the invoice's are in it. */
  currency: string | null | undefined
  /** SEK per unit of `currency`, when known. */
  exchangeRate?: number | null
}

/** The periodisering a row opens with, in the supplier invoice item's own fields. */
export interface StatedPeriodAccrual {
  accrual_period_start: string
  accrual_period_end: string
  accrual_balance_account: string
}

/**
 * The periodisering the stated period gives one row (its cost `amount` in the
 * invoice's currency as it books: the net, or the gross where the seller's
 * VAT is a cost for want of avdragsrätt; booked on `account`, '' while none
 * is chosen), or null where the rule gives none: an invoice below the limit
 * (terms.invoiceAmount), a row that is not positive, the invoice's
 * öresavrundning, or kronor too few to give every month an öre (the
 * schedule could not be made).
 */
export function statedPeriodAccrual(
  period: StatedServicePeriod | null,
  terms: StatedPeriodTerms,
  row: { amount: number; account: string },
): StatedPeriodAccrual | null {
  if (!period || terms.reverseCharge || terms.accountingMethod === 'cash') return null
  if (!(row.amount > 0)) return null
  // The rounding of the invoice's total is no cost of the period.
  if (row.account === ORE_ROUNDING_ACCOUNT) return null
  if (
    !accrualWorthOpening({
      amount: terms.invoiceAmount,
      currency: terms.currency,
      exchangeRate: terms.exchangeRate,
      thresholdSek: terms.thresholdSek,
    })
  ) {
    return null
  }
  const accrual = {
    accrual_period_start: period.start,
    accrual_period_end: period.end,
    accrual_balance_account: suggestExpenseBalanceAccount(row.account, period.end, terms.invoiceDate),
  }
  const money = { amount: row.amount, currency: terms.currency, exchangeRate: terms.exchangeRate }
  if (resolveAccrualAmountSek(money) !== null && accrualMonthSplit(accrual, money) === null) return null
  return accrual
}

/**
 * The months a line's periodisering books, each with its amount in kronor:
 * the plan the schedule is created with (computeInstallments over the line's
 * kronor, lib/bookkeeping/accruals/from-invoices.ts), for a preview. Null
 * when the kronor are not known (a foreign line without a rate) or too few to
 * give every month an öre.
 */
export function accrualMonthSplit(
  accrual: Pick<StatedPeriodAccrual, 'accrual_period_start' | 'accrual_period_end'>,
  line: AccrualAmountInput,
): InstallmentPlan[] | null {
  const amountSek = resolveAccrualAmountSek(line)
  if (amountSek === null || !(amountSek > 0)) return null
  try {
    return computeInstallments(amountSek, accrual.accrual_period_start, accrual.accrual_period_end)
  } catch {
    // Too few öre for every month: the preview shows no split, the schedule refuses it itself.
    return null
  }
}
