import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { equalOre, roundOre, sumOre } from '@/lib/money'
import type { Invoice, CompanySettings } from '@/types'

/**
 * Shape accepted by getDisplayTotal. `currency` is widened to `string` so the
 * helper works for both customer (`Invoice`) and supplier (`SupplierInvoice`)
 * rows. `ore_rounding` is the optional per-invoice override (see below).
 */
type InvoiceTotalShape = {
  total: Invoice['total']
  currency: string
  /** Per-invoice öresavrundning override. Wins over the company setting when set. */
  ore_rounding?: boolean | null
  /** The öresavrundning a credit note says it takes back from its original (Invoice.credited_ore_rounding). */
  credited_ore_rounding?: number | string | null
}
type CompanyRoundingShape = Pick<CompanySettings, 'ore_rounding'>

export interface DisplayTotal {
  /** Total to render to the user (rounded if öresavrundning applies, raw otherwise). */
  displayed: number
  /** displayed - raw total. Zero when rounding does not apply or the total is already an integer. */
  roundingDelta: number
  /** True when rounding is enabled, currency is SEK, and there are öre to round. */
  applies: boolean
}

/**
 * Single source of truth for öresavrundning display logic. Mirrors the rule
 * baked into the PDF template since day one: only SEK invoices, only when
 * rounding is enabled, and only when there's actually a non-integer total to
 * round. The helper centralizes the rule so the list, detail page, and PDF
 * cannot drift apart.
 *
 * Resolution order for "is rounding enabled":
 *   1. the per-invoice override (`invoice.ore_rounding`) when not null,
 *   2. else the company-wide setting (`company.ore_rounding`),
 *   3. else default-on.
 * Callers that want a different null-fallback (e.g. supplier invoices, where
 * rounding never existed historically) pass `{ ore_rounding: false }` as the
 * company arg so a null per-invoice flag resolves to off.
 *
 * A credit note that says what it takes back of its original's rounding
 * (credited_ore_rounding) is the one document whose rounding is not its own
 * total to whole kronor. The partial one that takes the last of the original
 * does, so 999,75 invoiced as 1 000 and credited by 299,93 and 699,82 reads
 * 299,93 and 700,07: together the 1 000. So does the full one of a paid
 * original, which reads what was paid: 999,75 when that was 999,75.
 */
export function getDisplayTotal(
  invoice: InvoiceTotalShape,
  company: CompanyRoundingShape | null | undefined,
): DisplayTotal {
  if (invoice.credited_ore_rounding != null) {
    const roundingDelta = roundOre(Number(invoice.credited_ore_rounding) || 0)
    return {
      displayed: roundOre(Number(invoice.total) + roundingDelta),
      roundingDelta,
      applies: roundingDelta !== 0,
    }
  }
  const enabled = invoice.ore_rounding ?? company?.ore_rounding ?? true
  if (!enabled || invoice.currency !== 'SEK') {
    return { displayed: invoice.total, roundingDelta: 0, applies: false }
  }
  // Half a krona rounds away from zero, so a kreditfaktura mirrors the invoice
  // it credits: 18 562,50 shows 18 563 and -18 562,50 shows -18 563.
  // Math.round alone rounds -18 562,50 up to -18 562, which left the credit
  // note one krona short of the invoice on the customer's PDF.
  const rounded = Math.sign(invoice.total) * Math.round(Math.abs(invoice.total))
  if (rounded === invoice.total) {
    return { displayed: invoice.total, roundingDelta: 0, applies: false }
  }
  return {
    displayed: rounded,
    roundingDelta: roundOre(rounded - invoice.total),
    applies: true,
  }
}

/**
 * Whether a document's stated total is its rows' exact total rounded to whole
 * kronor (SEK only): the case öresavrundning exists for. Same rule as the
 * rounding a document is booked and displayed with (getDisplayTotal), so a
 * supplier invoice that passes has a payable equal to its stated total once
 * öresavrundning is switched on.
 */
export function isWholeKronaRoundingOf(
  exactTotal: number,
  statedTotal: number | null,
  currency: string,
): boolean {
  if (statedTotal == null) return false
  const rounded = getDisplayTotal({ total: exactTotal, currency, ore_rounding: true }, null)
  return rounded.applies && rounded.displayed === statedTotal
}

/** What rounding an amount in SEK to whole kronor adds to it: 0,50 to 687,50, -0,40 to 1 000,40, 0 to 688. */
export function wholeKronaOre(amount: number): number {
  return getDisplayTotal({ total: amount, currency: 'SEK', ore_rounding: true }, null).roundingDelta
}

