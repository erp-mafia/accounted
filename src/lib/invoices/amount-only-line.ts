/**
 * A row that prints only its description and amount: a fixed price or work
 * as per an attached specification, where "1 st à 30 000" says nothing.
 * invoice_items.amount_only marks it; one definition for every door (the
 * editor, the API schema, the MCP tools) and for the PDF.
 *
 * The row is stored as quantity 1 at its price, so the verifikat, the VAT
 * and the Peppol e-invoice (InvoicedQuantity 1, PriceAmount) are the same as
 * for any row. What ML 17 kap 24 § asks of the row stays on the invoice: the
 * nature and extent of the service (p.7) in its description, and its unit
 * price excluding VAT (p.9), which for one unit without a discount is the
 * amount the row prints. So the row may carry the mark only at quantity 1
 * and without a discount, and the PDF hides the columns only then: a row
 * that does not qualify prints every column, whatever it carries.
 */

export type AmountOnlyLineIssue = 'needs_quantity_one' | 'no_discount'

interface AmountOnlyLine {
  amount_only?: boolean | null
  line_type?: 'product' | 'text' | null
  quantity?: number | null
  discount_percent?: number | null
}

/**
 * Why a product row cannot carry amount_only, or null. One unit (minus one
 * on a kreditfaktura, which turns the original's rows around) and no
 * discount: only then is the printed amount the unit price.
 */
export function amountOnlyLineIssue(item: AmountOnlyLine): AmountOnlyLineIssue | null {
  if (item.amount_only !== true || item.line_type === 'text') return null
  if (typeof item.quantity !== 'number' || Math.abs(item.quantity) !== 1) return 'needs_quantity_one'
  if ((item.discount_percent ?? 0) > 0) return 'no_discount'
  return null
}

/** Whether the row prints its description and amount only (the PDF's columns). */
export function printsAmountOnly(item: AmountOnlyLine): boolean {
  return item.amount_only === true && item.line_type !== 'text' && amountOnlyLineIssue(item) === null
}

/** The API's English message per issue (the editor keeps such rows valid itself). */
export const AMOUNT_ONLY_LINE_MESSAGES: Record<AmountOnlyLineIssue, string> = {
  needs_quantity_one: 'A row that prints only its amount (amount_only) has quantity 1',
  no_discount: 'A row that prints only its amount (amount_only) cannot carry a discount',
}

/** The same refusal for the person reading the agent's answer. */
export const AMOUNT_ONLY_LINE_MESSAGES_SV: Record<AmountOnlyLineIssue, string> = {
  needs_quantity_one: 'En rad som bara visar beloppet har antal 1.',
  no_discount: 'En rad som bara visar beloppet kan inte ha rabatt.',
}
