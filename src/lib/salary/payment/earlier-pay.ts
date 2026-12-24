/**
 * What a correction asks a person of the salaries on the runs it replaces.
 *
 * A correction pays only the difference against what was paid before it
 * (payable.ts). When a bank payment of an earlier run ended without paying
 * (refused, failed or cancelled), nothing in the books says how much the
 * employee has got since. So the correction's page asks, and no payment of the
 * correction is made to them until somebody has said.
 *
 * The answer is one amount per employee: everything they have got of this
 * salary, through the bank, by a payment file or by hand, but for the
 * correction's own bank payment, which is counted by itself. It is written by
 * answer_earlier_salary_pay (migration 20261224043700) on the log of each
 * payment that ended, with who and when, and can be changed for as long as the
 * correction is not itself corrected.
 *
 * What is left follows from it: the correction's net less the answer less its
 * own bank payment. The correction pays that, or, once it has a payment to the
 * employee, the person does and changes the amount. Att göra keeps a row until
 * the question is answered and nothing is left (correctedSalariesToSettle).
 *
 * Only a person answers: no MCP tool and no API endpoint does.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { bankRefusedStatus, type CorrectedSalaries } from '@/lib/payments/orders/failed-payments'
import { salariesLookingPaid } from '@/lib/payments/orders/salary-looks-paid'
import { ENDED_UNPAID_PAYMENT_ORDER_STATUSES } from '@/lib/payments/orders/status'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { createServiceClient } from '@/lib/supabase/server'
import {
  effectiveNetOre,
  loadCorrectionPaidBefore,
  type AskedPay,
  type CorrectionPaidBefore,
  type EarlierPay,
  type OpenEarlierPay,
  type PayableRunRef,
} from './payable'

/** What the correction asks of one employee, what has been said, and what it leaves. */
interface EmployeeAsked extends AskedPay {
  employee_id: string
  name: string
  /** What the correction is to bring them to. */
  net: number
  /** The correction's own bank payment to them, once approved: no part of the answer. */
  own: { amount: number; executed: boolean } | null
  /** What the correction's payment file pays them: what the answer left, when it was made since and no bank payment to them after it. */
  by_file: number
  /** What is left to pay them, below zero when they have got too much; null until somebody has said. */
  left: number | null
}

/** A payment that ended without paying, with how and when. */
export interface EndedPayment extends EarlierPay {
  /** The bank refused the payment; otherwise it was cancelled. */
  refused: boolean
  ended_on: string
  /** The day the salary left the bank another way, when the bank rows show that it has (salary-looks-paid.ts, settled). */
  left_account_on: string | null
}

export interface AskedEmployee extends EmployeeAsked {
  ended: EndedPayment[]
}

export interface CorrectionEarlierPay {
  asked: AskedEmployee[]
  /** Payments of the earlier runs the bank has not carried out yet: counted as paid. */
  open: OpenEarlierPay[]
  /** The day the correction's payment file was made: an answer given since counts it. */
  file_made_on: string | null
}

type Reader = Pick<OperationContext, 'supabase' | 'companyId' | 'log'>

interface CorrectionRun extends PayableRunRef {
  status: string
  payment_date: string
  payment_file_generated_at: string | null
}

const RUN_COLUMNS = 'id, corrects_run_id, status, payment_date, payment_file_generated_at'

type RosterRow = Record<'net_salary' | 'tax_withheld', number | string> & { employee_id: string; tax_withheld_override: number | string | null }

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'sv')

/**
 * The employees the correction asks about, by name: a bank payment to them
 * ended without paying before it, and somebody has said what they have got, or
 * the correction may have something left to pay them.
 */
