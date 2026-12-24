import type { SupabaseClient } from '@supabase/supabase-js'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { lineBalance, type BalanceLine } from '@/lib/bookkeeping/line-balance'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { dbError } from '@/lib/errors/db-error'
import { equalOre } from '@/lib/money'

/**
 * The same payment, sent again.
 *
 * A payment is booked in full and only its answer is lost on the way back, so
 * the person, or the API caller, sends it once more. An invoice that is paid
 * refuses that by itself. One that is paid in part took the second payment as
 * readily as the first, and the money left the bank account twice in the
 * books, where only a storno takes it back (BFL 5 kap 5 §).
 *
 * So the books are asked before a stated amount is booked on an invoice by
 * hand: does it hold a payment of this amount on this date already, on a
 * verifikat that stands? Two such payments can both be real, which makes it a
 * question and not a refusal. The answer is the verifikat of the payment the
 * caller has seen; `force` is the answer to another question, a bank row that
 * may be this payment. Of several, the newest is the one asked about: when the
 * second payment's own answer is lost, the request still names the first.
 *
 * A payment of all that is left states no amount and is not asked about: it
 * settles the invoice, which then refuses the next one.
 */

/** A payment the invoice holds, as the person is shown it. */
export type RecordedPayment = {
  journal_entry_id: string
  voucher: string
  payment_date: string
  /** In the invoice's currency, without a sign: a refund's row is negative. */
  amount: number
  currency: string
  /** When it was registered. */
  recorded_at: string
}

export interface SamePaymentRefusal {
  code: 'PAYMENT_ALREADY_RECORDED'
  details: RecordedPayment & { invoice_id: string }
}

interface PaymentRow {
  amount: number | string | null
  created_at: string
  journal_entry: {
    id: string
    status: string
    voucher_series: string | null
    voucher_number: number | null
    /** Read on a customer invoice only: a supplier payment states its amount. */
    lines?: BalanceLine[]
  } | null
}

/** The payments registered on the invoice for that date, the newest first. */
async function readPayments(
  supabase: SupabaseClient,
  companyId: string,
  side: 'customer' | 'supplier',
  invoiceId: string,
  paymentDate: string,
): Promise<PaymentRow[]> {
  const { data, error } =
    side === 'supplier'
      ? await supabase
          .from('supplier_invoice_payments')
          .select('amount, created_at, journal_entry:journal_entries!journal_entry_id(id, status, voucher_series, voucher_number)')
          .eq('company_id', companyId)
          .eq('supplier_invoice_id', invoiceId)
          .eq('payment_date', paymentDate)
          .order('created_at', { ascending: false })
      : await supabase
          .from('invoice_payments')
          .select(
            'amount, created_at, journal_entry:journal_entries!journal_entry_id(id, status, voucher_series, voucher_number, lines:journal_entry_lines(debit_amount))',
          )
          .eq('company_id', companyId)
          .eq('invoice_id', invoiceId)
          .eq('payment_date', paymentDate)
          .order('created_at', { ascending: false })
  if (error) throw dbError(error, 'payments the invoice holds')
  return (data ?? []) as unknown as PaymentRow[]
}

/**
 * Whether the payment may be booked. `beside` is the recorded payment the
 * caller named and books another one next to, for the behandlingshistorik
 * (recordSamePaymentOverride); null when there is none.
 *
 * Throws when the payments cannot be read: that is not "none".
 */
export async function askSamePayment(
  supabase: SupabaseClient,
  companyId: string,
  payment: {
    side: 'customer' | 'supplier'
    invoiceId: string
    currency: string | null | undefined
    /** In the invoice's currency. */
    amount: number
    paymentDate: string
    /** The rows a customer's payment is stated as, in kronor whatever the invoice's currency. */
    lines?: BalanceLine[]
  },
  /** The verifikat of the payment the caller has seen (expected_journal_entry_id). */
  seen: string | null | undefined,
): Promise<{ ok: true; beside: RecordedPayment | null } | ({ ok: false } & SamePaymentRefusal)> {
  const { side, invoiceId, currency, amount, paymentDate, lines } = payment
  // On an invoice in another currency `amount` is read off the rows through
  // what 1510 carries (paidOfClearedSek), and the first payment moved that: the
  // same rows can come out as another amount. Their kronor cannot.
  const statedSek = lines && !isKronorCurrency(currency) ? lineBalance(lines).totalDebit : null
  const isSame = (row: PaymentRow) =>
    statedSek === null
      ? equalOre(Math.abs(Number(row.amount)), amount)
      : equalOre(lineBalance(row.journal_entry?.lines ?? []).totalDebit, statedSek)
  const rows = await readPayments(supabase, companyId, side, invoiceId, paymentDate)
  // A row on a reversed verifikat is no money.
  const same = rows.find((row) => row.journal_entry?.status === 'posted' && isSame(row))
  if (!same?.journal_entry) return { ok: true, beside: null }

  const recorded: RecordedPayment = {
    journal_entry_id: same.journal_entry.id,
    voucher: formatVoucher(same.journal_entry),
    payment_date: paymentDate,
    amount: Math.abs(Number(same.amount)),
    currency: currency || 'SEK',
    recorded_at: same.created_at,
  }
  if (seen === recorded.journal_entry_id) return { ok: true, beside: recorded }
  return {
    ok: false,
    code: 'PAYMENT_ALREADY_RECORDED',
    details: { ...recorded, invoice_id: invoiceId },
  }
}
