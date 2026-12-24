/**
 * The earlier pays a correction has to ask about: salaries of the runs it
 * replaces whose bank payment ended without paying them (refused, failed or
 * cancelled). The correction pays only the difference against what was paid
 * (payable.ts), and nothing in the books says whether such a salary reached the
 * employee another way since, so a person does, on the correction's page:
 * paid, and the correction pays the difference; not paid, and it pays that
 * salary too. Until then no payment of the correction is made to them.
 *
 * What is known is shown beside the question: how and when the payment ended,
 * and the day the salary left the bank another way, when the bank rows show
 * it. The answer is written by answer_earlier_salary_pay (migration
 * 20261224043700) on the payment's own log, with who and when. It can be
 * changed until the correction has paid the employee, for that amount rests
 * on it.
 *
 * "Not paid" leaves the salary for the correction to pay (to_pay): its page
 * offers the payment, and Att göra keeps the row until one is made
 * (earlierPaysToSettle).
 *
 * Only a person answers: no MCP tool and no API endpoint does.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { bankRefusedStatus, type PayToSettle } from '@/lib/payments/orders/failed-payments'
import { payKey, salariesLookingPaid } from '@/lib/payments/orders/salary-looks-paid'
import { ENDED_UNPAID_PAYMENT_ORDER_STATUSES, endedAtBank, type EarlierPayAnswer } from '@/lib/payments/orders/status'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { createServiceClient } from '@/lib/supabase/server'
import { loadCorrectionPaidBefore, payableAmount, type CorrectionPaidBefore, type EarlierPay, type OpenEarlierPay, type PayableRunRef } from './payable'

/** One earlier pay to answer for. */
export interface EndedEarlierPay extends EarlierPay {
  /** The bank refused the payment; otherwise it was cancelled. */
  refused: boolean
  /** The day it ended. */
  ended_on: string
  /** The day the salary left the bank another way, when the bank rows show that it has (salary-looks-paid.ts, settled). */
  left_account_on: string | null
  /** Another correction lies between: the salary may have been paid with that one, by hand, and nothing says so. */
  corrected_since: boolean
  answer: EarlierPayAnswer | null
}

