/**
 * The earlier pays a correction has to ask about: salaries of the runs it
 * replaces whose bank payment ended without paying them (refused, failed or
 * cancelled). The correction pays only the difference against what was paid
 * (payable.ts), and nothing in the books says whether such a salary reached the
 * employee another way since, so a person does, on the correction's page:
 * paid, and the correction pays the difference; not paid, and it pays the
 * whole salary. Until then no payment of the correction is made to them.
 *
 * What is known is shown beside the question: how and when the payment ended,
 * and the day the exact amount left the bank, when it did. The answer is
 * written by answer_earlier_salary_pay (migration 20261224043700) on the payment's own
 * log, with who and when. It can be changed until the correction has a payment
 * to the employee, whose amount rests on it.
 *
 * Only a person answers: no MCP tool and no API endpoint does.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { bankRefusedStatus } from '@/lib/payments/orders/failed-payments'
import { salariesLookingPaid } from '@/lib/payments/orders/salary-looks-paid'
import type { EarlierPayAnswer } from '@/lib/payments/orders/status'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { createServiceClient } from '@/lib/supabase/server'
import { loadCorrectionPaidBefore, type EarlierPay, type PayableRunRef } from './payable'

/** One earlier pay to answer for. */
export interface EndedEarlierPay extends EarlierPay {
  /** The bank refused the payment; otherwise it was cancelled. */
  refused: boolean
  /** The day it ended. */
  ended_on: string
  /** The day a bank row of exactly this amount left the company, around payday: it may be paid already. */
  left_account_on: string | null
  answer: EarlierPayAnswer | null
}

export interface CorrectionEarlierPay {
  ended: EndedEarlierPay[]
  /** Payments of the earlier runs the bank has not carried out yet: counted as paid. */
  open: EarlierPay[]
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

const byName = (a: EarlierPay, b: EarlierPay) => a.name.localeCompare(b.name, 'sv') || a.payment_order_id.localeCompare(b.payment_order_id)

async function loadRun(supabase: SupabaseClient, companyId: string, salaryRunId: string): Promise<PayableRunRef | null> {
  const { data, error } = await supabase
    .from('salary_runs')
    .select('id, corrects_run_id')
    .eq('id', salaryRunId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw error
  return data as PayableRunRef | null
}

/** What the correction asks and tells of the earlier pays. Null when the run is not found; empty for an ordinary run. */
export async function readEarlierPay(
  { supabase, companyId, log }: Reader,
  salaryRunId: string,
): Promise<CorrectionEarlierPay | null> {
  const run = await loadRun(supabase, companyId, salaryRunId)
  if (!run) return null
  const chain = await loadCorrectionPaidBefore(supabase, companyId, run)
  if (!chain.ok) throw chain.error
  const open = [...(chain.paidBefore?.open ?? [])].sort(byName)
  const ended = chain.paidBefore?.ended ?? []
  if (ended.length === 0) return { ended: [], open }

  const { data: orders, error } = await readInSlices<EndedOrder>(ended.map((pay) => pay.payment_order_id), (slice) =>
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
  return {
    ended: ended
      .flatMap((pay): EndedEarlierPay[] => {
        const order = orderOf.get(pay.payment_order_id)
        if (!order) return []
        return [
          {
            ...pay,
            refused: bankRefusedStatus(order) !== null,
            ended_on: todayIsoStockholm(new Date(order.updated_at)),
            left_account_on: leftOn.get(order.id) ?? null,
          },
        ]
      })
      .sort(byName),
    open,
  }
}

/**
 * The day each salary's exact amount left the company, by payment, for those
 * whose did: from whichever account, since a pay one bank refused is often
 * made from another. A failed read leaves the days out, never the question.
 */
async function daysTheyLeft({ supabase, companyId, log }: Reader, orders: readonly EndedOrder[]): Promise<Map<string, string>> {
  try {
    const paid = await salariesLookingPaid(supabase, companyId, orders.map((order) => ({ ...order, cash_account_id: null })))
    return new Map([...paid].flatMap(([id, { signs }]) => signs.flatMap((sign) => (sign.code === 'bank_row' ? [[id, sign.date] as const] : []))))
  } catch (err) {
    log.warn('earlier pays that look paid not read', { reason: (err as { message?: string })?.message })
    return new Map()
  }
}

/**
 * Why the answer is not taken while the correction has a payment to them. That
 * payment rests on the other answer: with "not paid" it pays the difference
 * alone, with "paid" the whole salary.
 */
function inPaymentMessages(answer: EarlierPayAnswer, names: string): { messageSv: string; messageEn: string } {
  return answer === 'not_paid'
    ? {
        messageSv: `Rättelsen har redan en betalning till ${names} på bara skillnaden. Avbryt den under Betalningar och svara igen. Är den redan signerad, betala den tidigare lönen i internetbanken och svara sedan att den är betald.`,
        messageEn: `The correction already has a payment to ${names} of only the difference. Cancel it under Payments and answer again. If it is already signed, pay the earlier salary in the online bank and then answer that it is paid.`,
      }
    : {
        messageSv: `Rättelsen har redan en betalning till ${names} på hela lönen. Är den tidigare lönen betald, avbryt rättelsens betalning under Betalningar först, annars betalas lönen ut två gånger.`,
        messageEn: `The correction already has a payment to ${names} of the whole salary. If the earlier salary is paid, cancel the correction's payment under Payments first, or the salary is paid twice.`,
      }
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
  const result = data as { ok: boolean; code?: string; details?: { employees?: Array<{ employee_id: string; name: string }> } }
  if (!result.ok) {
    ctx.log.info('answer_earlier_salary_pay refused', { salaryRunId: input.salaryRunId, code: result.code })
    if (result.code !== 'in_payment') return { ok: false, code: 'UNKNOWN_ERROR', details: { rpc_code: result.code } }
    const names = (result.details?.employees ?? []).map((employee) => employee.name).join(', ')
    return { ok: false, code: 'SALARY_RUN_EARLIER_PAY_IN_PAYMENT', details: result.details, ...inPaymentMessages(input.answer, names) }
  }
  const answered = new Set(input.paymentOrderIds)
  return {
    ok: true,
    data: { ...known, ended: known.ended.map((pay) => (answered.has(pay.payment_order_id) ? { ...pay, answer: input.answer } : pay)) },
  }
}
