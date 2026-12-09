import type { SupabaseClient } from '@supabase/supabase-js'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { currencyKey } from '@/lib/cash-accounts/ledger-slots'
import { roundOre } from '@/lib/money'
import { getScopedReconciliationStatus } from '@/lib/reports/vat-close-check'
import type { CreateJournalEntryLineInput, Currency, RevaluationItem } from '@/types'

/**
 * Balansdag valuation of the bank accounts kept in a foreign currency
 * (valutakonton).
 *
 * A bank balance in EUR is a monetary item like a kundfordran in EUR: ÅRL
 * 4 kap. 13 § (K3: BFNAR 2012:1 kap. 30) values it at balansdagens kurs. The
 * ledger carries it in kronor at the rates of the movements that built it, so
 * on balansdagen the kronor are brought to the balance in the currency times
 * the closing rate. The difference is a financial item: 8331 Valutakursvinster
 * / 8336 Valutakursförluster på kortfristiga fordringar och placeringar, not
 * 3960/7960, which are for fordringar and skulder of rörelsekaraktär
 * (swedish-daily-bookkeeping, payment-providers.md §12).
 *
 * Only an account that is avstämd is valued. Its balance in the currency is
 * what the ledger holds (account_currency_balance), and a ledger that does not
 * agree with the bank holds the wrong balance: valuing it would book missing
 * bookkeeping (an unbooked payment, kronor booked on the account) as a
 * kursdifferens. Those accounts are returned as exclusions, for the year-end
 * readiness to name, never silently dropped.
 *
 * The 19xx line carries the account's currency with 0 in it: the valuation
 * moves kronor and no currency. Without the label the line could not be
 * expressed in the currency, and the account would answer
 * gl_lines_missing_currency_amount in every reconciliation window holding it
 * and lose its balance in the currency, the next year's IB included
 * (ledgerLineAmountIn, account_currency_balance).
 */

/** Valutakursvinster på kortfristiga fordringar och placeringar (BAS 8331). */
export const FX_FINANCIAL_GAIN_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'financial_fx_gain')
/** Valutakursförluster på kortfristiga fordringar och placeringar (BAS 8336). */
export const FX_FINANCIAL_LOSS_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'financial_fx_loss')

/** A foreign-currency cash account and what stands on its ledger account on balansdagen. */
export interface ForeignCashAccountBalance {
  cash_account_id: string
  name: string
  ledger_account: string
  currency: Currency
  /** The ledger's balance on the account in its own currency. */
  balance_in_currency: number
  /** The same balance in kronor: the carrying amount the valuation adjusts. */
  balance_sek: number
}

/**
 * Why a cash account holding a balance is not valued:
 * - not_reconciled: the ledger does not agree with the bank through balansdagen
 * - currency_balance_unknown: a line on the account states no amount in the
 *   currency (kronor booked on it), or its IB states none, so the ledger's
 *   balance in the currency cannot be read
 */
export type CashAccountExclusionReason = 'not_reconciled' | 'currency_balance_unknown'

export interface ExcludedCashAccount {
  cash_account_id: string
  name: string
  ledger_account: string
  currency: Currency
  reason: CashAccountExclusionReason
  /** The kronor on the account on balansdagen, for the message. */
  balance_sek: number
}

export interface ForeignCashAccountAssessment {
  revaluable: ForeignCashAccountBalance[]
  excluded: ExcludedCashAccount[]
}

interface CashAccountRow {
  id: string
  name: string | null
  ledger_account: string | null
  currency: string | null
}

/** Below half an öre a balance is zero. */
function isZero(amount: number): boolean {
  return Math.abs(amount) < 0.005
}

/**
 * What stands on an account at the end of `through`, in `currency`: the
 * ledger's own read (account_currency_balance, 20261129104317), the figure the
 * bank reconciliation and the next year's IB use. Null when a line it needs
 * states no amount in the currency.
 */
