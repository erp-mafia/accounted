import type { SupabaseClient } from '@supabase/supabase-js'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { isCustomerReceivableAccount } from '@/lib/bookkeeping/customer-receivable-lines'
import { wholeKronaOre } from '@/lib/bookkeeping/invoice-rounding'
import { readLiveVoucherLines, type LiveVoucherLine } from '@/lib/bookkeeping/live-voucher-lines'
import { oreSettlementResidual } from '@/lib/bookkeeping/ore-rounding'
import { isBasCostAccount, isBasRevenueAccount } from '@/lib/bookkeeping/result-account-ranges'
import { dbError } from '@/lib/errors/db-error'
import { ORE_ROUNDING_ACCOUNT, equalOre, roundOre, sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { bookingVatRole } from '@/lib/vat/moms-box-mapping'

/**
 * What the customer has paid on an invoice: ONE definition for the PDF
 * ("Betald", "Betalt"), the betalningsbekräftelse and the invoice page.
 *
 * `paid_amount` and `invoice_payments.amount` are the reskontra's figures:
 * what the payments took off the invoice, to the öre. An invoice of 687,50 kr
 * asks for 688 kr, the customer pays 688 kr, and the reskontra says 687,50.
 * The other 0,50 is öresavrundning, and the payment's verifikat says that it
 * came in. So what was paid is the reskontra's figure plus the öre each
 * payment's verifikat holds beside it (oreBesideAmount). Read from the books, never
 * from what the invoice asks for: a customer who paid 687,50 has paid 687,50.
 *
 * Browser-safe: the invoice page reads with the browser client.
 */

const debit = (line: LiveVoucherLine) => Number(line.debit_amount) || 0
const credit = (line: LiveVoucherLine) => Number(line.credit_amount) || 0

/**
 * Where the sale is: revenue (3740 is one), its moms, and the claim on the
 * customer, or on Skatteverket for ROT/RUT. Ingående moms is a fee's.
 */
const isSaleLine = ({ account_number: account }: LiveVoucherLine) =>
  isBasRevenueAccount(account) ||
  isCustomerReceivableAccount(account) ||
  !['not_vat', 'input'].includes(bookingVatRole(account))

/** Less than a krona apart, and not the same. */
const onlyOreApart = (a: number, b: number) => oreSettlementResidual(a, b) !== 0

/** What the readings that count say, or null when none does or two say different things. A reading of 0 always counts. */
function onlyReading(readings: readonly number[], counts: (ore: number) => boolean): number | null {
  const said = new Set(readings.filter((ore) => ore === 0 || counts(ore)))
  return said.size === 1 ? [...said][0]! : null
}

/** Whether some of these add up to nothing: the sum of them all is then the same without those. */
function someCancel(ore: readonly number[]): boolean {
  // Every sum the öre up can make, and every one the öre down can: a bit for each, so that 499 payments cost nothing.
  const sums = (way: 1 | -1) =>
    ore
      .map((one) => Math.round(one * way * 100))
      .filter((one) => one > 0)
      .reduce((made, one) => made | (made << BigInt(one)), BigInt(1))
  return (sums(1) & sums(-1)) !== BigInt(1)
}

/**
 * The öre a payment's verifikat holds beside the amount the payment took off
 * the invoice: 0,50 when 688 kr paid 687,50 kr, -0,40 when 1 000 kr paid
 * 1 000,40 kr, 0 when the amount itself was paid.
 *
 *   Dr 1930 688 / Cr 1510 688                       the issue verifikat has the öre   0,50
 *   Dr 1930 688 / Cr 1510 687,50 / Cr 3740 0,50     the payment has them              0,50
 *   Dr 1930 688 / Cr 3001, 2611 / Cr 3740 0,50      kontantmetoden                    0,50
 *   Dr 1930 687,50 / Dr 3740 0,50 / Cr 1510 688     the exact amount was paid         0
 *
 * Not what 3740 holds of the invoice's öresavrundning, which a credit note
 * takes back (ledger-carried-sek.ts): that is -0,50 in the last of these.
 *
 * It is what came in, less the amounts of the payments booked on the verifikat
 * (`onVoucher`, this one's with them). What came in is what the verifikat
 * debits beside the sale: the bank, and a fee the bank kept. 3740 alone does
 * not say it: the invoice's own öre and a row of the invoice can stand there.
 *
 * It counts when it makes whole kronor of the amount, or when 3740 holds just
 * that. A krona or more is an advance, a fee or another payment, unless it was
 * put on 3740 (a small overpayment). Where neither says it, the öre of the
 * whole invoice count (`invoiceOre`): a credit note of some rows and a part
 * payment take exact amounts, and the invoice's öre stay for whatever settles
 * the rest (creditedOreRounding). 2 005,51 kr asked for as 2 006, with 373,13
 * credited, is paid with 1 632,87. Several payments on one verifikat have
 * only their sum to go by: each was paid in whole kronor when the sum says so
 * and would not say it if one of them had been paid to the öre. Whatever the
 * verifikat leaves open is 0: the reskontra's figure then stands
 * (settledOreBesideAmount tells the two apart).
 *
 * A refund of a credit note is a payment below zero, and what it says is what
 * left the bank. It need not be whole kronor: -0,25 when 700,07 kr was paid
 * back for a credit of 699,82 kr, the last part of an invoice of 999,75 kr
 * asked for as 1 000 kr (credited_ore_rounding).
 */
export function oreBesideAmount(
  amount: number,
  onVoucher: readonly number[],
  lines: readonly LiveVoucherLine[],
  invoiceOre?: number,
): number {
  return settledOreBesideAmount(amount, onVoucher, lines, invoiceOre) ?? 0
}

/**
 * oreBesideAmount, with null for what the verifikat leaves open: 2 000 kr for
 * 999,75 and 1 000,25 is each in whole kronor or each to the öre, and the
 * verifikat does not say which.
 */
function settledOreBesideAmount(
  amount: number,
  onVoucher: readonly number[],
  lines: readonly LiveVoucherLine[],
  invoiceOre = 0,
): number | null {
  const beside = lines.filter((line) => !isSaleLine(line))
  const received = sumOre(beside.map(debit))
  // What it credits there is an advance the customer left (2420), a fee drawn
  // from the same account, or with kontantmetoden a row of the invoice itself:
  // read with it, and less it.
  const readings = [received, received - sumOre(beside.map(credit))].map((came) => roundOre(came - sumOre(onVoucher)))
  const rounded = sumOre(
    lines.filter((line) => line.account_number === ORE_ROUNDING_ACCOUNT).map((line) => credit(line) - debit(line)),
  )
  if (onVoucher.length > 1) {
    const whole = onVoucher.map(wholeKronaOre)
    const all = onlyReading(readings, (ore) => equalOre(ore, sumOre(whole)))
    if (all === null || someCancel(whole)) return null
    return all === 0 ? 0 : wholeKronaOre(amount)
  }
  if (amount < 0) {
    const ore = readings[1]
    return onlyOreApart(ore, 0) || onlyOreApart(ore, rounded) || equalOre(ore, rounded) ? ore : 0
  }
  const ofPayment = (ore: number) =>
    equalOre(ore, rounded) ||
    (Number.isInteger(roundOre(amount + ore)) && (onlyOreApart(ore, 0) || onlyOreApart(ore, rounded)))
  return (
    onlyReading(readings, ofPayment) ??
    onlyReading(readings, (ore) => ofPayment(ore) || equalOre(ore, invoiceOre))
  )
}

interface PaymentRow {
  id: string
  invoice_id: string
  amount: number
  currency: string | null
  journal_entry_id: string | null
  invoice: { total: number | string | null } | null
}

/**
 * A payment of an invoice whose verifikat could be read: its öre
 * (settledOreBesideAmount), and whether what came in, if anything, is money on
 * one account, with no cost and no second account a fee can stand on.
 */
interface ReadPayment {
  id: string
  amount: number
  ore: number | null
  moneyOnly: boolean
}

/**
 * The payments of an invoice whose verifikat says what came in, and how many
 * payments it has in all. A payment in another currency or without a
 * verifikat, and one whose verifikat is not live, cannot be read. Throws on a
 * read error.
 */
async function readPayments(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  invoiceId: string,
): Promise<{ count: number; read: ReadPayment[] }> {
  const { data: own, error } = await supabase
    .from('invoice_payments')
    .select('journal_entry_id')
    .eq('company_id', companyId)
    .eq('invoice_id', invoiceId)
  if (error) throw dbError(error, 'invoice payments')
  const count = own?.length ?? 0
  const vouchers = [...new Set((own ?? []).flatMap((p): string[] => p.journal_entry_id ?? []))]
  if (vouchers.length === 0) return { count, read: [] }
  const [booked, ...lines] = await Promise.all([
    // Every payment on those verifikat: other invoices' too.
    fetchAllRows<PaymentRow>(({ from, to }) =>
      supabase
        .from('invoice_payments')
        .select('id, invoice_id, amount, currency, journal_entry_id, invoice:invoices(total)')
        .eq('company_id', companyId)
        .in('journal_entry_id', vouchers)
        .order('id')
        // An invoice_id names one invoice, which the untyped client types as a list.
        .range(from, to) as unknown as PromiseLike<{ data: PaymentRow[] | null; error: { message: string } | null }>,
    ),
    ...vouchers.map((voucher) => readLiveVoucherLines(supabase, companyId, voucher, 'payment verifikat')),
  ])
  const read = vouchers.flatMap((voucher, i): ReadPayment[] => {
    const live = lines[i]
    const onVoucher = booked.filter((p) => p.journal_entry_id === voucher)
    if (!live || !onVoucher.every((p) => isKronorCurrency(p.currency))) return []
    const amounts = onVoucher.map((p) => Number(p.amount))
    const cameIn = new Set(
      live
        .filter((line) => !isSaleLine(line) && line.account_number !== ORE_ROUNDING_ACCOUNT && debit(line) > 0)
        .map((line) => line.account_number),
    )
    const moneyOnly = cameIn.size <= 1 && ![...cameIn].some(isBasCostAccount)
    return onVoucher
      .filter((p) => p.invoice_id === invoiceId)
      .map((p) => ({
        id: p.id,
        amount: Number(p.amount),
        ore: settledOreBesideAmount(Number(p.amount), amounts, live, wholeKronaOre(Number(p.invoice?.total ?? 0))),
        moneyOnly,
      }))
  })
  return { count, read }
}

/**
 * The öre of an invoice's payments (oreBesideAmount), by payment id. A payment
 * that cannot be read (readPayments) is not in the map. Throws on a read
 * error: the caller says what it states then.
 */
export async function fetchPaymentOre(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  invoiceId: string,
): Promise<Map<string, number>> {
  return new Map((await readPayments(supabase, companyId, invoiceId)).read.map((p) => [p.id, p.ore ?? 0]))
}

/**
 * The öre paid beside the total of an invoice paid in full, or null when the
 * books do not settle it: a payment that cannot be read, or whose verifikat
 * leaves its öre open (settledOreBesideAmount), none at all (paid before
 * Accounted), payments that are not the total (a loss written off), or a cost
 * or a second account on a payment's verifikat. A provider that kept a fee of 15 kr out of
 * 1 000 paid for 999,75 is booked as 985 and a fee of 14,75: the same rows as
 * a fee of 14,75 out of 999,75. Throws on a read error.
 */
export async function readOrePaidInFull(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  invoice: { id: string; total: number },
): Promise<number | null> {
  const { count, read } = await readPayments(supabase, companyId, invoice.id)
  if (count === 0 || read.length !== count) return null
  if (!equalOre(sumOre(read.map((p) => p.amount)), Number(invoice.total))) return null
  const ore = read.flatMap((p) => (p.ore === null || !p.moneyOnly ? [] : p.ore))
  return ore.length === count ? sumOre(ore) : null
}

/** The invoice's side of the figure. `payment_ore` is the sum of its payments' öre (fetchPaymentOre). */
export interface PaidInvoiceShape {
  status?: string | null
  paid_amount?: number | null
  payment_ore?: number | null
}

/**
 * What the customer has paid, as every document and page states it: the
 * reskontra's `paid_amount` and the payments' öre. `toPay` ("Att betala") only
 * stands in for a row marked paid before `paid_amount` was recorded.
 */
export function paidByCustomer(invoice: PaidInvoiceShape, toPay: number): number {
  if (invoice.paid_amount == null) return invoice.status === 'paid' ? toPay : 0
  return roundOre(invoice.paid_amount + (invoice.payment_ore ?? 0))
}

/** Whether a document states what was paid: a faktura that is paid or part paid. */
export function statesPaid(invoice: {
  status?: string | null
  document_type?: string | null
  credited_invoice_id?: string | null
  total?: number | null
}): boolean {
  return (
    (invoice.status === 'paid' || invoice.status === 'partially_paid') &&
    (invoice.document_type || 'invoice') === 'invoice' &&
    !isCreditNoteDocument(invoice)
  )
}

/**
 * The invoice with its `payment_ore` read, for a document that states what was
 * paid. One that does not (statesPaid) costs no read, and one that has it
 * already keeps it, so the betalningsbekräftelse and the PDF attached to it
 * state one figure. Throws on a read error.
 */
export async function withPaymentOre<T extends PaidInvoiceShape & Parameters<typeof statesPaid>[0] & { id: string }>(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  invoice: T,
): Promise<T & { payment_ore: number }> {
  const known = invoice.payment_ore
  if (known != null) return { ...invoice, payment_ore: known }
  if (!statesPaid(invoice)) return { ...invoice, payment_ore: 0 }
  return { ...invoice, payment_ore: sumOre([...(await fetchPaymentOre(supabase, companyId, invoice.id)).values()]) }
}
