/**
 * What a salary run pays out to each employee: the payable amount. One rule,
 * used by every path that moves the net pay (the bank payments of
 * pay-via-bank.ts, the pain.001 and Bankgirot LB files and their bank list
 * in build-payment-file.ts) and mirrored by the database function
 * salary_run_payable_amounts (newest body: migration 20261224120000), which
 * create_salary_payment_orders and the run's paid-by-bank step read.
 *
 * An ordinary run pays the effective net (effectiveNetPayout, rounded to
 * öre), exactly the figure every path wrote before this module.
 *
 * A correction run (rättelsekörning, correct-run.ts) carries the corrected
 * run's roster and line items at FULL amounts: right for the payslip and the
 * booking (the storno debits back the original's bank credit and the
 * correction credits the full corrected net, so the bank account nets to the
 * difference), wrong for the money. So the correction pays each employee only
 * the difference between the corrected effective net and what the chain of
 * runs it replaces already paid that employee:
 *
 *   payable(e) = effective net of e on the correction - paidBefore(e)
 *
 * The chain is the corrected run, the run that one corrected, and so on up
 * to the first ordinary run. What it paid an employee (paidBeforeFromChain):
 *
 * - what its bank payments paid, while they come to all that the runs were to
 *   bring the employee to: the largest effective net over the chain, since one
 *   that lowered the net paid nothing back (an overpayment is never paid or
 *   deducted here). A bank payment that has not been made but still may be
 *   counts too, and the person is told of it (open);
 * - otherwise what a person says: a bank payment ended without paying (refused,
 *   failed or cancelled), or there was none. Nothing in the books says whether
 *   that money came another way: by hand, or by a payment file (nobody knows
 *   whether the bank got it). A run is marked paid when it is booked, and only a
 *   booked one can be corrected, so that says nothing either. So the correction
 *   asks how much the employee has got (earlier-pay.ts), and until somebody has
 *   said, no payment of it is made to them (earlierPayUnknown). The answer
 *   holds for the correction it is given on: one that corrects it asks anew.
 *
 * An employee new on the correction has paidBefore 0 and gets the full net.
 *
 * A positive payable is paid. Zero is not paid. A negative payable is an
 * overpayment: never paid and never deducted automatically; the employee is
 * left out and the preview names the amount so the person handles it. An
 * employee on the chain but no longer on the correction is overpaid by
 * everything paid before.
 */

import { roundOre, sumOre } from '@/lib/money'
import { ENDED_UNPAID_PAYMENT_ORDER_STATUSES, type PaymentOrderStatus } from '@/lib/payments/orders/status'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { effectiveNetPayout, type EffectiveNetInput } from './effective-net'

/** A run's link to the run it corrects (salary_runs.corrects_run_id). */
export interface PayableRunRef {
  id: string
  corrects_run_id?: string | null
}

/** What a person has said that an employee has got, and when. */
export interface SaidPaid {
  amount: number
  at: string
}

/** The bank payment that speaks for one pay of the chain (readChainPayments). */
interface EarlierPayment {
  id: string
  salary_run_id: string
  status: PaymentOrderStatus
  amount: number
  created_at: string
  /** The bank's answer was lost when it was sent (outcome_unknown_at). */
  answer_lost: boolean
  /** Of one that ended: what a person has said since, on the correction. */
  said: SaidPaid | null
}

/** One employee's pay on one run of the chain. */
export interface EarlierPayRow extends EffectiveNetInput {
  employee_id: string
  name: string
  /** Without one, the pay came by hand or by a payment file, or never did. */
  payment?: EarlierPayment | null
  /** When the run's payment file was made. */
  file_made_at?: string | null
}

/** A pay of an earlier run whose bank payment has not paid it, as the person is told or asked of it. */
export interface EarlierPay {
  payment_order_id: string
  /** The earlier run. */
  salary_run_id: string
  employee_id: string
  name: string
  amount: number
}

/** One the bank may still carry out. */
export interface OpenEarlierPay extends EarlierPay {
  /** Nobody knows whether the bank has it: a person looks in the online bank and settles it on Betalningar, no wait does. */
  answer_lost: boolean
}

