/**
 * The periodisering an agent door puts on an inbox invoice's lines, by the
 * one rule (lib/bookkeeping/accruals/stated-period.ts): on a line its caller
 * said nothing about, the service period the item's reading states, when the
 * invoice is at or above the accrual limit of the räkenskapsår the invoice
 * date falls in (accrualLimitForDate; measured on the invoice, all its lines
 * together); on a line the caller gave a period of its own, that
 * period, held to the rules every door holds a periodisering to. Used by
 * gnubok_create_supplier_invoice_from_inbox, which stages the lines (and with
 * it the inbox's own proposals), and by the v1
 * inbox-items.convert-to-supplier-invoice (convertInboxItemToSupplierInvoice's
 * statedPeriodDefault).
 *
 * A suggestion never makes a registration refuse that went through without
 * it, so a line it cannot be put on is left as it was, its cost in the
 * invoice month, and named in `skipped`: 'months_closed' for an upplupen
 * kostnad (29xx, a period wholly before the invoice month, each month booked
 * on its last day) whose month-ends are in a closed or locked period, behind
 * the lock date or in no räkenskapsår (assertAccruedCostLinesBookable), and
 * 'period_refused' for a period the supplier invoice schema refuses (longer
 * than it allows). A caller's own period that the rules refuse is `refused`,
 * with the reason: the door refuses the call.
 *
 * Reads only when there is a period to put on a line.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { accrualLimitForDate } from '@/lib/bokslut/accruals/materiality'
import { assertAccruedCostLinesBookable } from '@/lib/bookkeeping/accruals/accrued-cost-guard'
import { isAccruedCostAccount, suggestExpenseBalanceAccount } from '@/lib/bookkeeping/accruals/account-suggestions'
import {
  accrualMonthSplit,
  resolveAccrualAmountSek,
  statedPeriodAccrual,
  statedServicePeriod,
  type StatedPeriodAccrual,
  type StatedServicePeriod,
} from '@/lib/bookkeeping/accruals/stated-period'
import {
  AccruedCostPeriodInvalidError,
  AccruedCostPeriodLockedError,
  DeferralPeriodPastError,
} from '@/lib/bookkeeping/errors'
import { getErrorEntry } from '@/lib/errors/structured-errors'

/**
 * A line a periodisering may go on: its cost in the invoice's currency as it
 * books (the seller's VAT folded in where it is a cost) and its cost account.
 */
export interface StatedPeriodCandidate {
  amount: number
  account: string
  /** The caller's own period for the line, used instead of the stated one and without the limit. */
  period?: { start: string; end: string }
}

export interface StatedPeriodDefaultsInput {
  /** The item's reading (invoice.servicePeriodStart/End). */
  reading: { invoice?: { servicePeriodStart?: unknown; servicePeriodEnd?: unknown } | null } | null | undefined
  invoiceDate: string
  currency: string | null | undefined
  /** SEK per unit of `currency`, when known. */
  exchangeRate: number | null | undefined
  /**
   * The invoice's amount in `currency`: every line of it as it books, the
   * lines that take no periodisering included (invoiceAmountOfRows). The
   * limit is measured on it.
   */
  invoiceAmount: number
  reverseCharge: boolean
  accountingMethod: 'accrual' | 'cash'
  /** company_settings.entity_type, when the caller read it already. */
  entityTypeHint?: unknown
  /** One entry per invoice line: null for a line that takes none (the caller said none, SLP, öresavrundning). */
  lines: ReadonlyArray<StatedPeriodCandidate | null>
}

export type StatedPeriodSkipReason = 'months_closed' | 'period_refused'

export interface StatedPeriodDefaults {
  /** The stated period of two or more months, or null. */
  period: StatedServicePeriod | null
  /** Per input line: the periodisering it gets, or null. */
  accruals: Array<StatedPeriodAccrual | null>
  /** Lines the stated period could not be put on: left in the invoice month. */
  skipped: Array<{ index: number; reason: StatedPeriodSkipReason }>
  /** Lines whose own period the rules refuse, with the reason in English. */
  refused: Array<{ index: number; message: string }>
}

