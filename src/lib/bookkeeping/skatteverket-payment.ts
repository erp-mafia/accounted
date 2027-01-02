import { luhnValidate } from '@/lib/bankgiro/luhn'
import type { Transaction } from '@/types'

/** Skatteverket's bankgiro for the skattekonto, digits only. */
const SKATTEKONTO_BANKGIRO_DIGITS = '50501055'

const SKATTEVERKET_NAME = /(^|[^\p{L}])skatteverket([^\p{L}]|$)/iu

/** "SKV: Bg-bet. via internet": the bank's short name for Skatteverket, first on the line. */
const SKV_PREFIX = /^\s*skv(\s|:|$)/i

/** "BG 5050-1055", "BG 0000050501055": the bank pads the bankgiro with zeros. */
const SKATTEKONTO_BANKGIRO = /\b(?:bg|bankgiro)\s*0*5050-?1055\b/i

/**
 * Whether a bankgiro is the skattekonto's, 5050-1055, in any form a bank or
 * a reading writes it ("5050-1055", "50501055", "0000050501055"): money paid
 * there lands on a skattekonto, never with a supplier.
 */
export function isSkattekontoBankgiro(giro: string | null | undefined): boolean {
  return (giro ?? '').replace(/\D/g, '').replace(/^0+/, '') === SKATTEKONTO_BANKGIRO_DIGITS
}

/** Whether a text names Skatteverket as a word ("Skatteverket", "SKATTEVERKET MALMÖ"), not inside another word. */
export function namesSkatteverket(text: string | null | undefined): boolean {
  return !!text && SKATTEVERKET_NAME.test(text)
}

const TEXT_COLUMNS = ['merchant_name', 'original_description', 'description'] as const

type PaymentRow = Pick<Transaction, 'amount' | (typeof TEXT_COLUMNS)[number]> & Partial<Pick<Transaction, 'counterparty_account'>>

function textsOf(tx: PaymentRow): string[] {
  return TEXT_COLUMNS.map((column) => tx[column]).filter((s): s is string => typeof s === 'string' && s.length > 0)
}

/** The numbers a text holds, each whole: an OCR inside a longer number is another number. */
function numbersIn(text: string): string[] {
  return text.match(/\d+/g) ?? []
}

/**
 * An OCR to a skattekonto has thirteen digits: the payer's number in twelve,
 * then a check digit (Skatteverket, SKV 408). A leading zero is a bankgiro the
 * bank padded ("BG 0000050516905"), whose own check digit holds just as well.
 */
const LIKE_A_SKATTEKONTO_OCR = /^[1-9]\d{12}$/

/** Whether a number, digits only, could be the OCR of a skattekonto: its shape and its check digit. */
export function likeSkattekontoOcr(digits: string): boolean {
  return LIKE_A_SKATTEKONTO_OCR.test(digits) && luhnValidate(digits)
}

/**
 * isSkatteverketPayment as a filter on `transactions` (PostgREST `.or()`), wide
 * on purpose: every row the function accepts passes it, and some others do. So
 * a read brings home the rows worth asking about, and the function decides.
 */
export function mayPaySkatteverket(ownOcr: string | null): string {
  return [
    ...TEXT_COLUMNS.flatMap((column) => [
      `${column}.ilike.*skatteverket*`,
      `${column}.ilike.*skv*`,
      `${column}.ilike.*5050*1055*`,
      ...(ownOcr ? [`${column}.ilike.*${ownOcr}*`] : []),
    ]),
    // Digits only, whatever stands between them (isSkattekontoBankgiro).
    'counterparty_account.ilike.*5*0*5*0*1*0*5*5*',
  ].join(',')
}

/**
 * Whether only the company's own OCR can say if a bank line pays Skatteverket:
 * money out that nothing else on the row names, with a number in its text that
 * could be an OCR to a skattekonto. Such a number may as well be a supplier's
 * reference, so the company's own is read for it
 * (ownSkattekontoOcrFor, lib/bookkeeping/own-skattekonto-ocr.ts).
 */
export function mayCarrySkattekontoOcr(tx: PaymentRow): boolean {
  return (
    Number(tx.amount) < 0 &&
    textsOf(tx).some((s) => numbersIn(s).some(likeSkattekontoOcr)) &&
    !isSkatteverketPayment(tx, null)
  )
}

/** Whether a row's text holds a number that could be an OCR to a skattekonto, on money out. */
export function carriesSkattekontoOcrNumber(tx: PaymentRow): boolean {
  return Number(tx.amount) < 0 && textsOf(tx).some((s) => numbersIn(s).some(likeSkattekontoOcr))
}

/**
 * Whether a bank line is proven to pay the company's OWN skattekonto: money
 * out to the bankgiro 5050-1055, as the bank names the receiver, with the
 * company's own OCR in its text. Narrower than isSkatteverketPayment on
 * purpose. The name or the bankgiro alone may as well pay someone else's
 * skattekonto (the owner's own tax, another company's). And an OCR in free
 * text proves nothing about where the money went: a row without the receiver
 * on it may name another one in words.
 */
export function paysOwnSkattekonto(tx: PaymentRow, ownOcr: string | null): boolean {
  if (!(Number(tx.amount) < 0) || ownOcr === null) return false
  if (!isSkattekontoBankgiro(tx.counterparty_account)) return false
  return textsOf(tx).some((s) => numbersIn(s).includes(ownOcr))
}

/**
 * Whether a bank line pays Skatteverket: money out, named Skatteverket ("SKATTEVERKET",
 * "SKV:"), sent to the skattekonto's bankgiro 5050-1055 (the number every
 * skattekonto payment goes to, see api/payments/orders/skattekonto), or with
 * the OCR of the company's own skattekonto in its text (`ownOcr`, from
 * ownSkattekontoOcrFor; null when no row needs it or the company has none).
 * Another taxpayer's OCR says nothing: only the company's own is known to be
 * one, and not a supplier's reference that looks the same. The bank's separate
 * `reference` field is not read, only the texts a person sees on the row.
 *
 * Such a payment moves money to the company's skattekonto and nothing else: it
 * is not earmarked for a tax (SFL 62 kap. 11 §), so the bank line is booked
 * against the skattekonto account and the liabilities it pays (2510, 2650,
 * 2710, 2731) are cleared from the skattekontoutdrag. It never carries moms.
 * See the swedish-daily-bookkeeping skill, references/skattekonto-and-owner.md
 * §1.1 ("the bank line only ever touches 1630").
 *
 * Money in from Skatteverket is left out on purpose: a ROT/RUT payout lands in
 * the bank and settles a receivable or, under kontantmetoden, a sale.
 */
export function isSkatteverketPayment(tx: PaymentRow, ownOcr: string | null): boolean {
  if (!(Number(tx.amount) < 0)) return false
  const texts = textsOf(tx)
  if (texts.some((s) => namesSkatteverket(s) || SKV_PREFIX.test(s) || SKATTEKONTO_BANKGIRO.test(s))) return true
  if (isSkattekontoBankgiro(tx.counterparty_account)) return true
  return ownOcr !== null && texts.some((s) => numbersIn(s).includes(ownOcr))
}