/** One that ended without paying. */
export interface EndedEarlierPay extends EarlierPay {
  /** When somebody last answered about it on the correction: only a person who has seen that answer changes it. */
  answered_at: string | null
}

/** What a person has to say of an employee whom the bank payments have not paid all of it. */
export interface AskedPay {
  /** The payments that ended without paying; none where there never was one. */
  ended: EndedEarlierPay[]
  /** What the chain's other bank payments have paid the employee, or still may: part of the answer, which is never less. */
  by_bank: number
  /** What the runs make likely that the employee has got, the least first: the answers to choose from. */
  likely: number[]
  /** Their salary on the runs, null when a correction among them has changed it. */
  salary: number | null
  /** The answer; null while nobody has given one, or a payment has ended since. */
  said: SaidPaid | null
  /** When each payment file that may have paid them was made: one of a run they were on, unless a bank payment to them was made on it since. */
  files: string[]
}

/** What the chain of runs a correction replaces paid one employee. */
export interface PaidBeforeEntry {
  /** While it is asked and nobody has answered: what the bank has paid or still may, the least it can be. */
  amount: number
  /** The employee's name as the chain's roster names it, for an employee no longer on the correction. */
  name: string
  /** Null while the bank payments have paid all of it, or still may. */
  asked: AskedPay | null
}

/** The chain a correction replaces, read once per payment path. Null for an ordinary run. */
export interface CorrectionPaidBefore {
  /** The run the correction corrects. */
  correctsRunId: string
  /** Every run of the chain, the corrected run first. */
  chainRunIds: string[]
  byEmployee: Map<string, PaidBeforeEntry>
  /** Pays the bank has not carried out and still may: counted as paid. */
  open: OpenEarlierPay[]
}

/** An employee a correction overpaid: left out of the payment, named so the person handles it. */
export interface OverpaidEmployee {
  employee_id: string
  name: string
  /** Positive: how much more the chain paid than the corrected net. */
  amount: number
}

/** Corrections of corrections deeper than this are refused as a broken chain rather than walked forever. */
const MAX_CHAIN_DEPTH = 50

/** The effective net rounded to öre: what an ordinary run pays. */
export function effectiveNetOre(row: EffectiveNetInput): number {
  return roundOre(effectiveNetPayout(row))
}

/**
 * The amount a run pays one employee before the "> 0" filter every payment
 * path applies. An ordinary run (paidBefore null): the effective net. A
 * correction: the effective net minus what the chain already paid, negative
 * when the employee was overpaid.
 */
export function payableAmount(row: EffectiveNetInput, employeeId: string, paidBefore: CorrectionPaidBefore | null): number {
  const net = effectiveNetOre(row)
  if (!paidBefore) return net
  return roundOre(net - (paidBefore.byEmployee.get(employeeId)?.amount ?? 0))
}

/**
 * What a run may pay one employee, one amount of these: payableAmount, or while
 * nobody has said how much they had got before a correction, the rest of each
 * amount that is likely. One as large as they may have got already is the run
 * before it that paid. For recognising a payment in the bank, never for making
 * one.
 */
export function likelyPayableAmounts(row: EffectiveNetInput, employeeId: string, paidBefore: CorrectionPaidBefore | null): number[] {
  const asked = paidBefore?.byEmployee.get(employeeId)?.asked
  if (!asked || asked.said) return [payableAmount(row, employeeId, paidBefore)]
  return asked.likely.map((had) => roundOre(effectiveNetOre(row) - had)).filter((amount) => !asked.likely.includes(amount))
}

const hasEnded = (payment: { status: string }) => ENDED_UNPAID_PAYMENT_ORDER_STATUSES.has(payment.status)

/** The amounts to choose an answer from, the least first: none below what the bank has paid or still may. */
export function likelyAmounts(amounts: readonly number[], byBank: number): number[] {
  return [...new Set(amounts.map((amount) => Math.max(roundOre(amount), byBank)))].sort((a, b) => a - b)
}

