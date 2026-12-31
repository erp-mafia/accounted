/**
 * The Ägarskuld page's data: the owner accounts and their balances, the
 * rates, the interest accrued since the last kontoförd ränta (the period a
 * credit through `through` would book; the salary run books it), and the
 * kontoförd ränta per month as the arbetsgivardeklaration reports it
 * (FK492/FK496). Read-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { accountBalancesThrough } from '@/lib/bookkeeping/account-balances'
import { computeCorrectSchedule, type CorrectScheduleResult, type SchedulePeriod } from './credited-interest'
import { buildOwnerDebtLedger, loadOwnerDebtEntries, ownerLoanRatePct, type OwnerDebtLedger } from './ledger'
import { defaultOwnerDebtSettings, readOwnerDebtSettings, type OwnerDebtSettings } from './settings'

export interface OwnerDebtAccountRow {
  account: string
  name: string | null
  /** Credit balance (what the company owes on it); null when the read failed. */
  balance: number | null
}

export interface OwnerDebtMonth {
  /** YYYY-MM, the AGI redovisningsperiod (the month the interest was credited). */
  period: string
  gross: number
  tax: number
  /** The verifikat behind the month: the ordinary credit and any rättelse of earlier ones. */
  vouchers: { voucher: string; entryId: string; correction: boolean }[]
}

export interface OwnerDebtView {
  settings: OwnerDebtSettings
  settingsSaved: boolean
  through: string
  accounts: OwnerDebtAccountRow[]
  totalDebt: number | null
  rates: { year: number; ratePct: number | null }[]
  lastBooked: string | null
  /** The period a credit through `through` books; null when `through` is not after the last booked one or it rounds to 0. */
  newPeriod: SchedulePeriod | null
  months: OwnerDebtMonth[]
  missingRateYears: number[]
  voidedCount: number
}

export interface OwnerDebtComputation {
  settings: OwnerDebtSettings
  settingsSaved: boolean
  ledger: OwnerDebtLedger
  schedule: CorrectScheduleResult
  lastBooked: string | null
}

/** Settings, ledger and the schedule with a credit planned on `through` when it is after the last booked one. */
export async function computeOwnerDebt(supabase: SupabaseClient, companyId: string, through: string, today: string): Promise<OwnerDebtComputation> {
  const stored = await readOwnerDebtSettings(supabase, companyId)
  const settings = stored ?? defaultOwnerDebtSettings(today)
  const entries = await loadOwnerDebtEntries(supabase, companyId, settings.accounts, through)
  const ledger = buildOwnerDebtLedger(entries, {
    accounts: settings.accounts,
    from: settings.from,
    through,
    adjustments: settings.adjustments.map((a) => ({ entryId: a.entry_id, account: a.account, exclude: a.exclude, effectiveDate: a.effective_date })),
  })
  const lastBooked = ledger.booked.reduce<string | null>((d, b) => (d === null || b.date > d ? b.date : d), null)
  const plannedDates = lastBooked === null || through > lastBooked ? [through] : []
  const schedule = computeCorrectSchedule({
    openingDebt: ledger.openingDebt,
    from: settings.from,
    movements: ledger.movements,
    booked: ledger.booked,
    corrections: ledger.corrections,
    plannedDates,
    annualRatePct: (year) => ownerLoanRatePct(year, settings.margin_pct),
  })
  return { settings, settingsSaved: stored !== null, ledger, schedule, lastBooked }
}

export function monthsOf(ledger: OwnerDebtLedger): OwnerDebtMonth[] {
  const byMonth = new Map<string, OwnerDebtMonth>()
  const all = [...ledger.booked.map((c) => ({ ...c, correction: false })), ...ledger.corrections.map((c) => ({ ...c, correction: true }))]
  for (const c of all) {
    const period = c.date.slice(0, 7)
    const m = byMonth.get(period) ?? { period, gross: 0, tax: 0, vouchers: [] }
    m.gross = roundOre(m.gross + c.gross)
    m.tax = roundOre(m.tax + c.tax)
    m.vouchers.push({ voucher: c.ref.split(' ')[0]!, entryId: c.entryId!, correction: c.correction })
    byMonth.set(period, m)
  }
  return [...byMonth.values()].sort((a, b) => (a.period < b.period ? 1 : -1))
}

export async function loadOwnerDebtView(supabase: SupabaseClient, companyId: string, through: string, today: string): Promise<OwnerDebtView> {
  const { settings, settingsSaved, ledger, schedule, lastBooked } = await computeOwnerDebt(supabase, companyId, through, today)
  const [balances, names] = await Promise.all([
    accountBalancesThrough(supabase, companyId, settings.accounts, through),
    supabase.from('chart_of_accounts').select('account_number, account_name').eq('company_id', companyId).in('account_number', settings.accounts),
  ])
  const nameOf = new Map(((names.data ?? []) as Array<{ account_number: string; account_name: string | null }>).map((r) => [r.account_number, r.account_name]))
  const accounts: OwnerDebtAccountRow[] = settings.accounts.map((account) => {
    const b = balances.get(account)
    return { account, name: nameOf.get(account) ?? null, balance: b === null || b === undefined ? null : roundOre(-b) }
  })
  const totalDebt = accounts.some((a) => a.balance === null) ? null : roundOre(accounts.reduce((n, a) => n + (a.balance ?? 0), 0))
  const last = schedule.periods[schedule.periods.length - 1]
  const newPeriod = last && last.booked === null && last.correct.gross > 0 ? last : null
  const rates: OwnerDebtView['rates'] = []
  for (let y = Number(settings.from.slice(0, 4)); y <= Number(through.slice(0, 4)); y++) rates.push({ year: y, ratePct: ownerLoanRatePct(y, settings.margin_pct) })
  return {
    settings,
    settingsSaved,
    through,
    accounts,
    totalDebt,
    rates,
    lastBooked,
    newPeriod,
    months: monthsOf(ledger),
    missingRateYears: schedule.missingRateYears,
    voidedCount: ledger.voided.length,
  }
}