/**
 * Why the supplier invoice schema refuses `accrual` on a line of an invoice
 * dated `invoiceDate`, or null: its item and invoice rules (both dates, at
 * most its months, a positive line, not the invoice month only, 29xx only
 * before the invoice month), run on a one-line invoice.
 */
function schemaRefusal(invoiceDate: string, line: StatedPeriodCandidate, accrual: StatedPeriodAccrual): string | null {
  const parsed = CreateSupplierInvoiceSchema.safeParse({
    supplier_id: '00000000-0000-4000-8000-000000000000',
    supplier_invoice_number: '-',
    invoice_date: invoiceDate,
    items: [{ description: '-', amount: line.amount, account_number: line.account, ...accrual }],
  })
  return parsed.success ? null : parsed.error.issues.map((issue) => issue.message).join('; ')
}

/**
 * Why no schedule can be made of the line's kronor over the period (fewer
 * öre than months: computeInstallments refuses it), or null, also while the
 * kronor are not known.
 */
function unspreadable(
  line: StatedPeriodCandidate,
  accrual: StatedPeriodAccrual,
  money: Pick<StatedPeriodDefaultsInput, 'currency' | 'exchangeRate'>,
): string | null {
  const amount = { amount: line.amount, currency: money.currency, exchangeRate: money.exchangeRate }
  const sek = resolveAccrualAmountSek(amount)
  if (sek === null || accrualMonthSplit(accrual, amount) !== null) return null
  return `${sek} kr cannot be spread over ${accrual.accrual_period_start} to ${accrual.accrual_period_end}: each month needs at least one öre.`
}

export async function statedPeriodDefaults(
  supabase: SupabaseClient,
  companyId: string,
  input: StatedPeriodDefaultsInput,
): Promise<StatedPeriodDefaults> {
  const period = statedServicePeriod(input.reading?.invoice?.servicePeriodStart, input.reading?.invoice?.servicePeriodEnd)
  const accruals: Array<StatedPeriodAccrual | null> = input.lines.map(() => null)
  const skipped: StatedPeriodDefaults['skipped'] = []
  const refused: StatedPeriodDefaults['refused'] = []

  // A caller's own period: as given, where every door would take it.
  for (const [index, line] of input.lines.entries()) {
    if (!line?.period) continue
    if (input.reverseCharge) {
      refused.push({ index, message: getErrorEntry('SI_CREATE_ACCRUAL_REVERSE_CHARGE')?.message_en ?? 'No periodisering under reverse charge.' })
      continue
    }
    if (input.accountingMethod !== 'accrual') {
      refused.push({ index, message: 'Periodisering needs faktureringsmetoden: under kontantmetoden the purchase is booked when it is paid.' })
      continue
    }
    const accrual = {
      accrual_period_start: line.period.start,
      accrual_period_end: line.period.end,
      accrual_balance_account: suggestExpenseBalanceAccount(line.account, line.period.end, input.invoiceDate),
    }
    const why = schemaRefusal(input.invoiceDate, line, accrual) ?? unspreadable(line, accrual, input)
    if (why) refused.push({ index, message: why })
    else accruals[index] = accrual
  }

  // The stated period, on the lines the caller said nothing about.
  const open = input.lines.flatMap((line, index) => (line && !line.period ? [{ line, index }] : []))
  if (period && !input.reverseCharge && input.accountingMethod === 'accrual' && open.length > 0) {
    const terms = {
      reverseCharge: false,
      accountingMethod: input.accountingMethod,
      thresholdSek: await accrualLimitForDate(supabase, companyId, input.invoiceDate, input.entityTypeHint),
      invoiceAmount: input.invoiceAmount,
      invoiceDate: input.invoiceDate,
      currency: input.currency,
      exchangeRate: input.exchangeRate,
    }
    for (const { line, index } of open) {
      const accrual = statedPeriodAccrual(period, terms, line)
      if (!accrual) continue
      if (schemaRefusal(input.invoiceDate, line, accrual)) skipped.push({ index, reason: 'period_refused' })
      else accruals[index] = accrual
    }
  }

  // An upplupen kostnad books each month on its last day: months that
  // cannot take an entry leave a suggestion off, and refuse a caller's own.
  for (const [index, accrual] of accruals.entries()) {
    const line = input.lines[index]
    if (!accrual || !line || !isAccruedCostAccount(accrual.accrual_balance_account)) continue
    try {
      await assertAccruedCostLinesBookable(supabase, companyId, input.invoiceDate, [{ ...accrual, account_number: line.account }])
    } catch (err) {
      if (
        !(err instanceof AccruedCostPeriodLockedError) &&
        !(err instanceof AccruedCostPeriodInvalidError) &&
        !(err instanceof DeferralPeriodPastError)
      ) {
        throw err
      }
      accruals[index] = null
      if (line.period) refused.push({ index, message: err.message })
      else skipped.push({ index, reason: 'months_closed' })
    }
  }
  return { period, accruals, skipped, refused }
}