/** What one employee was paid by the runs they are on: the rule of this module's header. `answer` is what has been said of them where no payment ended. */
function paidToEmployee(rows: ReadonlyArray<EarlierPayRow>, answer: SaidPaid | null): PaidBeforeEntry {
  const name = rows.find((row) => row.name)?.name ?? ''
  const nets = rows.map(effectiveNetOre)
  const ended = rows.flatMap(({ payment }) => (payment && hasEnded(payment) ? [payment] : []))
  const by_bank = sumOre(rows.flatMap(({ payment }) => (payment && !hasEnded(payment) ? [payment.amount] : [])))
  if (ended.length === 0 && by_bank >= Math.max(...nets)) return { amount: by_bank, name, asked: null }

  // The salary of a run, and what they had when a payment of it that ended was made. Not of a run before the last
  // bank payment that counts: the salary of that one's run has all they had by then.
  const lastByBank = rows.findIndex(({ payment }) => payment && !hasEnded(payment))
  const likely = (lastByBank < 0 ? rows : rows.slice(0, lastByBank + 1)).flatMap((row) => {
    const net = effectiveNetOre(row)
    return row.payment && hasEnded(row.payment) ? [net - row.payment.amount, net] : [net]
  })
  // An answer is written on every payment that had ended. One without it ended
  // since, and two that differ were given on different knowledge: it is asked again.
  const answers = ended.flatMap(({ said }) => said ?? [])
  const agreed = answers.length === ended.length && answers.every(({ amount }) => amount === answers[0].amount)
  const saidOfEnded = () => (agreed ? { amount: answers[0].amount, at: answers.map(({ at }) => at).sort().at(-1)! } : null)
  const said = ended.length === 0 ? answer : saidOfEnded()
  return {
    amount: said?.amount ?? by_bank,
    name,
    asked: {
      ended: ended.map(({ id, salary_run_id, amount, said }) => ({ payment_order_id: id, salary_run_id, employee_id: rows[0].employee_id, name, amount, answered_at: said?.at ?? null })),
      by_bank,
      likely: likelyAmounts([by_bank, ...likely], by_bank),
      salary: nets.every((net) => net === nets[0]) ? nets[0] : null,
      said,
      files: rows.flatMap(({ payment, file_made_at }) =>
        file_made_at && (!payment || (hasEnded(payment) && Date.parse(payment.created_at) < Date.parse(file_made_at))) ? [file_made_at] : [],
      ),
    },
  }
}

/**
 * What the chain paid each employee, with the payments the bank still may
 * make. `chain` holds each run's roster, the corrected run's first, and
 * `answers` what has been said of an employee no payment ended for. Pure, so
 * the rule is tested without a database; salary_run_payable_amounts is the same
 * rule in SQL.
 */
export function paidBeforeFromChain(
  chain: ReadonlyArray<ReadonlyArray<EarlierPayRow>>,
  answers: ReadonlyMap<string, SaidPaid> = new Map(),
): Pick<CorrectionPaidBefore, 'byEmployee' | 'open'> {
  const rowsOf = new Map<string, EarlierPayRow[]>()
  for (const row of chain.flat()) rowsOf.set(row.employee_id, [...(rowsOf.get(row.employee_id) ?? []), row])
  const byEmployee = new Map([...rowsOf].map(([employeeId, rows]) => [employeeId, paidToEmployee(rows, answers.get(employeeId) ?? null)]))
  return {
    byEmployee,
    open: chain.flat().flatMap(({ employee_id, payment }) =>
      payment && !hasEnded(payment) && payment.status !== 'executed'
        ? [{
            payment_order_id: payment.id,
            salary_run_id: payment.salary_run_id,
            employee_id,
            name: byEmployee.get(employee_id)!.name,
            amount: payment.amount,
            answer_lost: payment.answer_lost,
          }]
        : [],
    ),
  }
}

/**
 * The employees whose pay on the correction is not known: the bank payments
 * before it have not paid them all of it, nobody has said how much they have
 * got, and the correction may have something left to pay them. Every path
 * refuses to pay the correction until somebody has (earlier-pay.ts). Sorted by
 * name; empty for an ordinary run.
 */
export function earlierPayUnknown(
  rows: ReadonlyArray<EffectiveNetInput & { employee_id: string }>,
  paidBefore: CorrectionPaidBefore | null,
): Array<{ employee_id: string; name: string }> {
  return rows
    .flatMap((row) => {
      const entry = paidBefore?.byEmployee.get(row.employee_id)
      const unknown = entry?.asked && !entry.asked.said && effectiveNetOre(row) > entry.amount
      return unknown ? [{ employee_id: row.employee_id, name: entry.name }] : []
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))
}

