/**
 * How many salaries of each run have not gone out, for the list of runs and
 * the month's checklist: what the run page tells in full of the same payments
 * (listSalaryPaymentsNotPaidOut), and the run's status cannot say.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { listSalaryPaymentsNotPaidOut } from '@/lib/payments/orders/failed-payments'
import { payKey } from '@/lib/payments/orders/salary-looks-paid'
import { ENDED_UNPAID_PAYMENT_ORDER_STATUSES } from '@/lib/payments/orders/status'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { correctedSalariesToSettle } from './earlier-pay'
import { effectiveNetPayout, type EffectiveNetInput } from './effective-net'
import { SALARY_BANK_PAYMENT_STATUSES } from './pay-via-bank'

const PAYABLE_STATUSES: ReadonlySet<string> = new Set(SALARY_BANK_PAYMENT_STATUSES)

/**
 * By run id, those with any. As on the run page (salariesNotPaidOut), one
 * whose payment ended counts only while the run owes it: its employee is still
 * on the run with something to get. Throws on a failed read.
 */
export async function countSalariesNotPaidOut(
  supabase: SupabaseClient,
  companyId: string,
  runs: ReadonlyArray<{ id: string; status: string }>,
  today?: string,
): Promise<ReadonlyMap<string, number>> {
  const counts = new Map<string, number>()
  const payable = new Set(runs.filter((run) => PAYABLE_STATUSES.has(run.status)).map((run) => run.id))
  if (payable.size === 0) return counts

  const payments = (await listSalaryPaymentsNotPaidOut(supabase, companyId, correctedSalariesToSettle, today)).filter((order) => payable.has(order.salary_run_id))
  const ended = payments.filter((order) => ENDED_UNPAID_PAYMENT_ORDER_STATUSES.has(order.status))
  const roster =
    ended.length === 0
      ? []
      : await fetchAllRows<EffectiveNetInput & { salary_run_id: string; employee_id: string }>(({ from, to }) =>
          supabase
            .from('salary_run_employees')
            .select('id, salary_run_id, employee_id, net_salary, tax_withheld, tax_withheld_override')
            .eq('company_id', companyId)
            .in('salary_run_id', [...new Set(ended.map((order) => order.salary_run_id))])
            .order('id', { ascending: true })
            .range(from, to),
        )
  const owed = new Set(roster.filter((row) => effectiveNetPayout(row) > 0).map(payKey))
  for (const order of payments) {
    if (ended.includes(order) && !owed.has(payKey(order))) continue
    counts.set(order.salary_run_id, (counts.get(order.salary_run_id) ?? 0) + 1)
  }
  return counts
}