async function ledgerBalanceIn(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  currency: string,
  through: string,
): Promise<number | null> {
  const { data, error } = await supabase.rpc('account_currency_balance', {
    p_company_id: companyId,
    p_account_number: accountNumber,
    p_currency: currency,
    p_through: through,
  })
  if (error) throw new BookkeepingDatabaseError('fetch_currency_cash_accounts', error.message, error.code)
  if (data === null || data === undefined) return null
  const amount = Number(data)
  return Number.isFinite(amount) ? roundOre(amount) : null
}

/**
 * Whether the account is avstämt through balansdagen: the status the bank
 * reconciliation shows for it (is_reconciled), from its latest IB on, and the
 * books before the bank's history ending where the bank starts when that is
 * known. One cash account per ledger account (cash-account-one-currency), so
 * the scope is the account's own (getScopedReconciliationStatus, the lookup the
 * reconciliation tools use).
 */
async function isReconciledThrough(
  supabase: SupabaseClient,
  companyId: string,
  ledgerAccount: string,
  closingDate: string,
): Promise<boolean> {
  const { status } = await getScopedReconciliationStatus(supabase, companyId, undefined, closingDate, ledgerAccount)
  if (!status.is_reconciled) return false
  return status.opening_difference === null || Math.abs(status.opening_difference) < 0.01
}

/**
 * The company's foreign-currency cash accounts on balansdagen, split into the
 * ones the valuation can value and the ones it must leave out. An account with
 * nothing on it in kronor is in neither list: there is nothing to value, and a
 * long-closed account would otherwise be named every year.
 */
export async function assessForeignCashAccounts(
  supabase: SupabaseClient,
  companyId: string,
  closingDate: string,
): Promise<ForeignCashAccountAssessment> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('id, name, ledger_account, currency')
    .eq('company_id', companyId)
    .neq('currency', 'SEK')
    .order('ledger_account', { ascending: true })
  if (error) throw new BookkeepingDatabaseError('fetch_currency_cash_accounts', error.message, error.code)

  const rows = ((data ?? []) as CashAccountRow[]).filter(
    (row): row is CashAccountRow & { ledger_account: string } =>
      Boolean(row.ledger_account) && !isKronorCurrency(row.currency?.trim()),
  )

  type Assessed =
    | { kind: 'revaluable'; account: ForeignCashAccountBalance }
    | { kind: 'excluded'; account: ExcludedCashAccount }
    | null

  const assessed = await Promise.all(
    rows.map(async (row): Promise<Assessed> => {
      const currency = currencyKey(row.currency) as Currency
      const base = {
        cash_account_id: row.id,
        name: row.name ?? '',
        ledger_account: row.ledger_account,
        currency,
      }
      const [inCurrency, inSek] = await Promise.all([
        ledgerBalanceIn(supabase, companyId, row.ledger_account, currency, closingDate),
        ledgerBalanceIn(supabase, companyId, row.ledger_account, 'SEK', closingDate),
      ])
      const sek = inSek ?? 0
      if (isZero(sek) && (inCurrency === null || isZero(inCurrency))) return null
      if (inCurrency === null) {
        return { kind: 'excluded', account: { ...base, reason: 'currency_balance_unknown', balance_sek: sek } }
      }
      if (!(await isReconciledThrough(supabase, companyId, row.ledger_account, closingDate))) {
        return { kind: 'excluded', account: { ...base, reason: 'not_reconciled', balance_sek: sek } }
      }
      return { kind: 'revaluable', account: { ...base, balance_in_currency: inCurrency, balance_sek: sek } }
    }),
  )

  const result: ForeignCashAccountAssessment = { revaluable: [], excluded: [] }
  for (const entry of assessed) {
    if (entry?.kind === 'revaluable') result.revaluable.push(entry.account)
    else if (entry?.kind === 'excluded') result.excluded.push(entry.account)
  }
  return result
}

