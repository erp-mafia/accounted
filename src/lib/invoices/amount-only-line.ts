/**
 * A row that prints only its description and amount: a fixed price or work
 * as per an attached specification, where "1 st à 30 000" says nothing.
 * invoice_items.amount_only marks it; one definition for every door (the
 * editor, the API schema, the MCP tools, the write path) and for the PDF.
 *
 * The row is stored as quantity 1 at its price, so the verifikat, the VAT
 * and the Peppol e-invoice (InvoicedQuantity 1, PriceAmount) are the same as
 * for any row. What ML 17 kap 24 § asks of the row stays on the invoice:
 * the nature and extent of a service (p.7, "tjänsternas omfattning och
 * art") in its description, and its unit price excluding VAT (p.9), which
 * for one unit without a discount is the amount the row prints. So the row
 * may carry the mark only at quantity 1 and without a discount, and the PDF
 * hides the columns only then: a row that does not qualify prints every
 * column, whatever it carries.
 *
 * Goods are left out: p.7 asks for "varornas mängd och art", the quantity
 * of goods, and nothing in the rule lets the invoice drop it. A row whose
 * article is a vara never prints amount only. A row without an article has
 * no goods or services signal anywhere in the code and is treated as a
 * service. A följesedel lists what was delivered, so it always prints the
 * quantity.
 */
import type { ArticleType, InvoiceDocumentType } from '@/types'

export type AmountOnlyLineIssue = 'needs_quantity_one' | 'no_discount' | 'goods'

interface AmountOnlyLine {
  amount_only?: boolean | null
  line_type?: 'product' | 'text' | null
  quantity?: number | null
  discount_percent?: number | null
}

/**
 * Why a product row cannot carry amount_only, or null. One unit (minus one
 * on a kreditfaktura, which turns the original's rows around), no
 * discount, and not goods: only then is the printed amount the unit price
 * of a service. articleType is the type of the row's article, when it has
 * one and the caller has read it.
 */
export function amountOnlyLineIssue(
  item: AmountOnlyLine,
  articleType?: ArticleType | null,
): AmountOnlyLineIssue | null {
  if (item.amount_only !== true || item.line_type === 'text') return null
  if (articleType === 'vara') return 'goods'
  if (typeof item.quantity !== 'number' || Math.abs(item.quantity) !== 1) return 'needs_quantity_one'
  if ((item.discount_percent ?? 0) > 0) return 'no_discount'
  return null
}

/** The field an issue is reported on. */
export function amountOnlyIssueField(issue: AmountOnlyLineIssue): 'quantity' | 'discount_percent' | 'amount_only' {
  if (issue === 'no_discount') return 'discount_percent'
  if (issue === 'goods') return 'amount_only'
  return 'quantity'
}

/**
 * Whether the line editor offers the mark on a row: it qualifies as it
 * stands, so turning the mark on changes no amount, and it is not linked
 * to a kundorder line (the order counts the row's quantity as invoiced).
 */
export function canMarkAmountOnly(
  item: AmountOnlyLine & { sales_order_item_id?: string | null },
  articleType?: ArticleType | null,
): boolean {
  if (item.line_type === 'text' || item.sales_order_item_id) return false
  return amountOnlyLineIssue({ ...item, amount_only: true }, articleType) === null
}

/**
 * Whether the PDF prints the row's description and amount only. The write
 * path stores the mark only on a row that qualifies (goods included), so a
 * stored row needs no article type; the line editor passes the type of the
 * row it shows.
 */
export function printsAmountOnly(
  item: AmountOnlyLine,
  documentType?: InvoiceDocumentType | null,
  articleType?: ArticleType | null,
): boolean {
  if (documentType === 'delivery_note') return false
  return item.amount_only === true && item.line_type !== 'text' && amountOnlyLineIssue(item, articleType) === null
}

/** The API's English message per issue (the editor keeps such rows valid itself). */
export const AMOUNT_ONLY_LINE_MESSAGES: Record<AmountOnlyLineIssue, string> = {
  needs_quantity_one: 'A row that prints only its amount (amount_only) has quantity 1',
  no_discount: 'A row that prints only its amount (amount_only) cannot carry a discount',
  goods: 'A row whose article is a vara (goods) prints its quantity: amount_only is for services',
}

/** The same refusal for the person reading the agent's answer. */
export const AMOUNT_ONLY_LINE_MESSAGES_SV: Record<AmountOnlyLineIssue, string> = {
  needs_quantity_one: 'En rad som bara visar beloppet har antal 1.',
  no_discount: 'En rad som bara visar beloppet kan inte ha rabatt.',
  goods: 'En vara visar alltid sitt antal. Bara belopp gäller tjänster.',
}