/** One line's periodisering as a result or a preview names it, with its months in kronor. */
export interface AccrualSummary {
  /** 1-based, as the lines are numbered in the preview. */
  line_number: number
  account_number: string
  balance_account: string
  period_start: string
  period_end: string
  /** Each month the schedule books, in kronor (computeInstallments); null while the kronor are not known. */
  months: Array<{ month: string; amount_sek: number }> | null
}

/** The summary of the periodisering on line `index` (0-based), whoever chose it. */
export function accrualSummary(
  index: number,
  line: { account_number: string; line_total: number },
  accrual: StatedPeriodAccrual,
  money: { currency: string | null | undefined; exchangeRate: number | null | undefined },
): AccrualSummary {
  const split = accrualMonthSplit(accrual, { amount: line.line_total, currency: money.currency, exchangeRate: money.exchangeRate })
  return {
    line_number: index + 1,
    account_number: line.account_number,
    balance_account: accrual.accrual_balance_account,
    period_start: accrual.accrual_period_start,
    period_end: accrual.accrual_period_end,
    months: split ? split.map((month) => ({ month: month.period_month.slice(0, 7), amount_sek: month.amount })) : null,
  }
}

/** What an agent's read of an inbox item says the stated period will do (accrual_suggestion). */
export interface AccrualSuggestion {
  period_start: string
  period_end: string
  months: number
  /** The accrual limit of the invoice date's räkenskapsår in kronor; null under K3. */
  limit_sek: number | null
  note: string
}

/**
 * The periodisering an item's reading suggests, for an agent reading the item
 * before it converts it: the stated period of two or more months and the
 * limit the invoice is measured against, or null (no such period, or
 * kontantmetoden). Whether the invoice reaches the limit and which lines
 * take the period is decided at the conversion, by statedPeriodDefaults.
 * Never throws: null when the company cannot be read.
 */
export async function accrualSuggestionForReading(
  supabase: SupabaseClient,
  companyId: string,
  reading: StatedPeriodDefaultsInput['reading'] & { invoice?: { invoiceDate?: unknown } | null },
): Promise<AccrualSuggestion | null> {
  const period = statedServicePeriod(reading?.invoice?.servicePeriodStart, reading?.invoice?.servicePeriodEnd)
  if (!period) return null
  const { data, error } = await supabase
    .from('company_settings')
    .select('accounting_method, entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  const settings = data as { accounting_method?: string | null; entity_type?: string | null } | null
  if (error || settings?.accounting_method !== 'accrual') return null
  const invoiceDate = typeof reading?.invoice?.invoiceDate === 'string' ? reading.invoice.invoiceDate : null
  const limit = await accrualLimitForDate(supabase, companyId, invoiceDate, settings.entity_type)
  return {
    period_start: period.start,
    period_end: period.end,
    months: period.months,
    limit_sek: limit,
    note:
      `The invoice states the service period ${period.start} to ${period.end}. Converting it spreads each line above zero ` +
      `over these months (periodisering)${limit === null ? '' : ` when the invoice, its lines together, is ${limit} kr or more`}, unless the ` +
      'supplier invoice is under reverse charge or the line sends its own periodisering; accrual_period_start: null books a line in full.',
  }
}