export interface CorrectionEarlierPay {
  ended: EndedEarlierPay[]
  /** Payments of the earlier runs the bank has not carried out yet: counted as paid. */
  open: OpenEarlierPay[]
  /** The employees, by id, whose earlier salary the correction is still to pay (leftToPay). */
  to_pay: string[]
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

type Reader = Pick<OperationContext, 'supabase' | 'companyId' | 'log'>

interface CorrectionRun extends PayableRunRef {
  payment_file_generated_at: string | null
}

const RUN_COLUMNS = 'id, corrects_run_id, payment_file_generated_at'

/** An employee's own stay in the order of their runs, as the chain is read. */
const byName = (a: EarlierPay, b: EarlierPay) => a.name.localeCompare(b.name, 'sv')

/** What the correction asks and tells of the earlier pays. Null when the run is not found; empty for an ordinary run. */
export async function readEarlierPay(
  { supabase, companyId, log }: Reader,
  salaryRunId: string,
): Promise<CorrectionEarlierPay | null> {
  const { data, error: runError } = await supabase.from('salary_runs').select(RUN_COLUMNS).eq('id', salaryRunId).eq('company_id', companyId).maybeSingle()
  if (runError) throw runError
  const run = data as CorrectionRun | null
  if (!run) return null
  const chain = await loadCorrectionPaidBefore(supabase, companyId, run)
  if (!chain.ok) throw chain.error
  const { paidBefore } = chain
  if (!paidBefore) return { ended: [], open: [], to_pay: [] }
  const open = [...paidBefore.open].sort(byName)
  if (paidBefore.ended.length === 0) return { ended: [], open, to_pay: [] }

  const { data: orders, error } = await readInSlices<EndedOrder>(paidBefore.ended.map((pay) => pay.payment_order_id), (slice) =>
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
  const [leftOn, toPay] = await Promise.all([daysTheyLeft({ supabase, companyId, log }, orders), leftToPay(supabase, companyId, run, paidBefore)])
  return {
    ended: paidBefore.ended
      .flatMap((pay): EndedEarlierPay[] => {
        const order = orderOf.get(pay.payment_order_id)
        if (!order) return []
        return [
          {
            ...pay,
            refused: bankRefusedStatus(order) !== null,
            ended_on: todayIsoStockholm(new Date(order.updated_at)),
            left_account_on: leftOn.get(order.id) ?? null,
            corrected_since: pay.salary_run_id !== paidBefore.correctsRunId,
          },
        ]
      })
      .sort(byName),
    open,
    to_pay: [...toPay],
  }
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

type RosterRow = Record<'net_salary' | 'tax_withheld', number | string> & { employee_id: string; tax_withheld_override: number | string | null }

/**
 * The employees the correction is still to pay because an earlier salary has
 * not come: somebody has said so on it, and it has no payment to them that is
 * under way or made, or that ended at the bank (told as the correction's own,
 * lib/payments/orders/failed-payments.ts). Nobody once it has a payment file:
 * "not paid" is not taken after one, so the file pays them.
 */
async function leftToPay(
  supabase: SupabaseClient,
  companyId: string,
  run: CorrectionRun,
  paidBefore: CorrectionPaidBefore,
): Promise<ReadonlySet<string>> {
  const missing = new Set(paidBefore.ended.filter((pay) => pay.answer === 'not_paid').map((pay) => pay.employee_id))
  if (missing.size === 0 || run.payment_file_generated_at) return new Set()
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
    fetchAllRows<Pick<PaymentOrderRow, 'employee_id' | 'status' | 'provider_payment_id' | 'cancelled_by' | 'signed_at'>>(({ from, to }) =>
      supabase
        .from('payment_orders')
        .select('id, employee_id, status, provider_payment_id, cancelled_by, signed_at')
        .eq('company_id', companyId)
        .eq('salary_run_id', run.id)
        .eq('purpose', 'salary')
        .order('id')
        .range(from, to),
    ),
  ])
  const handled = new Set(payments.filter((payment) => !ENDED_UNPAID_PAYMENT_ORDER_STATUSES.has(payment.status) || endedAtBank(payment)).map((payment) => payment.employee_id))
  const payable = ({ employee_id, net_salary, tax_withheld, tax_withheld_override: override }: RosterRow) =>
    payableAmount(
      { net_salary: Number(net_salary), tax_withheld: Number(tax_withheld), tax_withheld_override: override === null ? null : Number(override) },
      employee_id,
      paidBefore,
    )
  return new Set(roster.filter((row) => missing.has(row.employee_id) && !handled.has(row.employee_id) && payable(row) > 0).map((row) => row.employee_id))
}

/**
 * Which pays of corrected runs still wait for a person, by payKey, for Att
 * göra (listSalariesAfterFailedPayment): the last correction of the chain asks
 * whether the salary is paid, or has been told that it is not and has yet to
 * pay it. A pay left out is settled.
 */
export async function earlierPaysToSettle(
  supabase: SupabaseClient,
  companyId: string,
  pays: ReadonlyArray<Pick<EarlierPay, 'salary_run_id' | 'employee_id'>>,
): Promise<Map<string, PayToSettle>> {
  const correctionOf = await readCorrections(supabase, companyId, pays.map((pay) => pay.salary_run_id))
  const settle = new Map<string, PayToSettle>()
  const last = new Map<string, CorrectionRun>()
  for (const pay of pays) {
    let run = correctionOf.get(pay.salary_run_id)
    for (let hop = 0; run && hop < correctionOf.size; hop++) run = correctionOf.get(run.id) ?? run
    // Its correction was deleted before it was made: it is made again from the corrected run.
    if (!run) settle.set(payKey(pay), { run_id: pay.salary_run_id, to_pay: false })
    else last.set(run.id, run)
  }
  for (const run of last.values()) {
    const chain = await loadCorrectionPaidBefore(supabase, companyId, run)
    if (!chain.ok) throw chain.error
    if (!chain.paidBefore) continue
    const toPay = await leftToPay(supabase, companyId, run, chain.paidBefore)
    for (const pay of chain.paidBefore.ended) {
      const to_pay = pay.answer === 'not_paid' && toPay.has(pay.employee_id)
      if (pay.answer === null || to_pay) settle.set(payKey(pay), { run_id: run.id, to_pay })
    }
  }
  return settle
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

/** What the correction has paid the employee with: a bank payment under way or made, or its payment file. */
type PaidBy = 'payment' | 'executed' | 'file'
type Said = (names: string) => { sv: string; en: string }

/**
 * Why an answer is not taken once the correction has paid the employee: that
 * amount rests on the other answer. Counted as paid, it is the difference
 * alone; not paid, the earlier salary too.
 */
const PAID_ON_THE_OTHER_ANSWER: Record<EarlierPayAnswer, Partial<Record<PaidBy, Said>>> = {
  not_paid: {
    payment: (names) => ({
      sv: `Rättelsen har redan en betalning till ${names} på bara skillnaden. Avbryt den under Betalningar och svara igen. Är den redan signerad, betala den tidigare lönen i internetbanken och svara sedan att den är betald.`,
      en: `The correction already has a payment to ${names} of only the difference. Cancel it under Payments and answer again. If it is already signed, pay the earlier salary in the online bank and then answer that it is paid.`,
    }),
    executed: (names) => ({
      sv: `Rättelsen har redan betalat skillnaden till ${names}. Betala den tidigare lönen i internetbanken och svara sedan att den är betald.`,
      en: `The correction has already paid the difference to ${names}. Pay the earlier salary in the online bank and then answer that it is paid.`,
    }),
    file: (names) => ({
      sv: `Rättelsen har redan en betalfil som räknar den tidigare lönen till ${names} som betald. Betala den i internetbanken och svara sedan att den är betald.`,
      en: `The correction already has a payment file that counts the earlier salary to ${names} as paid. Pay it in the online bank and then answer that it is paid.`,
    }),
  },
  paid_elsewhere: {
    payment: (names) => ({
      sv: `Rättelsen har redan en betalning till ${names} på hela lönen. Är den tidigare lönen betald, avbryt rättelsens betalning under Betalningar först, annars betalas lönen ut två gånger.`,
      en: `The correction already has a payment to ${names} of the whole salary. If the earlier salary is paid, cancel the correction's payment under Payments first, or the salary is paid twice.`,
    }),
    executed: (names) => ({
      sv: `Rättelsen har redan betalat hela lönen till ${names}. Är den tidigare lönen också betald har för mycket betalats ut. Det dras inte av automatiskt, så hantera det separat.`,
      en: `The correction has already paid the whole salary to ${names}. If the earlier salary is paid too, too much has been paid out. It is not deducted automatically, so handle it separately.`,
    }),
  },
}

function paidOnTheOtherAnswer(answer: EarlierPayAnswer, employees: ReadonlyArray<{ name: string; paid_by: PaidBy }>): { messageSv: string; messageEn: string } {
  const said = Object.entries(PAID_ON_THE_OTHER_ANSWER[answer]).flatMap(([paidBy, say]) => {
    const names = employees.filter((employee) => employee.paid_by === paidBy).map((employee) => employee.name)
    return names.length > 0 ? [say(names.join(', '))] : []
  })
  return { messageSv: said.map(({ sv }) => sv).join(' '), messageEn: said.map(({ en }) => en).join(' ') }
}

/** A person's answer for earlier pays of the correction, by their payments. */
export async function answerEarlierPay(
  ctx: OperationContext,
  input: { salaryRunId: string; paymentOrderIds: readonly string[]; answer: EarlierPayAnswer },
): Promise<OperationOutcome<CorrectionEarlierPay>> {
  const known = await readEarlierPay(ctx, input.salaryRunId)
  if (!known) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const asked = new Set(known.ended.map((pay) => pay.payment_order_id))
  if (!input.paymentOrderIds.every((id) => asked.has(id))) return { ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' }

  const { data, error } = await createServiceClient().rpc('answer_earlier_salary_pay', {
    p_company_id: ctx.companyId,
    p_salary_run_id: input.salaryRunId,
    p_payment_order_ids: input.paymentOrderIds,
    p_answer: input.answer,
    p_user_id: ctx.userId,
  })
  if (error) throw error
  const result = data as { ok: boolean; code?: string; details?: { employees?: Array<{ employee_id: string; name: string; paid_by: PaidBy }> } }
  if (!result.ok) {
    ctx.log.info('answer_earlier_salary_pay refused', { salaryRunId: input.salaryRunId, code: result.code })
    if (result.code === 'run_corrected') return { ok: false, code: 'SALARY_RUN_ALREADY_CORRECTED' }
    if (result.code !== 'in_payment') return { ok: false, code: 'UNKNOWN_ERROR', details: { rpc_code: result.code } }
    return {
      ok: false,
      code: 'SALARY_RUN_EARLIER_PAY_IN_PAYMENT',
      details: result.details,
      ...paidOnTheOtherAnswer(input.answer, result.details?.employees ?? []),
    }
  }
  const answered = await readEarlierPay(ctx, input.salaryRunId)
  return answered ? { ok: true, data: answered } : { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
}