/**
 * The employees a correction overpaid, by name: those on the run whose
 * payable is negative, and those the chain paid who are no longer on the
 * run. Sorted by name. Empty for an ordinary run.
 */
export function overpaidEmployees(
  rows: ReadonlyArray<EffectiveNetInput & { employee_id: string; name: string }>,
  paidBefore: CorrectionPaidBefore | null,
): OverpaidEmployee[] {
  if (!paidBefore) return []
  const onRun = new Set(rows.map((row) => row.employee_id))
  const overpaid: OverpaidEmployee[] = []
  for (const row of rows) {
    const payable = payableAmount(row, row.employee_id, paidBefore)
    if (payable < 0) overpaid.push({ employee_id: row.employee_id, name: row.name, amount: roundOre(-payable) })
  }
  for (const [employeeId, entry] of paidBefore.byEmployee) {
    if (!onRun.has(employeeId) && entry.amount > 0) {
      overpaid.push({ employee_id: employeeId, name: entry.name, amount: entry.amount })
    }
  }
  return overpaid.sort((a, b) => a.name.localeCompare(b.name, 'sv') || a.employee_id.localeCompare(b.employee_id))
}

interface ChainRunRow {
  corrects_run_id: string | null
  payment_file_generated_at: string | null
}

interface ChainEmployeeRow {
  id: string
  salary_run_id: string
  employee_id: string
  net_salary: number | string
  tax_withheld: number | string
  tax_withheld_override: number | string | null
  employee: { first_name: string | null; last_name: string | null } | null
}

interface ChainPaymentRow {
  id: string
  salary_run_id: string
  employee_id: string
  status: PaymentOrderStatus
  amount: number | string
  outcome_unknown_at: string | null
  created_at: string
}

interface AnswerRow {
  payment_order_id: string | null
  detail: { salary_run_id?: string; employee_id?: string; amount?: number | string } | null
  occurred_at: string
}

/** The newest answer given on the correction about each payment, or employee, from rows read newest first. One given on another correction was not about this one. */
function newestAnswers(rows: readonly AnswerRow[], correctionId: string, about: (row: AnswerRow) => string | null | undefined): Map<string, SaidPaid> {
  const said = new Map<string, SaidPaid>()
  for (const row of rows) {
    const key = about(row)
    if (key && row.detail?.salary_run_id === correctionId && !said.has(key)) said.set(key, { amount: roundOre(Number(row.detail.amount)), at: row.occurred_at })
  }
  return said
}

