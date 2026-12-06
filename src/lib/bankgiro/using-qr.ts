/**
 * The UsingQR payment code a Swedish bank app scans to fill in a payment
 * (format specification revision 2, https://qrkod.info/): the payload and
 * the symbol, defined once for every code the app shows. The customer
 * invoice PDF prints one for the invoice it asks to be paid
 * (lib/invoices/bank-payment-qr.ts, which explains the spec's choices); the
 * payment dialogs show one for a payment the company makes itself, to a
 * supplier or to the skattekonto (lib/payments/bank-app-qr.ts).
 *
 *   - a JSON object, keys uqr (format version 1) and tp (1 = payment) first;
 *   - mandatory for tp 1: uqr, tp, nme, cid, iref, ddt, due, pt, acc;
 *   - dates as YYYYMMDD, the amount as a JSON number with a dot decimal and
 *     no insignificant digits (500.10 is 500.1, 500.00 is 500);
 *   - pt BG with the bankgiro in acc, or PG with the plusgiro: domestic
 *     payments in Sweden are made to a giro (chapter 4.1), and bank apps pay
 *     the code to a giro only;
 *   - cur left out: only kronor are paid with a code, and the spec lets a
 *     domestic payment omit it;
 *   - QR model 2, byte mode, a quiet zone of at least 4 modules.
 *
 * Character set: the spec asks for UTF-8 flagged with ECI 000026. The
 * bundled `qrcode` encoder writes byte mode but cannot write an ECI segment,
 * so every character outside printable ASCII is written as a JSON \u escape
 * instead. The bytes are then plain ASCII, which read the same in UTF-8 and
 * in ISO 8859-1 (the QR default), and any JSON parser restores "Företag AB"
 * exactly.
 *
 * Pure and isomorphic: the payment dialogs import it, and qrcode loads only
 * when a symbol is drawn.
 */
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { roundOre } from '@/lib/money'

/** UsingQR format version (key uqr). Every example in revision 2 uses 1. */
export const USINGQR_VERSION = 1

/** Quiet zone around the symbol, in modules (spec 1.2: at least 4). */
export const BANK_PAYMENT_QR_QUIET_ZONE = 4

/** The giro a code pays to: pt and acc as the spec writes them ("5050-1055", "12345-6"). */
export interface UsingQrAccount {
  pt: 'BG' | 'PG'
  acc: string
}

/** One payment as the code carries it. */
export interface UsingQrPayment {
  /** nme: the payee's name. */
  name: string | null | undefined
  /** cid: the payee's organisation number, written NNNNNN-NNNN. */
  orgNumber: string | null | undefined
  /** iref: the reference the payment carries (an OCR number or an invoice number). */
  reference: string | null | undefined
  /** idt: the invoice date, YYYY-MM-DD; optional. */
  invoiceDate?: string | null
  /** ddt: the due date, YYYY-MM-DD (a timestamp keeps its date part). */
  dueDate: string | null | undefined
  /** due: the amount in kronor. */
  amount: number
  account: UsingQrAccount
}

/** YYYY-MM-DD (optionally with a time part) to YYYYMMDD; null when it is not a date. */
function compactDate(value: string | null | undefined): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? '')
  return match ? `${match[1]}${match[2]}${match[3]}` : null
}

/** JSON with every character outside printable ASCII as a \u escape (see the module comment). */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

/**
 * The UsingQR payload for one payment, or null when a mandatory field is
 * missing or nothing is to be paid: never a code a bank app would fill in
 * wrong. Whether the payment may carry a code at all is the caller's rule.
 */
export function buildUsingQrPayload(payment: UsingQrPayment): string | null {
  const due = roundOre(payment.amount)
  if (!Number.isFinite(due) || due <= 0) return null

  const name = payment.name?.trim()
  const orgNumber = payment.orgNumber?.trim()
  const reference = payment.reference?.trim()
  const dueDate = compactDate(payment.dueDate)
  const acc = payment.account.acc.trim()
  if (!name || !orgNumber || !reference || !dueDate || !acc) return null

  const invoiceDate = compactDate(payment.invoiceDate)

  return asciiJson({
    uqr: USINGQR_VERSION,
    tp: 1,
    nme: name,
    cid: formatOrgNumberDisplay(orgNumber),
    iref: reference,
    ...(invoiceDate ? { idt: invoiceDate } : {}),
    ddt: dueDate,
    due,
    pt: payment.account.pt,
    acc,
  })
}

export interface BankPaymentQrSymbol {
  /** Side of the symbol in modules, quiet zone included. */
  size: number
  /** SVG path of the dark modules on a size x size grid (one subpath per horizontal run). */
  path: string
}

/**
 * Encode a payload as a QR symbol drawn as vector paths: model 2, byte mode
 * (spec 2.3), error correction M (the "low to medium" redundancy the
 * format's site recommends), with the 4-module quiet zone. Null when the
 * payload does not fit a QR code.
 *
 * qrcode is imported here, at render time, so a client bundle can use this
 * module's payload helpers without it.
 */
export async function bankPaymentQrSymbol(payload: string): Promise<BankPaymentQrSymbol | null> {
  const { default: QRCode } = await import('qrcode')
  let modules: { size: number; data: Uint8Array }
  try {
    modules = QRCode.create([{ mode: 'byte', data: new TextEncoder().encode(payload) }], {
      errorCorrectionLevel: 'M',
    }).modules
  } catch {
    // The only failure is a payload too long for a QR code: no symbol, and
    // the caller draws none (the answer documented above), never a wrong one.
    return null
  }
  const { size, data } = modules
  const q = BANK_PAYMENT_QR_QUIET_ZONE
  const parts: string[] = []
  for (let row = 0; row < size; row++) {
    let col = 0
    while (col < size) {
      if (!data[row * size + col]) {
        col++
        continue
      }
      const start = col
      while (col < size && data[row * size + col]) col++
      const run = col - start
      parts.push(`M${start + q} ${row + q}h${run}v1h-${run}z`)
    }
  }
  return { size: size + 2 * q, path: parts.join('') }
}