async function readAsked(supabase: SupabaseClient, companyId: string, run: CorrectionRun, { byEmployee }: CorrectionPaidBefore): Promise<EmployeeAsked[]> {
  if (![...byEmployee.values()].some(({ asked }) => asked)) return []
  const [roster, payments] = await Promise.all([
    fetchAllRows<RosterRow>(({ from, to }) =>
      supabase
        .from('salary_run_employees')
        .select('id, employee_id, net_salary, tax_withheld, tax_withheld_override')
        .eq('salary_run_id', run.id)
        .eq('company_id', companyId)
        .order('id')
        .range(from, to),
    ),
    fetchAllRows<Pick<PaymentOrderRow, 'employee_id' | 'status' | 'amount' | 'created_at'>>(({ from, to }) =>
      supabase
        .from('payment_orders')
        .select('id, employee_id, status, amount, created_at')
        .eq('company_id', companyId)
        .eq('salary_run_id', run.id)
        .eq('purpose', 'salary')
        .order('id')
        .range(from, to),
    ),
  ])
  return [...byEmployee]
    .flatMap(([employee_id, { name, asked }]): EmployeeAsked[] => {
      if (!asked) return []
      const row = roster.find((employee) => employee.employee_id === employee_id)
      const net = row
        ? effectiveNetOre({
            net_salary: Number(row.net_salary),
            tax_withheld: Number(row.tax_withheld),
            tax_withheld_override: row.tax_withheld_override === null ? null : Number(row.tax_withheld_override),
          })
        : 0
      const paidHere = payments.filter((order) => order.employee_id === employee_id)
      // At most one is under way or made (uq_payment_orders_live_salary_per_employee). A draft is replaced when the correction is paid (pay-via-bank.ts).
      const payment = paidHere.find(({ status }) => status !== 'draft' && !ENDED_UNPAID_PAYMENT_ORDER_STATUSES.has(status))
      const own = payment ? { amount: roundOre(Number(payment.amount)), executed: payment.status === 'executed' } : null
      const toPay = roundOre(net - (own?.amount ?? 0))
      const employee = { ...asked, employee_id, name, net, own }
      if (!asked.said) return toPay > asked.by_bank ? [{ ...employee, by_file: 0, left: null }] : []

      const rest = roundOre(toPay - asked.said.amount)
      // A payment file is archived only when it pays what the answers leave (refuse_salary_payment_file_in_bank_payment).
      // A bank payment made after it says that it was not used.
      const fileMadeAt = run.payment_file_generated_at && Date.parse(run.payment_file_generated_at)
      const byFile = fileMadeAt && [asked.said.at, ...paidHere.map(({ created_at }) => created_at)].every((at) => fileMadeAt > Date.parse(at))
      const by_file = byFile ? Math.max(rest, 0) : 0
      return [{ ...employee, by_file, left: roundOre(rest - by_file) }]
    })
    .sort(byName)
}

type EndedOrder = Pick<
  PaymentOrderRow,
  | 'id'
  | 'status'
  | 'amount'
  | 'salary_run_id'
  | 'employee_id'
  | 'requested_execution_date'
  | 'cancelled_by'
  | 'provider_payment_id'
  | 'provider_error_code'
  | 'created_at'
  | 'updated_at'
>

/** What the correction asks and tells of the earlier pays. Null when the run is not found; empty for an ordinary run. */
export async function readEarlierPay({ supabase, companyId, log }: Reader, salaryRunId: string): Promise<CorrectionEarlierPay | null> {
  const { data, error: runError } = await supabase.from('salary_runs').select(RUN_COLUMNS).eq('id', salaryRunId).eq('company_id', companyId).maybeSingle()
  if (runError) throw runError
  const run = data as CorrectionRun | null
  if (!run) return null
  const chain = await loadCorrectionPaidBefore(supabase, companyId, run)
  if (!chain.ok) throw chain.error
  if (!chain.paidBefore) return { asked: [], open: [], file_made_on: null }
  const file_made_on = run.payment_file_generated_at && todayIsoStockholm(new Date(run.payment_file_generated_at))
  const told = { open: [...chain.paidBefore.open].sort(byName), file_made_on }
  const asked = await readAsked(supabase, companyId, run, chain.paidBefore)
  if (asked.length === 0) return { asked: [], ...told }

  const { data: orders, error } = await readInSlices<EndedOrder>(asked.flatMap(({ ended }) => ended.map((pay) => pay.payment_order_id)), (slice) =>
    supabase
      .from('payment_orders')
      .select(
        'id, status, amount, salary_run_id, employee_id, requested_execution_date, cancelled_by, provider_payment_id, provider_error_code, created_at, updated_at',
      )
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) throw error
  const orderOf = new Map(orders.map((order) => [order.id, order]))
  const leftOn = await daysTheyLeft({ supabase, companyId, log }, orders)
  const withHow = (pay: EarlierPay): EndedPayment[] => {
    const order = orderOf.get(pay.payment_order_id)
    if (!order) return []
    const ended_on = todayIsoStockholm(new Date(order.updated_at))
    return [{ ...pay, refused: bankRefusedStatus(order) !== null, ended_on, left_account_on: leftOn.get(order.id) ?? null }]
  }
  return { asked: asked.map((employee) => ({ ...employee, ended: employee.ended.flatMap(withHow) })), ...told }
}

/**
 * The day each salary left the company, by payment, for those the bank shows
 * have left: from whichever account, since a pay one bank refused is often
 * made from another. A row of the amount that may be somebody else's salary,
 * or that has come back, says nothing. A failed read leaves the days out,
 * never the question.
 */
async function daysTheyLeft({ supabase, companyId, log }: Reader, orders: readonly EndedOrder[]): Promise<Map<string, string>> {
  try {
    const paid = await salariesLookingPaid(supabase, companyId, orders.map((order) => ({ ...order, cash_account_id: null })))
    return new Map(
      [...paid].flatMap(([id, { signs, settled }]) => (settled ? signs.flatMap((sign) => (sign.code === 'bank_row' ? [[id, sign.date] as const] : [])) : [])),
    )
  } catch (err) {
    log.warn('earlier pays that look paid not read', { reason: (err as { message?: string })?.message })
    return new Map()
  }
}