/** What has been said on the correction of each employee no payment had ended for: the answer is of them, not of a payment. */
async function readEmployeeAnswers(supabase: SupabaseDataClient, companyId: string, correctionId: string): Promise<Map<string, SaidPaid>> {
  const newestFirst = await fetchAllRows<AnswerRow>(({ from, to }) =>
    supabase
      .from('payment_order_events')
      .select('payment_order_id, detail, occurred_at')
      .eq('company_id', companyId)
      .is('payment_order_id', null)
      .eq('event_type', 'earlier_pay_answered')
      .eq('detail->>salary_run_id', correctionId)
      .order('occurred_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to),
  )
  return newestAnswers(newestFirst, correctionId, ({ detail }) => detail?.employee_id)
}

/**
 * The bank payment that speaks for each pay of the chain, by run and
 * employee: the one that paid it or still may (there is at most one), else the
 * newest that ended. One that ended carries what a person has said since on
 * the correction, which answer_earlier_salary_pay keeps on the payment's own
 * log.
 */
async function readChainPayments(
  supabase: SupabaseDataClient,
  companyId: string,
  correctionId: string,
  chainRunIds: readonly string[],
): Promise<Map<string, EarlierPayment>> {
  const newestFirst = await fetchAllRows<ChainPaymentRow>(
    ({ from, to }) =>
      supabase
        .from('payment_orders')
        .select('id, salary_run_id, employee_id, status, amount, outcome_unknown_at, created_at')
        .eq('company_id', companyId)
        .eq('purpose', 'salary')
        .in('salary_run_id', chainRunIds)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to) as unknown as PromiseLike<{ data: ChainPaymentRow[] | null; error: { message: string } | null }>,
  )
  const speaking = new Map<string, ChainPaymentRow>()
  for (const payment of newestFirst) {
    const pay = `${payment.salary_run_id}:${payment.employee_id}`
    const other = speaking.get(pay)
    if (!other || (hasEnded(other) && !hasEnded(payment))) speaking.set(pay, payment)
  }

  const answers = await readInSlices<AnswerRow>([...speaking.values()].filter(hasEnded).map((payment) => payment.id), async (slice) => ({
    data: await fetchAllRows<AnswerRow>(({ from, to }) =>
      supabase
        .from('payment_order_events')
        .select('payment_order_id, detail, occurred_at')
        .eq('company_id', companyId)
        .in('payment_order_id', slice)
        .eq('event_type', 'earlier_pay_answered')
        .order('occurred_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
    ),
    error: null,
  }))
  if (answers.error) throw answers.error
  const said = newestAnswers(answers.data, correctionId, ({ payment_order_id }) => payment_order_id)
  return new Map(
    [...speaking].map(([pay, { id, salary_run_id, status, amount, outcome_unknown_at, created_at }]) => [
      pay,
      {
        id,
        salary_run_id,
        status,
        amount: roundOre(Number(amount)),
        created_at,
        answer_lost: Boolean(outcome_unknown_at),
        said: said.get(id) ?? null,
      },
    ]),
  )
}

export type LoadPaidBeforeResult = { ok: true; paidBefore: CorrectionPaidBefore | null } | { ok: false; error: unknown }

/**
 * Reads what the chain a correction run replaces already paid. An ordinary
 * run (no corrects_run_id) answers null without a query, so its payment
 * paths read exactly what they read before. Every query filters by
 * company_id (the v1 and MCP doors run on a service-role client).
 */
export async function loadCorrectionPaidBefore(
  supabase: SupabaseDataClient,
  companyId: string,
  run: PayableRunRef,
): Promise<LoadPaidBeforeResult> {
  const correctsRunId = run.corrects_run_id ?? null
  if (!correctsRunId) return { ok: true, paidBefore: null }

  // In the order they are read: the corrected run first.
  const runs = new Map<string, ChainRunRow>()
  let next: string | null = correctsRunId
  while (next) {
    if (runs.has(next) || next === run.id || runs.size >= MAX_CHAIN_DEPTH) {
      return { ok: false, error: new Error(`salary run ${run.id}: the chain of corrected runs does not end`) }
    }
    const current: string = next
    const { data, error } = await supabase
      .from('salary_runs')
      .select('id, corrects_run_id, payment_file_generated_at')
      .eq('id', current)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) return { ok: false, error }
    // A corrected run that cannot be read is no reason to pay the full net:
    // refuse rather than guess.
    if (!data) return { ok: false, error: new Error(`salary run ${run.id}: corrected run ${current} not found`) }
    const read = data as unknown as ChainRunRow
    runs.set(current, read)
    next = read.corrects_run_id ?? null
  }
  const chainRunIds = [...runs.keys()]

  try {
    const [rows, payments, answers] = await Promise.all([
      fetchAllRows<ChainEmployeeRow>((range) =>
        supabase
          .from('salary_run_employees')
          .select('id, salary_run_id, employee_id, net_salary, tax_withheld, tax_withheld_override, employee:employees(first_name, last_name)')
          .in('salary_run_id', chainRunIds)
          .eq('company_id', companyId)
          .order('id')
          .range(range.from, range.to) as unknown as PromiseLike<{ data: ChainEmployeeRow[] | null; error: { message: string } | null }>,
      ),
      readChainPayments(supabase, companyId, run.id, chainRunIds),
      readEmployeeAnswers(supabase, companyId, run.id),
    ])
    const rosterOf = (runId: string): EarlierPayRow[] =>
      rows
        .filter((row) => row.salary_run_id === runId)
        .map((row) => ({
          employee_id: row.employee_id,
          net_salary: Number(row.net_salary),
          tax_withheld: Number(row.tax_withheld),
          tax_withheld_override: row.tax_withheld_override === null ? null : Number(row.tax_withheld_override),
          name: `${row.employee?.first_name ?? ''} ${row.employee?.last_name ?? ''}`.trim(),
          payment: payments.get(`${runId}:${row.employee_id}`) ?? null,
          file_made_at: runs.get(runId)!.payment_file_generated_at,
        }))
    return { ok: true, paidBefore: { correctsRunId, chainRunIds, ...paidBeforeFromChain(chainRunIds.map(rosterOf), answers) } }
  } catch (error) {
    return { ok: false, error }
  }
}

