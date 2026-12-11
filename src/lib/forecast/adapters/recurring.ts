/**
 * Recurring invoices not created yet: every run of an active schedule inside
 * the horizon becomes an invoice with the schedule's payment terms, so its
 * money is expected on run date + terms. A run that already happened
 * created an invoice, which counts as a receivable (./invoices.ts), and moved
 * next_run_date past it, so no run counts twice. A run after the schedule's
 * end_date creates nothing (runDateAfterEnd), so the projection stops there.
 *
 * The amount follows the cron's own rule (recurring-schedule-service.ts): the
 * line nets, VAT at the line's rate when the customer's VAT treatment admits
 * it and the customer's default otherwise, none when the company is not
 * VAT-registered. Text rows carry no amount, and one-off lines go on the next
 * run alone. SEK schedules only (v1).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { isTextLine, splitScheduleLines, type ScheduleLineMarks } from '@/lib/invoices/recurring-schedule-items'
import { projectRunDates, runDateAfterEnd } from '@/lib/invoices/recurring-run-date'
import { getArticleVatRateAdoptionSet, getVatRules } from '@/lib/invoices/vat-rules'
import { roundOre } from '@/lib/money'
import type { CustomerType } from '@/types'
import type { CashFlow, ForecastCaveat, ForecastWindow } from '../types'
import { isPastDue, invoiceDueDate } from '@/lib/dates/iso'

export interface RecurringScheduleRow {
  id: string
  name: string
  day_of_month: number
  interval_months: number
  payment_terms_days: number
  currency: string
  next_run_date: string
  end_date?: string | null
  customer: {
    name: string | null
    customer_type: CustomerType
    vat_number_validated: boolean | null
    country: string | null
    services_supplied_abroad?: boolean | null
  } | null
  items: Array<ScheduleLineMarks & { line_type?: string | null; quantity: number | string; unit_price: number | string; vat_rate: number | string | null }>
}

/** The invoice total one run of the schedule creates: the next run bills its one-off lines too. */
export function recurringRunTotal(schedule: RecurringScheduleRow, vatRegistered: boolean, nextRun = false): number {
  const customer = schedule.customer
  if (!customer) return 0
  const rules = getVatRules(customer.customer_type, customer.vat_number_validated === true, customer.country, customer.services_supplied_abroad)
  const adoptable = getArticleVatRateAdoptionSet(
    customer.customer_type,
    customer.vat_number_validated === true,
    customer.country,
    customer.services_supplied_abroad,
  )
  let total = 0
  const { template, oneOff } = splitScheduleLines(schedule.items)
  for (const item of nextRun ? [...template, ...oneOff] : template) {
    if (isTextLine(item)) continue
    const net = computeLineNet(Number(item.quantity), Number(item.unit_price))
    const stored = item.vat_rate == null ? null : Number(item.vat_rate)
    const rate = !vatRegistered ? 0 : stored !== null && adoptable.has(stored) ? stored : rules.rate
    total = roundOre(total + net + computeLineVat(net, rate))
  }
  return total
}

export function recurringFlows(
  schedules: readonly RecurringScheduleRow[],
  vatRegistered: boolean,
  window: ForecastWindow,
): { flows: CashFlow[]; caveats: ForecastCaveat[] } {
  const flows: CashFlow[] = []
  let foreign = 0
  for (const s of schedules) {
    if (!isLedgerCurrency(s.currency)) {
      foreign += 1
      continue
    }
    const total = recurringRunTotal(s, vatRegistered)
    const nextTotal = recurringRunTotal(s, vatRegistered, true)
    // A run whose day passed is sent by the next cron tick: it is due from today.
    const runs = projectRunDates(s.next_run_date, s.day_of_month, Math.max(1, s.interval_months), 24)
    for (const [index, run] of runs.entries()) {
      if (runDateAfterEnd(run, s.end_date)) break
      const amount = index === 0 ? nextTotal : total
      if (amount <= 0) continue
      const sent = run < window.today ? window.today : run
      const due = invoiceDueDate(sent, s.payment_terms_days)
      if (due > window.end) break
      if (isPastDue(due, window.today)) continue
      flows.push({
        date: due,
        direction: 'in',
        amount,
        kind: 'derived',
        source: 'recurring_invoice',
        estimate: false,
        counterparty: s.customer?.name ?? null,
        reference: s.name,
        ref: { type: 'recurring_invoice_schedule', id: s.id },
        confidence: null,
      })
    }
  }
  const caveats: ForecastCaveat[] = []
  if (foreign > 0) {
    caveats.push({
      code: 'FOREIGN_CURRENCY_SCHEDULES_LEFT_OUT',
      message_sv: `${foreign} återkommande faktura i annan valuta än SEK ingår inte i prognosen.`,
      message_en: `${foreign} recurring invoice schedule(s) in a currency other than SEK are not in the forecast.`,
    })
  }
  return { flows, caveats }
}

export async function loadRecurringSchedules(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ schedules: RecurringScheduleRow[]; vatRegistered: boolean }> {
  const [schedulesRes, settingsRes] = await Promise.all([
    supabase
      .from('recurring_invoice_schedules')
      .select(
        'id, name, day_of_month, interval_months, payment_terms_days, currency, next_run_date, end_date, customer:customers(name, customer_type, vat_number_validated, country, services_supplied_abroad), items:recurring_invoice_schedule_items(*)',
      )
      .eq('company_id', companyId)
      .eq('status', 'active'),
    supabase.from('company_settings').select('vat_registered').eq('company_id', companyId).maybeSingle(),
  ])
  for (const res of [schedulesRes, settingsRes]) {
    if (res.error) throw Object.assign(new Error(`recurring schedules read failed: ${res.error.message}`), { code: res.error.code })
  }
  return {
    schedules: (schedulesRes.data ?? []) as unknown as RecurringScheduleRow[],
    // As the cron reads it: only an explicit false is "not registered".
    vatRegistered: (settingsRes.data as { vat_registered?: boolean | null } | null)?.vat_registered !== false,
  }
}