/**
 * The salaries of corrected runs that still wait for a person, for Att göra
 * (listSalariesAfterFailedPayment): the last correction asks how much the
 * employee has got, or has something left to pay them. Not of a run whose
 * correction was deleted before it was made, which nothing can ask of yet.
 */
export async function correctedSalariesToSettle(supabase: SupabaseClient, companyId: string, correctedRunIds: readonly string[]): Promise<CorrectedSalaries> {
  const correctionOf = await readCorrections(supabase, companyId, correctedRunIds)
  const settled: CorrectedSalaries = { salaries: [], of: new Set() }
  const last = new Map<string, CorrectionRun>()
  for (const runId of correctedRunIds) {
    let run = correctionOf.get(runId)
    for (let hop = 0; run && hop < correctionOf.size; hop++) run = correctionOf.get(run.id) ?? run
    if (!run || run.status === 'corrected') continue
    settled.of.add(runId)
    last.set(run.id, run)
  }
  for (const run of last.values()) {
    const chain = await loadCorrectionPaidBefore(supabase, companyId, run)
    if (!chain.ok) throw chain.error
    if (!chain.paidBefore) continue
    for (const { employee_id, name, net, own, by_bank, left } of await readAsked(supabase, companyId, run, chain.paidBefore)) {
      if (left !== null && left <= 0) continue
      settled.salaries.push({
        salary_run_id: run.id,
        employee_id,
        payee_name: name,
        // Until somebody has said, the most that can be left.
        amount: left ?? roundOre(net - by_bank - (own?.amount ?? 0)),
        currency: 'SEK',
        answered: left !== null,
        due_date: run.payment_date,
      })
    }
  }
  return settled
}

/** The correction of each run, and of each of those, by the run it corrects. */
async function readCorrections(supabase: SupabaseClient, companyId: string, runIds: readonly string[]): Promise<Map<string, CorrectionRun>> {
  const correctionOf = new Map<string, CorrectionRun>()
  let corrected = [...new Set(runIds)]
  while (corrected.length > 0) {
    const { data, error } = await readInSlices<CorrectionRun & { corrects_run_id: string }>(corrected, (slice) =>
      supabase.from('salary_runs').select(RUN_COLUMNS).eq('company_id', companyId).in('corrects_run_id', slice),
    )
    if (error) throw error
    const found = data.filter((run) => !correctionOf.has(run.corrects_run_id))
    for (const run of found) correctionOf.set(run.corrects_run_id, run)
    corrected = found.map((run) => run.id)
  }
  return correctionOf
}

/** How much one employee has got, said of every payment to them that had ended when the person was asked. */
export interface EarlierPayAnswer {
  paymentOrderIds: readonly string[]
  amount: number
}

/** A person's answers, on the correction. */
export async function answerEarlierPay(
  ctx: OperationContext,
  input: { salaryRunId: string; answers: readonly EarlierPayAnswer[] },
): Promise<OperationOutcome<CorrectionEarlierPay>> {
  const known = await readEarlierPay(ctx, input.salaryRunId)
  if (!known) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const keyOf = (paymentOrderIds: readonly string[]) => [...paymentOrderIds].sort().join()
  const askedBy = new Map(known.asked.map((employee) => [keyOf(employee.ended.map((pay) => pay.payment_order_id)), employee]))
  for (const { paymentOrderIds, amount } of input.answers) {
    const employee = askedBy.get(keyOf(paymentOrderIds))
    if (!employee) {
      return {
        ok: false,
        code: 'CONFLICT',
        messageSv: 'Uppgifterna om den tidigare lönen har ändrats sedan sidan lästes. Kontrollera dem och svara igen.',
        messageEn: 'What is known of the earlier salary has changed since the page was read. Check it and answer again.',
      }
    }
    // The bank has paid that much, or still may.
    if (amount < employee.by_bank) return { ok: false, code: 'VALIDATION_ERROR' }
  }

  const { data, error } = await createServiceClient().rpc('answer_earlier_salary_pay', {
    p_company_id: ctx.companyId,
    p_salary_run_id: input.salaryRunId,
    p_answers: input.answers.flatMap(({ paymentOrderIds, amount }) => paymentOrderIds.map((payment_order_id) => ({ payment_order_id, amount }))),
    p_user_id: ctx.userId,
  })
  if (error) throw error
  const result = data as { ok: boolean; code?: string }
  if (!result.ok) {
    ctx.log.info('answer_earlier_salary_pay refused', { salaryRunId: input.salaryRunId, code: result.code })
    return result.code === 'run_corrected'
      ? { ok: false, code: 'SALARY_RUN_ALREADY_CORRECTED' }
      : { ok: false, code: 'UNKNOWN_ERROR', details: { rpc_code: result.code } }
  }
  const answered = await readEarlierPay(ctx, input.salaryRunId)
  return answered ? { ok: true, data: answered } : { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
}