export interface CashAccountRevaluation {
  items: RevaluationItem[]
  lines: CreateJournalEntryLineInput[]
  /** Credited to 8331. */
  gain: number
  /** Debited to 8336. */
  loss: number
}

/**
 * The valuation of the accounts at the closing rates. Pure. An account whose
 * currency has no rate in `rates` is left out: the caller refuses to post
 * while any rate is missing. One 19xx line per account, stamped with its
 * currency and 0 in it (see the module note), against one 8331 and one 8336
 * line for the lot.
 */
export function revalueCashAccounts(
  accounts: ForeignCashAccountBalance[],
  rates: ReadonlyMap<Currency, number>,
): CashAccountRevaluation {
  const items: RevaluationItem[] = []
  const accountLines: CreateJournalEntryLineInput[] = []
  let gain = 0
  let loss = 0

  for (const account of accounts) {
    const closingRate = rates.get(account.currency)
    if (!closingRate) continue
    const closingSek = sekOfForeign(account.balance_in_currency, closingRate)
    const difference = roundOre(closingSek - account.balance_sek)
    if (Math.abs(difference) < 0.01) continue

    items.push({
      type: 'cash_account',
      source_id: account.cash_account_id,
      reference: `${account.ledger_account} ${account.name}`.trim(),
      currency: account.currency,
      amount_in_currency: account.balance_in_currency,
      // The rate the kronor stand at: what the account was bought in at, on
      // average. No balance in the currency has no such rate.
      original_rate: isZero(account.balance_in_currency)
        ? 0
        : Math.round((account.balance_sek / account.balance_in_currency) * 1e6) / 1e6,
      closing_rate: closingRate,
      original_sek: account.balance_sek,
      closing_sek: closingSek,
      difference_sek: difference,
    })

    const isGain = difference > 0
    if (isGain) gain = roundOre(gain + difference)
    else loss = roundOre(loss - difference)
    accountLines.push({
      account_number: account.ledger_account,
      debit_amount: isGain ? difference : 0,
      credit_amount: isGain ? 0 : roundOre(-difference),
      line_description: `Omvärdering valutakonto ${account.currency}: orealiserad ${isGain ? 'kursvinst' : 'kursförlust'}`,
      currency: account.currency,
      amount_in_currency: 0,
    })
  }

  const lines = [...accountLines]
  if (gain > 0) {
    lines.push({
      account_number: FX_FINANCIAL_GAIN_ACCOUNT,
      debit_amount: 0,
      credit_amount: gain,
      line_description: 'Orealiserade valutakursvinster, valutakonton',
    })
  }
  if (loss > 0) {
    lines.push({
      account_number: FX_FINANCIAL_LOSS_ACCOUNT,
      debit_amount: loss,
      credit_amount: 0,
      line_description: 'Orealiserade valutakursförluster, valutakonton',
    })
  }

  return { items, lines, gain, loss }
}

/**
 * The year-end readiness warning for a valutakonto the valuation leaves out,
 * naming the account and the remedy. A warning, never a blocker: the bokslut
 * rules make no unvalued item a bar to closing.
 */
export function cashAccountExclusionWarning(account: ExcludedCashAccount, closingDate: string): string {
  const label = `${account.ledger_account} ${account.name}`.trim()
  if (account.reason === 'currency_balance_unknown') {
    return `Valutakontot ${label} (${account.currency}) har verifikatrader utan belopp i ${account.currency} per balansdagen ${closingDate}: saldot i valutan går inte att läsa, så kontot värderas inte om till balansdagens kurs (ÅRL 4 kap. 13 §). Bankavstämningen för kontot visar raderna.`
  }
  return `Valutakontot ${label} (${account.currency}) är inte avstämt mot banken per balansdagen ${closingDate}, så det värderas inte om till balansdagens kurs (ÅRL 4 kap. 13 §): en differens där är bokföring som saknas, inte en kursdifferens. Stäm av kontot innan bokslutet.`
}
