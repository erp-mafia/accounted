/**
 * Which payments to the skattekonto look made already, said before anyone signs
 * them.
 *
 * A tax payment waits for its BankID until a person signs or cancels it. Paid
 * in the online bank meanwhile, nothing takes it away: it has no invoice whose
 * open amount says stop. Signed then, the tax is paid twice.
 *
 * Said, never refused, as of a salary (salary-looks-paid.ts) and a supplier
 * invoice (supplier-looks-paid.ts): only the person knows. And only when the
 * bank row is of exactly the amount and carries the payment's own OCR number,
 * which names the skattekonto it was paid to. A bank that prints no OCR on the
 * row gives no warning here: an equal amount alone may be anybody's.
 */
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { previousBankDayIso } from '@/lib/payments/bank-days'
import { createLogger } from '@/lib/logger'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { debitCarriesReference } from './debit-match'
import type { PaymentOrderRow } from './types'
import { daysApart, ordersOfAmounts, rowsOfAmounts, sameAmount, sameCurrency, withoutPaymentsDebits, type BankRow } from './unclaimed-debits'

const log = createLogger('skattekonto-looks-paid')

/** A bank row that says a tax payment is made already: of exactly its amount, with its OCR number, on `date`. */
export interface SkattekontoPaidSign {
  code: 'same_ocr_bank_row'
  date: string
}

/** A payment as the check reads it. One of another purpose is passed over. */
export type SkattekontoPayment = Pick<PaymentOrderRow, 'id' | 'purpose' | 'reference_type' | 'reference' | 'requested_execution_date'> & {
  amount: number | string
}

/** One asked about, with the day it was made for (daysMovedFrom). */
type Asked = Pick<SkattekontoPayment, 'id' | 'reference' | 'amount'> & {
  day: string
  /** A row counts from here on, where that is before DAYS_BEFORE_ITS_DAY. */
  from?: string | null
}

/** An amount of a payment about to be made. */
export interface SkattekontoAmountAsked {
  amount: number
  /**
   * For a momsdeklaration, the first day it may have been paid (its paid_from):
   * it is often paid when it is filed, weeks before its due date, and another
   * period's is seldom of the same sum. Never for an AGI: the month before's, often of
   * the same sum, is paid after this one's paid_from.
   */
  from?: string | null
}

/** An amount of a payment not made yet that a bank row says is paid already. */
export interface SkattekontoAmountPaid {
  amount: number
  signs: SkattekontoPaidSign[]
}

/**
 * How long before its own day a payment may have been made another way: half a
 * month. The preliminary tax is the same sum to the same OCR number every
 * month, and a row further back is the month before's. There is no last day: a
 * payment still unsigned long after its day has probably been made since.
 */
const DAYS_BEFORE_ITS_DAY = 14

/**
 * What speaks for each tax payment having been made already, by payment id;
 * only the payments something speaks for are in the answer. Without a tax
 * payment nothing is read. Never throws: a table that cannot be read costs the
 * line, never the payment.
 */
export async function skattekontoPaymentsLookingPaid(
  supabase: SupabaseDataClient,
  companyId: string,
  payments: readonly SkattekontoPayment[],
): Promise<ReadonlyMap<string, SkattekontoPaidSign[]>> {
  try {
    return await readLookingPaid(supabase, companyId, payments)
  } catch (err) {
    log.warn('tax payments that look made not read: none is named', { companyId, reason: (err as { message?: string })?.message })
    return new Map()
  }
}

/**
 * The same for a payment about to be made (prepare-skattekonto.ts), which is
 * signed in the dialog that makes it: each of `amounts` a bank row says is paid
 * already. The day it is for is the day it goes out, or the banking day before
 * `dueDate` when it goes out later than that. Never throws, as above.
 */
