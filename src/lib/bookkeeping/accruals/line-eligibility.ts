/**
 * Which invoice lines can carry a periodisering, one definition for the API
 * item schemas (CreateInvoiceItemSchema, CreateSupplierInvoiceItemSchema) and
 * the editors, whose "Använd på alla rader" copies a line's periodisering to
 * the other lines and skips the ones refused here.
 *
 * Only the line itself is judged. What rules out periodisering for the whole
 * invoice (kontantmetoden, a quote, an EU or export customer, reverse charge,
 * a private payment) is decided by the write paths and the editors' own
 * canUseAccrual.
 */

import { computeLineNet } from '@/lib/bookkeeping/invoice-line-amounts'

export type AccrualLineRefusal = 'text_line' | 'rot_rut' | 'gron_teknik' | 'not_positive'

/** The API's message per refusal (the editors skip refused lines and show none). */
export const ACCRUAL_LINE_REFUSAL_MESSAGES: Record<AccrualLineRefusal, string> = {
  text_line: 'Textrader kan inte periodiseras',
  rot_rut: 'ROT/RUT-rader kan inte periodiseras',
  gron_teknik: 'Rader med grön teknik kan inte periodiseras',
  not_positive: 'Endast rader med positivt belopp kan periodiseras',
}

/**
 * Why a customer invoice line cannot carry a periodisering; empty when it
 * can. A text line, a line with a skattereduktion (ROT, RUT, grön teknik) and
 * a line whose net after the line discount is not positive cannot.
 */
export function invoiceLineAccrualRefusals(item: {
  line_type?: string | null
  deduction_type?: string | null
  quantity?: number | null
  unit_price?: number | null
  discount_percent?: number | null
}): AccrualLineRefusal[] {
  const refusals: AccrualLineRefusal[] = []
  if (item.line_type === 'text') refusals.push('text_line')
  if (item.deduction_type) refusals.push(item.deduction_type === 'gron_teknik' ? 'gron_teknik' : 'rot_rut')
  if (!(computeLineNet(item.quantity ?? 0, item.unit_price ?? 0, item.discount_percent) > 0)) {
    refusals.push('not_positive')
  }
  return refusals
}

/**
 * Why a supplier invoice line cannot carry a periodisering; empty when it
 * can. Only a positive line amount can (quantity times unit price when the
 * line states no amount).
 */
export function supplierLineAccrualRefusals(item: {
  amount?: number | null
  quantity?: number | null
  unit_price?: number | null
}): AccrualLineRefusal[] {
  const lineTotal = item.amount != null ? item.amount : (item.quantity ?? 1) * (item.unit_price ?? 0)
  return lineTotal > 0 ? [] : ['not_positive']
}

/**
 * The lines "Använd på alla rader" copies line `sourceIndex`'s periodisering
 * to: every other line `accepts`. A line it does not accept keeps what it has.
 */
export function accrualCopyTargets<T>(
  items: ReadonlyArray<T>,
  sourceIndex: number,
  accepts: (item: T) => boolean,
): number[] {
  return items.flatMap((item, index) => (index !== sourceIndex && accepts(item) ? [index] : []))
}