/**
 * The öresavrundning a customer document's header already holds: its total is
 * the rounded amount to pay while its rows carry the öre. An invoice imported
 * from a system that states Att betala as the total is stored that way, with
 * the rounding folded into the header's net. Its registration, kreditfaktura,
 * kontantmetoden payment in full and year-end carry book the customer's side
 * at the header's total, revenue and moms at the rows, and this gap on 3740
 * without moms, as the source system books it.
 *
 * The one answer to whether that gap is rounding: the header's total is the
 * rows' total rounded to whole kronor (isWholeKronaRoundingOf) and its moms
 * is the rows' moms, so the whole gap sits in the amount to pay. Any other
 * gap is a real difference and answers 0: the invoice's own entries then do
 * not balance, and the engine refuses them. A kreditfaktura takes its 1510
 * from the rows and balances without the gap.
 *
 * Header less rows, signed as the total: 0,50 for rows of 11 077,50 under
 * 11 078, -0,25 for 10 156,25 under 10 156, and the opposite sign on the
 * kreditfaktura of either.
 */
export function headerOreRounding(
  header: { currency: string; total: number; vat: number },
  rows: { total: number; vat: number },
): number {
  const total = roundOre(header.total)
  const rowsTotal = roundOre(rows.total)
  if (!equalOre(header.vat, rows.vat) || !isWholeKronaRoundingOf(rowsTotal, total, header.currency)) return 0
  return roundOre(total - rowsTotal)
}

/**
 * headerOreRounding read off a document's stored rows, for a caller that has
 * no verifikat lines yet (creditNoteIssueOre). 0 without rows.
 */
export function storedHeaderOre(document: {
  currency?: string | null
  total?: number | string | null
  vat_amount?: number | string | null
  items?: ReadonlyArray<{ line_type?: string | null; line_total: number; vat_amount?: number | null }> | null
}): number {
  const rows = (document.items ?? []).filter((row) => row.line_type !== 'text')
  const vat = sumOre(rows.map((row) => Number(row.vat_amount) || 0))
  return headerOreRounding(
    {
      currency: document.currency ?? '',
      total: Number(document.total) || 0,
      vat: Number(document.vat_amount) || 0,
    },
    { total: sumOre([...rows.map((row) => Number(row.line_total) || 0), vat]), vat },
  )
}

/**
 * Whether öresavrundning can have changed what a document's own verifikat
 * booked: a kronor total with öre, whatever the rounding setting says (an
 * issuance edited by hand or imported books it either way). The gate for the
 * reads that ask what that verifikat booked of the öre; any other document
 * books and carries its exact total, so the read costs nothing for nothing.
 * Read off the total, not only the remainder: a part payment can leave
 * whole kronor open while 151x still carries the issue's öre. A credit note
 * that says what it takes back of its original's öre (credited_ore_rounding)
 * books that whatever its own total, whole kronor included.
 */
export function hasOreToRound(document: {
  currency?: string | null
  total?: number | string | null
  credited_ore_rounding?: number | string | null
}): boolean {
  if (!isKronorCurrency(document.currency) || document.total == null) return false
  if (document.credited_ore_rounding != null) return true
  const total = Number(document.total)
  return Number.isFinite(total) && !Number.isInteger(roundOre(total))
}

type AmountToPayShape = InvoiceTotalShape & {
  /** ROT/RUT deduction (fakturamodellen). Reduces what the customer owes. */
  deduction_total?: number | null
  /** Set on credit notes; the deduction rule does not apply to those. */
  credited_invoice_id?: string | null
}

export interface AmountToPay {
  /** The öresavrundning outcome on the invoice total (before any deduction). */
  rounding: DisplayTotal
  /** True when a ROT/RUT deduction reduces the amount to pay. */
  deductionApplies: boolean
  /** Customer-facing "Att betala": rounded total minus any ROT/RUT deduction. */
  toPay: number
}

/**
 * Customer-facing "Att betala" for an invoice: öresavrundning via
 * getDisplayTotal, then the ROT/RUT deduction (the customer only owes
 * total - deduction; the rest is reclaimed from Skatteverket via
 * fakturamodellen). Extracted from the PDF totals block so the invoice email
 * shows the exact same amount as the attached PDF and the two cannot drift.
 */
export function getAmountToPay(
  invoice: AmountToPayShape,
  company: CompanyRoundingShape | null | undefined,
): AmountToPay {
  const rounding = getDisplayTotal(invoice, company)
  const deductionApplies = !isCreditNoteDocument(invoice) && (invoice.deduction_total ?? 0) > 0
  const toPay = deductionApplies
    ? roundOre(rounding.displayed - (invoice.deduction_total ?? 0))
    : rounding.displayed
  return { rounding, deductionApplies, toPay }
}
