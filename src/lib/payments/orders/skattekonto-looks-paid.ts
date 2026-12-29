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
import { createLogger } from '@/lib/logger'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { debitCarriesReference } from './debit-match'
import type { PaymentOrderRow } from './types'
import { daysApart, nearest, ordersOfAmounts, rowsOfAmounts, sameAmount, sameCurrency, withoutPaymentsDebits, type BankRow } from './unclaimed-debits'

const log = createLogger('skattekonto-looks-paid')

/** A bank row that says a tax payment is made already: of exactly its amount, with its OCR number, on `date`. */
export interface SkattekontoPaidSign {
  code: 'same_ocr_bank_row'
  date: string
}

/** A payment as the check reads it. One of another purpose is passed over. */
export type SkattekontoPayment = Pick<PaymentOrderRow, 'id' | 'purpose' | 'reference_type' | 'reference' | 'requested_execution_date' | 'created_at'> & {
  amount: number | string
}

/**
 * How long before its own day a payment may have been made another way: half a
 * month. The preliminary tax is the same sum to the same OCR number every
 * month, and a row further back is the month before's. A row since the payment
 * was made here counts whatever its day: approving or signing one whose day has
 * passed moves the day on. There is no last day: a payment still unsigned long
 * after its day has probably been made since.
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

async function readLookingPaid(supabase: SupabaseDataClient, companyId: string, payments: readonly SkattekontoPayment[]): Promise<Map<string, SkattekontoPaidSign[]>> {
  const answer = new Map<string, SkattekontoPaidSign[]>()
  const asked = payments.filter((payment) => payment.purpose === 'skattekonto' && payment.reference_type === 'ocr')
  if (asked.length === 0) return answer

  const read = await rowsOfAmounts(supabase, companyId, -1, asked, asked.map(firstDay).sort()[0]!, todayIsoStockholm())
  const rows = read.filter((row) => !row.is_ignored)
  if (!asked.some((payment) => rows.some((row) => mayBe(row, payment)))) return answer

  const { left } = withoutPaymentsDebits(rows, await ordersOfAmounts(supabase, companyId, asked))
  for (const payment of asked) {
    const day = payment.requested_execution_date
    // Of two months' equal payments that both wait, a row speaks for the one whose day it is nearest.
    const nearerAnother = (row: BankRow) => asked.some((other) => mayBe(row, other) && daysApart(row.date, other.requested_execution_date) < daysApart(row.date, day))
    const own = nearest(left.filter((row) => mayBe(row, payment) && !nearerAnother(row)), day)
    if (own) answer.set(payment.id, [{ code: 'same_ocr_bank_row', date: own.date }])
  }
  return answer
}

const firstDay = (payment: SkattekontoPayment): string =>
  [addDaysIso(payment.requested_execution_date, -DAYS_BEFORE_ITS_DAY), todayIsoStockholm(new Date(payment.created_at))].sort()[0]!

/** Booked or not: a payment to Skatteverket is often booked long before the one waiting here is looked at. */
function mayBe(row: BankRow, payment: SkattekontoPayment): boolean {
  return (
    sameAmount(row, payment) &&
    sameCurrency(row, {}) &&
    row.date >= firstDay(payment) &&
    // The bank's own text beside the one shown, which may have been changed here.
    [row.description, row.original_description].some((description) => debitCarriesReference({ ...row, amount: Number(row.amount), description }, payment.reference))
  )
}