/** Why a correction is not paid while an earlier pay is not known (earlierPayUnknown), for the dashboard's legacy `{ error }` envelope. */
export const EARLIER_PAY_UNKNOWN_SV =
  'Det går inte att se hur mycket av lönen på den tidigare körningen som är betalt. Svara på rättelsens sida, så betalas rätt belopp.'

/** Why no payment file is made as before once an answer has come after the last one, for the same envelope. */
export const ANSWERED_SINCE_FILE_SV =
  'Svaret om den tidigare lönen har ändrats sedan betalfilen skapades. Har den filen godkänts i banken, betala resten i internetbanken. Annars kan du skapa en ny version av filen i formatet ISO 20022 (pain.001).'

/** A correction that raises nobody's net: nothing for a payment to pay. */
export const CORRECTION_NOTHING_TO_PAY_SV = 'Rättelsen ger ingen skillnad att betala ut jämfört med den tidigare körningen.'

/** The muted line a correction's payment shows (dialog, file panel): Swedish for the file warnings. */
export const CORRECTION_DIFFERENCE_ONLY_SV = 'Rättelse: det som redan är betalt på den tidigare körningen är borträknat.'

/**
 * The Swedish sentences naming the earlier payments the bank has not carried
 * out, which the correction counts as paid, for the payment file warnings (v1,
 * MCP): those still on their way, and those the bank never answered about.
 */
export function openEarlierPaySentencesSv(open: ReadonlyArray<OpenEarlierPay>, formatAmount: (amount: number) => string): string[] {
  const listOf = (pays: ReadonlyArray<OpenEarlierPay>) => pays.map((o) => `${o.name || o.employee_id} (${formatAmount(o.amount)})`).join(', ')
  const onTheirWay = open.filter((o) => !o.answer_lost)
  const lost = open.filter((o) => o.answer_lost)
  const sentences: string[] = []
  if (onTheirWay.length > 0) {
    const said =
      onTheirWay.length === 1
        ? `Den tidigare körningens betalning till ${listOf(onTheirWay)} är inte genomförd än. Rättelsen räknar med den`
        : `Den tidigare körningens betalningar till ${listOf(onTheirWay)} är inte genomförda än. Rättelsen räknar med dem`
    sentences.push(`${said} och betalar bara skillnaden. Ska rättelsen betala hela lönen, avbryt den tidigare betalningen först.`)
  }
  if (lost.length > 0) {
    const said =
      lost.length === 1
        ? `Banken svarade aldrig på om den tidigare körningens betalning till ${listOf(lost)} kom fram. Finns den inte i internetbanken, välj Hantera under Betalningar. Rättelsen räknar med den tills dess`
        : `Banken svarade aldrig på om den tidigare körningens betalningar till ${listOf(lost)} kom fram. Finns de inte i internetbanken, välj Hantera under Betalningar. Rättelsen räknar med dem tills dess`
    sentences.push(`${said} och betalar bara skillnaden.`)
  }
  return sentences
}

/**
 * The one Swedish sentence naming every overpaid employee and amount, for
 * the payment file warnings (v1, MCP). It makes no claim about deducting the
 * amount from a later salary: that is the person's to handle.
 */
export function overpaidSentenceSv(overpaid: ReadonlyArray<OverpaidEmployee>, formatAmount: (amount: number) => string): string | null {
  if (overpaid.length === 0) return null
  const list = overpaid.map((o) => `${o.name || o.employee_id} (${formatAmount(o.amount)})`).join(', ')
  return `Enligt rättelsen har ${list} fått för mycket utbetalt; det ingår inte i betalningen och dras inte av automatiskt, så hantera det separat.`
}