export async function skattekontoAmountsLookingPaid(
  supabase: SupabaseDataClient,
  companyId: string,
  payment: { amounts: readonly SkattekontoAmountAsked[]; reference: string; executionDate: string; dueDate: string | null },
): Promise<SkattekontoAmountPaid[]> {
  const dueDay = payment.dueDate === null ? payment.executionDate : previousBankDayIso(payment.dueDate)
  const day = dueDay < payment.executionDate ? dueDay : payment.executionDate
  // One amount asked about twice is one question, from the earlier of its days.
  const asked = new Map<number, Asked>()
  for (const { amount: unrounded, from = null } of payment.amounts) {
    const amount = roundOre(unrounded)
    const known = asked.get(amount)?.from
    asked.set(amount, { id: String(amount), reference: payment.reference, amount, day, from: known && (!from || known < from) ? known : from })
  }
  try {
    const signs = await signsOf(supabase, companyId, [...asked.values()])
    return [...asked.keys()].flatMap((amount) => {
      const said = signs.get(String(amount))
      return said ? [{ amount, signs: said }] : []
    })
  } catch (err) {
    log.warn('bank rows of a new tax payment not read: none is named', { companyId, reason: (err as { message?: string })?.message })
    return []
  }
}

async function readLookingPaid(supabase: SupabaseDataClient, companyId: string, payments: readonly SkattekontoPayment[]): Promise<Map<string, SkattekontoPaidSign[]>> {
  const taxes = payments.filter((payment) => payment.purpose === 'skattekonto' && payment.reference_type === 'ocr')
  if (taxes.length === 0) return new Map()

  const movedFrom = await daysMovedFrom(supabase, companyId, taxes)
  return signsOf(supabase, companyId, taxes.map((payment): Asked => ({ ...payment, day: movedFrom.get(payment.id) ?? payment.requested_execution_date })))
}

async function signsOf(supabase: SupabaseDataClient, companyId: string, asked: readonly Asked[]): Promise<Map<string, SkattekontoPaidSign[]>> {
  const answer = new Map<string, SkattekontoPaidSign[]>()
  const read = await rowsOfAmounts(supabase, companyId, -1, asked, asked.map(firstDay).sort()[0]!, todayIsoStockholm())
  const rows = read.filter((row) => !row.is_ignored)
  if (!asked.some((payment) => rows.some((row) => mayBe(row, payment)))) return answer

  const { left } = withoutPaymentsDebits(rows, await ordersOfAmounts(supabase, companyId, asked))
  // One row speaks for one payment, the nearest pair first: of two months' equal
  // payments that both wait, each has its own row, also when one was paid late.
  const pairs = asked
    .flatMap((payment) => left.filter((row) => mayBe(row, payment)).map((row) => ({ payment, row, apart: daysApart(row.date, payment.day) })))
    .sort((a, b) => a.apart - b.apart || a.row.date.localeCompare(b.row.date) || a.payment.day.localeCompare(b.payment.day))
  const spoken = new Set<string>()
  for (const { payment, row } of pairs) {
    if (answer.has(payment.id) || spoken.has(row.id)) continue
    spoken.add(row.id)
    answer.set(payment.id, [{ code: 'same_ocr_bank_row', date: row.date }])
  }
  return answer
}

/**
 * The day each payment was made for, by id, where its day has been moved on
 * since: approving and signing one whose day has passed move it to the next
 * bank day and record the day it had. The earliest one recorded is the month
 * it pays. A move that could not be recorded leaves the day it has now.
 */
async function daysMovedFrom(supabase: SupabaseDataClient, companyId: string, payments: readonly SkattekontoPayment[]): Promise<ReadonlyMap<string, string>> {
  const { data, error } = await readInSlices<{ payment_order_id: string; detail: { date_moved_from?: string } | null }>(payments.map((payment) => payment.id), (slice) =>
    supabase.from('payment_order_events').select('payment_order_id, detail').eq('company_id', companyId).eq('event_type', 'approved').in('payment_order_id', slice),
  )
  if (error) throw error
  const days = new Map<string, string>()
  for (const { payment_order_id: id, detail } of data) {
    const from = detail?.date_moved_from
    if (from && from < (days.get(id) ?? '9999-12-31')) days.set(id, from)
  }
  return days
}

function firstDay({ day, from }: Asked): string {
  const first = addDaysIso(day, -DAYS_BEFORE_ITS_DAY)
  return from && from < first ? from : first
}

/** Booked or not: a payment to Skatteverket is often booked long before the one waiting here is looked at. */
function mayBe(row: BankRow, payment: Asked): boolean {
  return (
    sameAmount(row, payment) &&
    sameCurrency(row, {}) &&
    row.date >= firstDay(payment) &&
    // The bank's own text beside the one shown, which may have been changed here.
    [row.description, row.original_description].some((description) => debitCarriesReference({ ...row, amount: Number(row.amount), description }, payment.reference))
  )
}
